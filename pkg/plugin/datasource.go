package plugin

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"gopkg.in/inf.v0"

	"github.com/gocql/gocql"
	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/grafana/grafana-plugin-sdk-go/backend/instancemgmt"
	"github.com/grafana/grafana-plugin-sdk-go/backend/log"
	"github.com/grafana/grafana-plugin-sdk-go/data"
)

// NewDatasource creates a new datasource instance.
func NewDatasource(_ context.Context, s backend.DataSourceInstanceSettings) (instancemgmt.Instance, error) {
	settings, err := getDatasourceSettings(s)
	if err != nil {
		return nil, err
	}

	return &Datasource{
		settings: settings,
	}, nil
}

// Make sure Datasource implements required interfaces.
var (
	_ backend.QueryDataHandler      = (*Datasource)(nil)
	_ backend.CheckHealthHandler    = (*Datasource)(nil)
	_ instancemgmt.InstanceDisposer = (*Datasource)(nil)
)

// buildSslOpts constructs gocql.SslOptions from the configured paths, validating
// that the client cert and key are provided as a pair. gocql calls
// tls.LoadX509KeyPair when either path is set, so a partial mTLS configuration
// would otherwise fail later, deep inside session creation, with a confusing
// low-level file error.
func buildSslOpts(enableTls bool, caCertPath, clientCertPath, clientKeyPath string, skipVerify bool) (*gocql.SslOptions, error) {
	if !enableTls {
		return nil, nil
	}
	if (clientCertPath == "") != (clientKeyPath == "") {
		return nil, errors.New("TLS client cert path and client key path must both be set for mTLS, or both left empty")
	}
	return &gocql.SslOptions{
		CertPath:               clientCertPath,
		KeyPath:                clientKeyPath,
		CaPath:                 caCertPath,
		EnableHostVerification: !skipVerify,
	}, nil
}

const (
	connectionScopeClusterOnly = "cluster_only"
	connectionScopeSpecified   = "specified_list"
	connectionScopeAny         = "any"
)

const connectTimeout = 5 * time.Second

func normalizeConnectionScope(scope string) string {
	switch scope {
	case connectionScopeSpecified, connectionScopeAny:
		return scope
	default:
		return connectionScopeClusterOnly
	}
}

func getDatasourceSettings(setting backend.DataSourceInstanceSettings) (*instanceSettings, error) {
	type editModel struct {
		Host              string `json:"host"`
		ConnectionScope   string `json:"connectionScope"`
		EnableTls         bool   `json:"enableTls"`
		TlsCaCertPath     string `json:"tlsCaCertPath"`
		TlsClientCertPath string `json:"tlsClientCertPath"`
		TlsClientKeyPath  string `json:"tlsClientKeyPath"`
		TlsSkipVerify     bool   `json:"tlsSkipVerify"`
	}
	var hosts editModel
	log.DefaultLogger.Debug("newDataSourceInstance", "data", setting.JSONData)
	var secureData = setting.DecryptedSecureJSONData
	err := json.Unmarshal(setting.JSONData, &hosts)
	if err != nil {
		log.DefaultLogger.Warn("error marsheling", "err", err)
		return nil, err
	}
	log.DefaultLogger.Info("looking for host", "host", hosts.Host)
	connectionScope := normalizeConnectionScope(hosts.ConnectionScope)
	configuredHosts := parseHostList(hosts.Host)
	if connectionScope != connectionScopeAny && len(configuredHosts) == 0 {
		return nil, errors.New("host list cannot be empty when connection scope is not any")
	}
	var authenticator *gocql.PasswordAuthenticator = nil
	password, hasPassword := secureData["password"]
	user, hasUser := secureData["user"]
	if hasPassword && hasUser {
		log.DefaultLogger.Debug("using username and password", "user", user)
		authenticator = &gocql.PasswordAuthenticator{
			Username: user,
			Password: password,
		}
	}
	sslOpts, err := buildSslOpts(hosts.EnableTls, hosts.TlsCaCertPath, hosts.TlsClientCertPath, hosts.TlsClientKeyPath, hosts.TlsSkipVerify)
	if err != nil {
		return nil, err
	}
	settings := &instanceSettings{
		authenticator:   authenticator,
		sslOpts:         sslOpts,
		host:            hosts.Host,
		connectionScope: connectionScope,
		configuredHosts: configuredHosts,
	}
	// With connection scope "any" the host list may be left empty, in which case the
	// cluster is built lazily from the hosts each query supplies (see clusterForSession).
	if len(configuredHosts) > 0 {
		if settings.cluster, err = settings.newClusterConfig(configuredHosts); err != nil {
			return nil, err
		}
	}
	return settings, nil
}

// Datasource
type Datasource struct {
	backend.CallResourceHandler
	settings *instanceSettings
}

// Dispose here tells plugin SDK that plugin wants to clean up resources when a new instance
// created. As soon as datasource settings change detected by SDK old datasource instance will
// be disposed and a new one will be created using NewDatasource factory function.
func (d *Datasource) Dispose() {
	if d.settings != nil {
		d.settings.close()
	}
}

// QueryData handles multiple queries and returns multiple responses.
// req contains the queries []DataQuery (where each query contains RefID as a unique identifier).
// The QueryDataResponse contains a map of RefID to the response for each query, and each response
// contains Frames ([]*Frame).
func (d *Datasource) QueryData(ctx context.Context, req *backend.QueryDataRequest) (*backend.QueryDataResponse, error) {
	defer func() {
		if r := recover(); r != nil {
			log.DefaultLogger.Info("Recovered in QueryData", "error", r)
		}
	}()
	response := backend.NewQueryDataResponse()

	// loop over queries and execute them individually.
	for _, q := range req.Queries {
		res := d.query(ctx, req.PluginContext, d.settings, q)

		// save the response in a hashmap
		// based on with RefID as identifier
		response.Responses[q.RefID] = res
	}

	return response, nil
}

type queryModel struct {
	Format      string `json:"format"`
	QueryTxt    string `json:"queryTxt"`
	Consistency string `json:"consistency"`
}

const (
	formatTimeSeries  = "time_series"
	formatAnnotations = "annotations"
)

// maxTimeSeriesCells limits the size of a result with labels, in timestamps times fields (the
// time and each series). It grows quadratically when a text column has a different value in
// each row, such as a UUID. Without labels the result is as large as the rows that were read.
const maxTimeSeriesCells = 10_000_000

var timeRangeVariable = regexp.MustCompile(`\$(?:\{__(from|to)\}|__(from|to)\b)`)

// replaceTimeRange replaces the variables __from and __to with the time range in epoch
// milliseconds. The browser does this for a dashboard; an alert rule never passes through it.
func replaceTimeRange(queryText string, timeRange backend.TimeRange) string {
	return timeRangeVariable.ReplaceAllStringFunc(queryText, func(variable string) string {
		t := timeRange.To
		if strings.Contains(variable, "__from") {
			t = timeRange.From
		}
		return strconv.FormatInt(t.UnixMilli(), 10)
	})
}

// toTimeSeries sorts the rows by time and turns text and boolean columns into labels, giving
// one series per combination of their values. Server-side expressions accept only this form.
func toTimeSeries(frame *data.Frame) (*data.Frame, error) {
	schema := frame.TimeSeriesSchema()
	// The schema also counts a second time column as a value.
	numeric := slices.ContainsFunc(schema.ValueIndices, func(i int) bool {
		return frame.Fields[i].Type().Numeric()
	})
	if schema.Type == data.TimeSeriesTypeNot || !numeric {
		return nil, errors.New("the time series option needs a timestamp or date column and a numeric column")
	}
	if frame.Rows() == 0 {
		return data.NewFrame(frame.Name), nil
	}
	// The rows of each partition are in clustering order, but partitions follow each other.
	times := frame.Fields[schema.TimeIndex]
	order := make([]int, frame.Rows())
	for i := range order {
		order[i] = i
	}
	sort.SliceStable(order, func(i, j int) bool {
		return times.At(order[i]).(time.Time).Before(times.At(order[j]).(time.Time))
	})
	sorted := frame.EmptyCopy()
	// Nullable, so that a series without a row at some time gets a null there and not a 0.
	for _, i := range schema.ValueIndices {
		field := data.NewFieldFromFieldType(frame.Fields[i].Type().NullableType(), 0)
		field.Name = frame.Fields[i].Name
		sorted.Fields[i] = field
	}
	for i, field := range sorted.Fields {
		field.Extend(len(order))
		for to, from := range order {
			field.SetConcrete(to, frame.Fields[i].At(from))
		}
	}
	if schema.Type == data.TimeSeriesTypeWide {
		return sorted, nil
	}
	return data.LongToWideWithLimit(sorted, nil, maxTimeSeriesCells)
}

// toAnnotations turns empty times and texts, which is how a null is read, back into nulls.
// Grafana draws an event with any end time as a region, and an empty text as an empty tag.
func toAnnotations(frame *data.Frame) {
	for i, field := range frame.Fields {
		typ := field.Type()
		if typ != data.FieldTypeTime && typ != data.FieldTypeString {
			continue
		}
		nullable := data.NewFieldFromFieldType(typ.NullableType(), field.Len())
		nullable.Name = field.Name
		for row := range field.Len() {
			if value := field.At(row); value != "" && value != (time.Time{}) {
				nullable.SetConcrete(row, value)
			}
		}
		frame.Fields[i] = nullable
	}
}

func getTypeArray(typ string) interface{} {
	log.DefaultLogger.Debug("getTypeArray", "type", typ)
	switch t := typ; t {
	case "timestamp", "date":
		return []time.Time{}
	case "bigint", "int", "counter":
		return []int64{}
	case "smallint":
		return []int16{}
	case "boolean":
		return []bool{}
	case "double", "varint", "decimal":
		return []float64{}
	case "float":
		return []float32{}
	case "tinyint":
		return []int8{}
	default:
		return []string{}
	}
}

func toValue(val interface{}, typ string) interface{} {
	if val == nil {
		return nil
	}
	switch t := typ; t {
	case "blob":
		return "Blob"
	}
	switch t := val.(type) {
	case float32, time.Time, string, int64, float64, bool, int16, int8:
		return t
	case gocql.UUID:
		return t.String()
	case int:
		return int64(t)
	case *inf.Dec:
		if s, err := strconv.ParseFloat(t.String(), 64); err == nil {
			return s
		}
		return float64(0) // null
	case *big.Int:
		if s, err := strconv.ParseFloat(t.String(), 64); err == nil {
			return s
		}
		return float64(0) // null
	default:
		r, err := json.Marshal(val)
		if err != nil {
			log.DefaultLogger.Info("Marsheling failed ", "err", err)
		}
		return string(r)
	}
}

func (td *Datasource) query(_ context.Context, pCtx backend.PluginContext, instance *instanceSettings, query backend.DataQuery) backend.DataResponse {
	var response backend.DataResponse

	// Unmarshal the JSON into our queryModel.
	var hosts queryModel

	err := json.Unmarshal(query.JSON, &hosts)
	var v interface{}
	json.Unmarshal(query.JSON, &v)
	dt := v.(map[string]interface{})
	if err != nil {
		log.DefaultLogger.Warn("Failed unmarsheling json", "err", response.Error, "json ", string(query.JSON))
		return backend.ErrDataResponse(backend.StatusBadRequest, fmt.Sprintf("json unmarshal: %v", err.Error()))
	}

	// Queries saved without a consistency level use the default.
	consistency := gocql.LocalOne
	if hosts.Consistency != "" {
		if consistency, err = gocql.ParseConsistencyWrapper(hosts.Consistency); err != nil {
			return backend.ErrDataResponse(backend.StatusBadRequest, err.Error())
		}
	}

	// create data frame response
	frame := data.NewFrame("response")
	if val, ok := dt["queryText"]; ok {
		querytxt := replaceTimeRange(fmt.Sprintf("%v", val), query.TimeRange)
		log.DefaultLogger.Debug("queryText found", "querytxt", querytxt, "instance", instance)
		queryHost, hasHost := dt["queryHost"]
		allHosts, hasAllHosts := dt["allHosts"]
		var addHost bool = hasAllHosts && allHosts.(bool)
		var hostList []string
		if hasHost && queryHost != "" {
			log.DefaultLogger.Debug("Using host", "host", queryHost)
			s, _ := queryHost.(string)
			hostList = parseHostList(s)
		}
		if instance.connectionScope == connectionScopeSpecified && len(hostList) == 0 {
			response.Error = errors.New("query host is required when connection scope is specified_list")
			return response
		}

		type queryTarget struct {
			hostID  string
			hostRef string
		}

		session, err := instance.getSessionWithHosts(hostList)
		if err != nil {
			log.DefaultLogger.Warn("Failed getting session", "err", err)
			response.Error = err
			return response
		}

		targets := make([]queryTarget, 0)
		if len(hostList) == 0 {
			if addHost {
				for _, hostInfo := range session.GetHosts() {
					hostRef := hostInfoAddress(hostInfo)
					if hostRef == "" {
						continue
					}
					if instance.connectionScope == connectionScopeSpecified && !instance.isConfiguredHostInfo(hostInfo) {
						continue
					}
					targets = append(targets, queryTarget{hostID: hostInfo.HostID(), hostRef: hostRef})
				}
				if len(targets) == 0 {
					response.Error = errors.New("no eligible hosts found for all-host query")
					return response
				}
			} else {
				targets = append(targets, queryTarget{})
			}
		} else {
			for _, specificHost := range hostList {
				hostRef := strings.TrimSpace(specificHost)
				if hostRef == "" {
					continue
				}
				if instance.connectionScope == connectionScopeSpecified && !instance.isConfiguredHost(hostRef) {
					response.Error = fmt.Errorf("host %q is not allowed by connection scope", hostRef)
					return response
				}

				hostID, found, hostErr := instance.getHostIDByAddress(hostRef)
				if hostErr != nil {
					response.Error = hostErr
					return response
				}
				if !found {
					response.Error = fmt.Errorf("host %q is not part of the cluster", hostRef)
					return response
				}
				targets = append(targets, queryTarget{hostID: hostID, hostRef: hostRef})
				if !addHost {
					break
				}
			}
			if len(targets) == 0 {
				targets = append(targets, queryTarget{})
			}
		}

		for _, target := range targets {
			q := session.Query(querytxt).Consistency(consistency)
			if target.hostID != "" {
				q = q.SetHostID(target.hostID)
			}
			iter := q.Iter()
			cols := iter.Columns()
			numCols := len(cols)
			if addHost && numCols > 0 {
				numCols++
			}
			// Not simply the first host: its query may have failed and returned no columns.
			if len(frame.Fields) == 0 && numCols > 0 {
				for _, c := range cols {
					frame.Fields = append(frame.Fields,
						data.NewField(c.Name, nil, getTypeArray(c.TypeInfo.Type().String())),
					)
				}
				if addHost {
					frame.Fields = append(frame.Fields,
						data.NewField("_host", nil, getTypeArray("string")),
					)
				}
			}
			for {
				// New map each iteration
				row := make(map[string]interface{})
				if !iter.MapScan(row) {
					break
				}
				vals := make([]interface{}, numCols)
				for i, c := range cols {
					vals[i] = toValue(row[c.Name], c.TypeInfo.Type().String())
					// Grafana splits the tags of an annotation on commas.
					if texts, ok := row[c.Name].([]string); ok && hosts.Format == formatAnnotations {
						vals[i] = strings.Join(texts, ",")
					}
				}
				log.DefaultLogger.Debug("adding vals", "vals", vals)
				if addHost {
					vals[numCols-1] = target.hostRef
				}
				frame.AppendRow(vals...)
			}
			if err := iter.Close(); err != nil {
				log.DefaultLogger.Warn("Query failed", "err", err, "host", target.hostRef)
				if target.hostRef != "" {
					err = fmt.Errorf("host %s: %w", target.hostRef, err)
				}
				// Keep going: an all-host query still returns the rows of the other hosts.
				response.Error = errors.Join(response.Error, err)
			}
			if !addHost {
				break
			}
		}
	}
	// Without fields every query failed, and response.Error says why.
	if hosts.Format == formatTimeSeries && len(frame.Fields) > 0 {
		series, err := toTimeSeries(frame)
		if err != nil {
			response.Error = errors.Join(response.Error, err)
			return response
		}
		frame = series
	}
	if hosts.Format == formatAnnotations {
		toAnnotations(frame)
	}
	// add the frames to the response
	response.Frames = append(response.Frames, frame)

	return response
}

// CheckHealth handles health checks sent from Grafana to the plugin.
// The main use case for these health checks is the test button on the
// datasource configuration page which allows users to verify that
// a datasource is working as expected.
func (d *Datasource) CheckHealth(_ context.Context, req *backend.CheckHealthRequest) (*backend.CheckHealthResult, error) {
	var status = backend.HealthStatusOk
	var message = "Data source is working"
	// Nothing to connect to yet: with scope "any" the hosts arrive with each query.
	if d.settings.cluster == nil && d.settings.connectionScope == connectionScopeAny {
		return &backend.CheckHealthResult{
			Status:  status,
			Message: "No host configured; connections will use the hosts supplied by each query (connection scope: any)",
		}, nil
	}
	_, err := d.settings.getSession()
	if err != nil {
		log.DefaultLogger.Warn("Failed getting session", "err", err)
		return &backend.CheckHealthResult{
			Status:  backend.HealthStatusError,
			Message: err.Error(),
		}, nil
	}
	// TBD: On error we should return something meaningful
	//status = backend.HealthStatusError
	//message = "An error message"

	return &backend.CheckHealthResult{
		Status:  status,
		Message: message,
	}, nil
}

type instanceSettings struct {
	cluster *gocql.ClusterConfig
	// sessionMu guards session and disposed. The session is created lazily on
	// first use, and a datasource instance serves concurrent query and health
	// requests, so without this two callers could each build a session and one
	// of them would be leaked when the second overwrote the pointer.
	sessionMu       sync.Mutex
	session         *gocql.Session
	disposed        bool
	authenticator   *gocql.PasswordAuthenticator
	sslOpts         *gocql.SslOptions
	host            string
	connectionScope string
	configuredHosts []string
}

// newClusterConfig builds the gocql cluster config for the given contact points, applying
// the datasource's authentication, TLS and host filter settings. Both the configured host
// list and the per-query host list go through here so the two paths cannot drift apart.
func (settings *instanceSettings) newClusterConfig(hosts []string) (*gocql.ClusterConfig, error) {
	port, err := clusterPort(hosts, settings.sslOpts != nil)
	if err != nil {
		return nil, err
	}
	cluster := gocql.NewCluster(hosts...)
	if settings.authenticator != nil {
		cluster.Authenticator = *settings.authenticator
	}
	cluster.SslOpts = settings.sslOpts
	cluster.Port = port
	cluster.Consistency = gocql.LocalOne
	// Reach nodes on their internal address when there is evidence for it
	// (see internalAddressTranslator). A nil pointer must not become a non-nil interface.
	if translator := newInternalAddressTranslator(hosts); translator != nil {
		cluster.AddressTranslator = translator
	}
	// Fail fast on unreachable hosts instead of hanging past the Grafana/proxy timeouts.
	cluster.ConnectTimeout = connectTimeout
	switch settings.connectionScope {
	case connectionScopeSpecified:
		cluster.HostFilter = gocql.WhiteListHostFilter(hosts...)
	default:
		cluster.HostFilter = gocql.AcceptAllFilter()
	}
	return cluster, nil
}

// internalAddressTranslator dials nodes on their internal address when there is evidence
// that CQL is reachable there.
//
// gocql dials the rpc_address a node advertises to clients. When that is a public address
// (e.g. broadcast_rpc_address on a cloud cluster) and Grafana sits inside the cluster's
// network, the control connection to the configured private address works but every pool
// connection to the public addresses is blocked, and the session fails with "no connections
// were made when creating the session".
//
// The internal addresses (preferred_ip, broadcast address, peer) are inter-node addresses;
// CQL is not necessarily listening there. So a node is translated only with evidence:
//
//  1. its own internal address is a contact point: Grafana was given that address, or
//  2. some node's internal address is a contact point (1), which shows that this cluster
//     serves CQL on its internal addresses, so its peers are translated too.
//
// Without evidence the advertised address is kept, as before. gocql calls the translator
// on every dial with the node's current metadata, so joins and leaves need no extra state,
// and a peer dialed before the evidence was seen is translated on its next reconnect. The
// internal address always comes from the cluster, never from a query.
type internalAddressTranslator struct {
	contacts map[string]struct{} // internal contact point IPs, in net.IP.String() form
	verified atomic.Bool         // evidence (2) seen
}

// newInternalAddressTranslator returns a translator when at least one contact point is a
// private IP, i.e. Grafana reaches the cluster on internal addresses. Otherwise it returns
// nil and gocql keeps dialing rpc_address, as before.
func newInternalAddressTranslator(contactPoints []string) *internalAddressTranslator {
	contacts := make(map[string]struct{})
	for _, h := range contactPoints {
		if ip := net.ParseIP(normalizeHostAddress(h)); isInternalIP(ip) {
			contacts[ip.String()] = struct{}{}
		}
	}
	if len(contacts) == 0 {
		return nil
	}
	return &internalAddressTranslator{contacts: contacts}
}

func isInternalIP(ip net.IP) bool {
	return ip != nil && (ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast())
}

func (t *internalAddressTranslator) Translate(addr net.IP, port int) (net.IP, int) {
	return addr, port
}

func (t *internalAddressTranslator) TranslateHost(host gocql.AddressTranslatorHostInfo, addr gocql.AddressPort) (gocql.AddressPort, error) {
	if isInternalIP(addr.Address) {
		return addr, nil
	}
	var internal net.IP
	for _, ip := range []net.IP{host.PreferredIP(), host.BroadcastAddress(), host.Peer()} {
		if isInternalIP(ip) {
			internal = ip
			break
		}
	}
	if internal == nil {
		return addr, nil
	}
	if t.isContact(host) {
		t.verified.Store(true)
		return gocql.AddressPort{Address: internal, Port: addr.Port}, nil
	}
	if t.verified.Load() {
		return gocql.AddressPort{Address: internal, Port: addr.Port}, nil
	}
	return addr, nil
}

// isContact reports whether one of the node's internal addresses is a contact point.
func (t *internalAddressTranslator) isContact(host gocql.AddressTranslatorHostInfo) bool {
	for _, ip := range []net.IP{host.PreferredIP(), host.BroadcastAddress(), host.ListenAddress(), host.Peer()} {
		if ip == nil {
			continue
		}
		if _, ok := t.contacts[ip.String()]; ok {
			return true
		}
	}
	return false
}

// clusterPort picks the CQL port for the cluster. gocql only honors a port written in a
// contact point for that contact point; every peer it discovers afterwards is dialed on
// cluster.Port, because Scylla's system.peers carries no native port. So an explicit port
// in the host list must become cluster.Port, or a TLS-only port such as 9142 would work for
// the first node and fail for the rest. Without an explicit port, TLS defaults to Scylla's
// native_transport_port_ssl (9142), since 9042 stays plaintext when that port is enabled.
// A datasource targets a single cluster, so explicit ports that disagree are rejected:
// one cluster-wide port could not reach the peers of both.
func clusterPort(hosts []string, tls bool) (int, error) {
	port := 0
	for _, h := range hosts {
		_, p, err := net.SplitHostPort(h)
		if err != nil {
			continue // no port in this host
		}
		n, err := strconv.Atoi(p)
		if err != nil || n < 1 || n > 65535 {
			return 0, fmt.Errorf("invalid port in host %q", h)
		}
		if port != 0 && n != port {
			return 0, fmt.Errorf("hosts specify different ports (%d and %d); all hosts of a cluster must use the same port", port, n)
		}
		port = n
	}
	if port != 0 {
		return port, nil
	}
	if tls {
		return 9142, nil
	}
	return 9042, nil
}

// clusterForSession decides which cluster config a new session should be built from.
// A datasource with configured hosts always uses those. Without configured hosts, only
// connection scope "any" may fall back to the hosts supplied by the query; the stricter
// scopes are defined in terms of the configured list, so they have nothing to check
// query hosts against and must fail instead.
func (settings *instanceSettings) clusterForSession(queryHosts []string) (*gocql.ClusterConfig, error) {
	if settings.cluster != nil {
		return settings.cluster, nil
	}
	if settings.connectionScope == connectionScopeAny && len(queryHosts) > 0 {
		return settings.newClusterConfig(queryHosts)
	}
	return nil, errors.New("no host supplied for connection: configure a host on the datasource, or use connection scope any and set a host on the query")
}

func parseHostList(hosts string) []string {
	cleanHosts := strings.NewReplacer("{", "", "}", "").Replace(hosts)
	parts := strings.Split(cleanHosts, ",")
	result := make([]string, 0, len(parts))
	for _, part := range parts {
		trimmed := strings.TrimSpace(part)
		if trimmed != "" {
			result = append(result, trimmed)
		}
	}
	return result
}

func normalizeHostAddress(addr string) string {
	trimmed := strings.TrimSpace(addr)
	if trimmed == "" || trimmed == "<nil>" {
		return ""
	}
	if h, _, err := net.SplitHostPort(trimmed); err == nil {
		return h
	}
	return trimmed
}

func resolveHostSet(host string) map[string]struct{} {
	targetHost := normalizeHostAddress(host)
	resolved := make(map[string]struct{})
	if targetHost == "" {
		return resolved
	}

	if parsed := net.ParseIP(targetHost); parsed != nil {
		resolved[parsed.String()] = struct{}{}
		return resolved
	}

	if addrs, err := net.LookupIP(targetHost); err == nil {
		for _, ip := range addrs {
			if ip != nil {
				resolved[ip.String()] = struct{}{}
			}
		}
	}

	return resolved
}

func hostsMatch(candidate string, target string) bool {
	normalizedCandidate := normalizeHostAddress(candidate)
	normalizedTarget := normalizeHostAddress(target)
	if normalizedCandidate == "" || normalizedTarget == "" {
		return false
	}

	targetIPSet := resolveHostSet(normalizedTarget)
	if len(targetIPSet) == 0 {
		return normalizedCandidate == normalizedTarget
	}

	candidateIPSet := resolveHostSet(normalizedCandidate)
	for ip := range candidateIPSet {
		if _, ok := targetIPSet[ip]; ok {
			return true
		}
	}
	return false
}

func hostInfoAddress(hostInfo *gocql.HostInfo) string {
	if hostInfo == nil {
		return ""
	}
	candidates := []string{
		hostInfo.PreferredIP().String(),
		hostInfo.RPCAddress().String(),
		hostInfo.BroadcastAddress().String(),
		hostInfo.ListenAddress().String(),
		hostInfo.ConnectAddress().String(),
		hostInfo.Peer().String(),
	}
	for _, candidate := range candidates {
		normalized := normalizeHostAddress(candidate)
		if normalized != "" {
			return normalized
		}
	}
	return ""
}

// hostInfoAddresses returns every address gocql knows for a node. A node can be reached or
// referred to by more than one of them (e.g. a private broadcast address and a public
// rpc_address), so matching a requested host must consider all of them.
func hostInfoAddresses(hostInfo *gocql.HostInfo) []string {
	if hostInfo == nil {
		return nil
	}
	ips := []net.IP{
		hostInfo.ConnectAddress(),
		hostInfo.PreferredIP(),
		hostInfo.RPCAddress(),
		hostInfo.BroadcastAddress(),
		hostInfo.ListenAddress(),
		hostInfo.Peer(),
	}
	addrs := make([]string, 0, len(ips))
	for _, ip := range ips {
		if ip == nil {
			continue
		}
		if normalized := normalizeHostAddress(ip.String()); normalized != "" {
			addrs = append(addrs, normalized)
		}
	}
	return addrs
}

// hostInfoMatches reports whether any address of the node matches host.
func hostInfoMatches(hostInfo *gocql.HostInfo, host string) bool {
	for _, addr := range hostInfoAddresses(hostInfo) {
		if hostsMatch(addr, host) {
			return true
		}
	}
	return false
}

// isConfiguredHostInfo reports whether any address of the node is a configured host.
func (settings *instanceSettings) isConfiguredHostInfo(hostInfo *gocql.HostInfo) bool {
	for _, addr := range hostInfoAddresses(hostInfo) {
		if settings.isConfiguredHost(addr) {
			return true
		}
	}
	return false
}

func (settings *instanceSettings) isConfiguredHost(host string) bool {
	for _, configuredHost := range settings.configuredHosts {
		if hostsMatch(host, configuredHost) {
			return true
		}
	}
	return false
}

func (settings *instanceSettings) getHostIDByAddress(host string) (string, bool, error) {
	if normalizeHostAddress(host) == "" {
		return "", false, nil
	}

	session, err := settings.getSession()
	if err != nil {
		return "", false, err
	}

	for _, hostInfo := range session.GetHosts() {
		if hostInfo == nil {
			continue
		}
		if hostInfoMatches(hostInfo, host) {
			return hostInfo.HostID(), true, nil
		}
	}

	return "", false, nil
}

func (settings *instanceSettings) getSession() (*gocql.Session, error) {
	return settings.getSessionWithHosts(nil)
}

// getSessionWithHosts returns the shared session, creating it on first use. A datasource
// instance holds a single session and therefore serves a single cluster in every connection
// scope. queryHosts are only consulted when the datasource has no configured hosts and the
// connection scope is "any": the first query's hosts pick the cluster, and as long as that
// session is live all later queries reuse it regardless of the hosts they name, so hosts from
// a different cluster fail to resolve against its metadata. Only once the session is closed
// is the cluster rebuilt, from the hosts of the query that triggers the reconnect.
func (settings *instanceSettings) getSessionWithHosts(queryHosts []string) (*gocql.Session, error) {
	if r := recover(); r != nil {
		log.DefaultLogger.Info("Recovered in getSession", "error", r)
		var err error = nil
		switch x := r.(type) {
		case string:
			err = errors.New(x)
		case error:
			err = x
		default:
			err = errors.New("unknown panic")
		}
		return nil, err
	}
	settings.sessionMu.Lock()
	defer settings.sessionMu.Unlock()
	if settings.disposed {
		return nil, errors.New("datasource instance has been disposed")
	}
	if settings.session != nil && !settings.session.Closed() {
		return settings.session, nil
	}
	cluster, err := settings.clusterForSession(queryHosts)
	if err != nil {
		return nil, err
	}
	session, err := gocql.NewSession(*cluster)
	if err != nil {
		log.DefaultLogger.Info("unable to connect to scylla", "err", err, "clusterHosts", cluster.Hosts)
		return nil, err
	}
	log.DefaultLogger.Debug("Session created successfully")
	settings.session = session
	return session, nil
}

// close releases the session and marks the instance unusable, so a request that
// is still in flight during Dispose cannot resurrect a session that nothing
// would ever close.
func (settings *instanceSettings) close() {
	settings.sessionMu.Lock()
	defer settings.sessionMu.Unlock()
	settings.disposed = true
	if settings.session != nil {
		settings.session.Close()
		settings.session = nil
	}
}
