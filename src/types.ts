import { DataQuery, DataSourceJsonData } from '@grafana/data';

export type ConnectionScope = 'cluster_only' | 'specified_list' | 'any';

export const DEFAULT_CONNECTION_SCOPE: ConnectionScope = 'cluster_only';

export interface MyQuery extends DataQuery {
  queryText?: string;
  queryHost?: string;
  allHosts?: boolean;
  /**
   * time_series: text columns become labels, with one series per value.
   * annotations: nulls stay null and text collections are comma separated. Set for each annotation query.
   */
  format?: 'table' | 'time_series' | 'annotations';
}

export const DEFAULT_QUERY: Partial<MyQuery> = {
  queryText: '',
  queryHost: '',
  allHosts: false,
};

/**
 * These are options configured for each DataSource instance
 */
export interface MyDataSourceOptions extends DataSourceJsonData {
  host?: string;
  connectionScope?: ConnectionScope;
  enableTls?: boolean;
  tlsCaCertPath?: string;
  tlsClientCertPath?: string;
  tlsClientKeyPath?: string;
  tlsSkipVerify?: boolean;
}

/**
 * Value that is used in the backend, but never sent over HTTP to the frontend
 */
export interface MySecureJsonData {
  user?: string;
  password?: string;
}
