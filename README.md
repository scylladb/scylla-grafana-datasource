# Scylla/Apache Cassandra Backend Plugin

The plugin is currently in Alpha and not ready for comercial usage.

[![CircleCI](https://circleci.com/gh/grafana/simple-datasource-backend/tree/master.svg?style=svg)](https://circleci.com/gh/grafana/simple-datasource-backend/tree/master)

This plugin allows connecting Scylla or Appahe Cassandra to Grafana.

## What is Scylla Grafana Data Source Backend Plugin?

A [Backend plugins](https://grafana.com/developers/plugin-tools/key-concepts/backend-plugins/) is a type of data-source plugin that runs on the server.
That means that that from IP connectivity, your Database (Scylla or Appache Cassanra) should be accessible from the grafana server.


## Getting started
Use Grafana 13.2 or higher
* Download and place the datasouce in grafana/plugins directory.

This plugin is not signed yet, Granfa will not allow loading it by default. you should enable it by adding:

for example, if you are using Grafana with containers, add:
```
-e "GF_PLUGINS_ALLOW_LOADING_UNSIGNED_PLUGINS=scylladb-scylla-datasource"
```

You can now add the scylla data source. You may configure a host in the cluster to
connect to by default; alternatively the host can be supplied per query and the cluster
connection is created on demand. Optional configuration includes username/password
authentication and TLS/mTLS (see below).

When adding a panel use CQL to get the data.
you can only do select statements, but any valid select would work.

### Creating a graph

A graph needs a `timestamp` (or `date`) column and at least one numeric column. For example, with this table:

```sql
CREATE TABLE demo.load (host text, ts timestamp, cpu double, mem double, PRIMARY KEY (host, ts));
```

1. Add a panel, choose the **Time series** visualization and select the Scylla data source.
2. Enter the query in **Query Text**:

```sql
SELECT ts, cpu, mem FROM demo.load WHERE host = 'web1' AND ts >= ${__from} AND ts <= ${__to}
```

3. Refresh the panel. Each numeric column is a line in the graph:

![A time series panel with its CQL query](docs/time-series.png)

Grafana replaces `${__from}` and `${__to}` with the time range of the dashboard, so the query reads only the
rows that the graph shows.

**One line per host:** to draw a line for each value of a text column, select that column too:

```sql
SELECT ts, host, cpu FROM demo.load WHERE host IN ('web1', 'web2') AND ts >= ${__from} AND ts <= ${__to}
```

Then select **Time series** next to the query. Each combination of values in the text and boolean columns becomes
a line, and the rows are sorted by time. Without it, the values of all the hosts are joined into a single line.

With a text or boolean column, a **Time series** result is limited to 10 million cells: the number of different
timestamps multiplied by the number of lines plus one, for the time. A larger result is an error. Do not select a text column that is different in each row, such as a UUID,
because each value becomes a line. If the columns are right, use a shorter time range.

**Alerts:** an alert rule can use the same queries, with `${__from}` and `${__to}` as the time range of the rule.
Select **Time series** when the query returns a text column or reads from all hosts; each line is then evaluated
on its own. Select only one numeric column: Grafana tells alerts apart by their labels, so two columns such as `cpu`
and `mem` fail with `duplicate results`. Use a separate query for each. Other forms, such as `${__from:date}`, and dashboard variables do not work in an alert rule.


### Consistency level

**Consistency** next to the query sets the consistency level of the read. The default is `LOCAL_ONE`, also for
queries that were saved without one. A higher level, such as `LOCAL_QUORUM`, waits for more replicas: the query is
slower, and fails when not enough replicas are available. In a provisioned dashboard, set `consistency` in the query,
e.g. `"consistency": "LOCAL_QUORUM"`.

### Annotations

Rows can be shown as events on the graphs of a dashboard. For example, with this table:

```sql
CREATE TABLE demo.events (service text, ts timestamp, ts_end timestamp, message text, labels set<text>, PRIMARY KEY (service, ts));
```

Add an annotation query in the dashboard settings, select the Scylla data source and enter the query:

```sql
SELECT ts AS time, ts_end AS "timeEnd", message AS text, labels AS tags FROM demo.events
WHERE service = 'api' AND ts >= ${__from} AND ts <= ${__to}
```

* `time` and `text` are required. Without columns of these names, Grafana uses the first time column and the first text column.
* `timeEnd` is optional. A row that has it is shown as a region; a row where it is null is a single point in time.
* `tags` is optional: a `list<text>` or `set<text>` column, or a text column with commas between the tags.

Instead of `AS`, you can choose the column for each of these in the annotation editor.

## For Scylla-Monitoring Users
* Use a Scylla-Monitoring version that runs Grafana 13.2 or higher
* Either edit and add the the `ALLOW_PLUGINS` to `start-grafana.sh` or use the command line flag to `start-all.sh`
```
./start-all.sh -s scylla_servers.yml -c "GF_PLUGINS_ALLOW_LOADING_UNSIGNED_PLUGINS=scylladb-scylla-datasource"

```
### Configure the datasoure from file
* If you do not want to configure the data source on every restart, edit `grafana/datasource.yml`
And add:
```
- name: scylla-datasource
  type: scylladb-scylla-datasource
  orgId: 1
  isDefault:
  jsonData:
    host: 'node-ip'
```
Replacing `node-ip` with an ip of a node in the cluster.

To support user and password add `secureJsonData` to `grafana/datasource.yml`
```
- name: scylla-datasource
  type: scylladb-scylla-datasource
  orgId: 1
  isDefault:
  jsonData:
    host: 'node-ip'
  secureJsonData:
    user: 'cassandra'
    password: 'cassandra'
```

### Connection scope and query hosts

`connectionScope` in `jsonData` controls which hosts a query may be routed to:

* `cluster_only` (default) - queries may target any node of the cluster reached through `host`. A query host that is not part of that cluster is rejected.
* `specified_list` - queries may only target nodes listed in `host`. A query host is required.
* `any` - no restriction on the query host. This is the only scope that allows `host` to be left empty:

```
- name: scylla-datasource
  type: scylladb-scylla-datasource
  orgId: 1
  isDefault:
  jsonData:
    host: ''
    connectionScope: 'any'
```

With this configuration the connection is created on demand from the hosts supplied by the
first query (for example a `queryHost` bound to a dashboard variable), which is how
Scylla-Monitoring uses the plugin.

A datasource instance holds a single connection and therefore serves a **single cluster** in
every connection scope. With `any` and an empty `host`, the first query's hosts decide which
cluster that is; hosts from another cluster in later queries fail to resolve until the
connection is re-established (a datasource settings change or a Grafana restart). To query
several clusters, configure one datasource per cluster.

### TLS / mTLS

To connect to a cluster that requires encryption in transit, or mutual TLS
client-certificate authentication, set `enableTls` in `jsonData` along with
the paths (on the Grafana server's filesystem, not the browser) to the
relevant PEM files:

Note: the default installation runs Grafana in a Docker container, so the
certificate files must be mounted into the container, e.g.
`-v /path/to/certs:/etc/grafana/certs`.

```
- name: scylla-datasource
  type: scylladb-scylla-datasource
  orgId: 1
  isDefault:
  jsonData:
    host: 'node-ip'
    enableTls: true
    tlsCaCertPath: '/etc/grafana/certs/ca.pem'
    tlsClientCertPath: '/etc/grafana/certs/client-cert.pem'
    tlsClientKeyPath: '/etc/grafana/certs/client-key.pem'
    tlsSkipVerify: false
```

* `enableTls` - enables TLS for the connection; required for any of the other TLS fields to take effect.
  With TLS enabled the plugin connects to port 9142 (Scylla's `native_transport_port_ssl`) unless the
  host gives an explicit port, e.g. `node-ip:9042` for a cluster that serves TLS on the regular CQL port.
  An explicit port is used for every node in the cluster, not only the configured one, so all hosts
  that give a port must give the same one.
* `tlsCaCertPath` - path to a CA certificate used to verify the server's certificate. Optional; omit to use the system trust store.
  The file must include the root CA: the chain is validated up to a self-signed root, so a file with only an
  intermediate CA is rejected (`no valid certificate chain terminating at a self-signed root`). Append the root
  CA to the file if it currently holds only the intermediate.
* `tlsClientCertPath` / `tlsClientKeyPath` - paths to a client certificate/key pair, required together for mutual TLS (mTLS). Leave both empty for plain TLS without client authentication.
* `tlsSkipVerify` - when `true`, disables server certificate/hostname verification. Not recommended outside of testing.

TLS/mTLS can be combined with `user`/`password` authentication from
`secureJsonData` above; the two are independent settings.

### Configure the Datasource using Grafana API:
Grafana API allows adding datasource.
The following will add a data source without a username and password, replace the `ADMIN_PASSWORD`
with Grafana's Admin password

```
curl -XPOST -i http://admin:$ADMIN_PASSWORD@localhost:3000/api/datasources \
     --data-binary '{"name": "scylla-datasource","type": "scylladb-scylla-datasource", \
     "orgId": 1,"access":"proxy", "jsonData":{"host": ""}}' -H "Content-Type: application/json"
```

The following example shows how to configure the plugin with username and password
```
curl -XPOST -i http://admin:$ADMIN_PASSWORD@localhost:3000/api/datasources \
     --data-binary '{"name": "scylla-datasource","type": "scylladb-scylla-datasource", "orgId": 1,"access":"proxy", \
     "jsonData":{"host": ""}, "secureJsonData":{"user": "scylla", "password": "scylla"}}' \
      -H "Content-Type: application/json"
```

The following example shows how to configure the plugin with TLS/mTLS, using
paths to PEM files on the Grafana server:
```
curl -XPOST -i http://admin:$ADMIN_PASSWORD@localhost:3000/api/datasources \
     --data-binary '{"name": "scylla-datasource","type": "scylladb-scylla-datasource", "orgId": 1,"access":"proxy", \
     "jsonData":{"host": "", "enableTls": true, "tlsCaCertPath": "/etc/grafana/certs/ca.pem", \
     "tlsClientCertPath": "/etc/grafana/certs/client-cert.pem", "tlsClientKeyPath": "/etc/grafana/certs/client-key.pem"}}' \
      -H "Content-Type: application/json"
```


## Compiling the data source by yourself
A data source backend plugin consists of both frontend and backend components.

### Frontend

1. Install dependencies

```bash
npm install
```

2. Build plugin in development mode and run in watch mode

```bash
npm run dev
```

3. Build plugin in production mode

```bash
npm run build
```

### Backend

1. Update [Grafana plugin SDK for Go](https://grafana.com/developers/plugin-tools/key-concepts/backend-plugins/grafana-plugin-sdk-for-go/) dependency to the latest minor version:

```bash
go get -u github.com/grafana/grafana-plugin-sdk-go
go mod tidy
```


2. Build backend plugin binaries for Linux, Windows and Darwin:
```BASH
mage -v
```

3. List all available Mage targets for additional commands:
```BASH
mage -l
```

### End-to-end tests

```bash
npm run e2e
```

This builds the plugin, starts a two-node ScyllaDB cluster, a separate ScyllaDB node and Grafana in Docker, and tests the plugin
through the Grafana API and a browser. It needs Docker with the compose plugin, Go and Node.js, and removes
the containers when it ends. Grafana uses local port 13000; set `E2E_PORT` to change it.

```bash
GRAFANA_VERSION=13.4.0 SCYLLA_VERSION=2026.1 npm run e2e   # other versions
E2E_SKIP_BUILD=1 npm run e2e -- --grep "host selection"    # test dist/ as it is, some tests only
```

## Learn more

- [Grafana plugin SDK for Go](https://grafana.com/developers/plugin-tools/key-concepts/backend-plugins/grafana-plugin-sdk-for-go/)
