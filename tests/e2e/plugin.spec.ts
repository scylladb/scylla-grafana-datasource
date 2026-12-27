import { test, expect } from '@grafana/plugin-e2e';
import type { APIRequestContext } from '@playwright/test';

const PLUGIN = 'scylladb-scylla-datasource';
const HOST_ID = 'SELECT host_id FROM system.local'; // differs per node: shows who answered

// Runs a query through Grafana and the plugin backend. Data sources are in provisioning/.
async function query(request: APIRequestContext, uid: string, queryText: string, options = {}) {
  const response = await request.post('/api/ds/query', {
    data: { from: 'now-1h', to: 'now', queries: [{ refId: 'A', datasource: { uid }, queryText, ...options }] },
  });
  const body = await response.json();
  const result = body.results?.A;
  const frame = result?.frames?.[0];
  const columns: Record<string, unknown[]> = {};
  frame?.schema.fields.forEach((f: { name: string }, i: number) => (columns[f.name] = frame.data.values[i]));
  return { error: result ? result.error : body.message, columns };
}

async function hostIdOf(request: APIRequestContext, host: string) {
  const { error, columns } = await query(request, 'any', HOST_ID, { queryHost: host });
  expect(error).toBeUndefined();
  return columns.host_id[0];
}

test.describe('health check', () => {
  test('connects with the right password', async ({ request }) => {
    const health = await (await request.get('/api/datasources/uid/cluster-only/health')).json();
    expect(health).toMatchObject({ status: 'OK', message: 'Data source is working' });
  });

  test('reports a wrong password', async ({ request }) => {
    const health = await (await request.get('/api/datasources/uid/wrong-password/health')).json();
    expect(health.status).toBe('ERROR');
    expect(health.message).toContain('Username and/or password are incorrect');
  });
});

test('converts CQL types', async ({ request }) => {
  const { error, columns } = await query(request, 'cluster-only', 'SELECT * FROM e2e.types WHERE id = 1');
  expect(error).toBeUndefined();
  expect(columns).toEqual({
    id: [1],
    big: [9000000000],
    small: [300],
    tiny: [7],
    flag: [true],
    dbl: [1.5],
    flt: [2.5],
    dec: [3.25],
    vint: [42],
    txt: ['hello scylla'],
    uid: ['11111111-2222-3333-4444-555555555555'],
    ts: [Date.parse('2026-01-02T03:04:05Z')],
    bin: ['Blob'],
    tags: ['["a","b"]'],
  });
});

test('reads date and counter columns', async ({ request }) => {
  const dates = await query(request, 'cluster-only', 'SELECT d FROM e2e.dates');
  expect(dates).toEqual({ error: undefined, columns: { d: [Date.parse('2026-01-02T00:00:00Z')] } });
  const counters = await query(request, 'cluster-only', 'SELECT c FROM e2e.counters');
  expect(counters).toEqual({ error: undefined, columns: { c: [5] } });
});

test('reads null numbers as 0', async ({ request }) => {
  const nulls = await query(request, 'cluster-only', 'SELECT big, dec, vint FROM e2e.types WHERE id = 2');
  expect(nulls).toEqual({ error: undefined, columns: { big: [0], dec: [0], vint: [0] } });
});

test('an invalid query reports an error', async ({ request }) => {
  const { error } = await query(request, 'cluster-only', 'SELECT nope FROM e2e.types');
  expect(error).toContain('nope');
});

test('the consistency level of the query is used', async ({ request }) => {
  const read = (options = {}) => query(request, 'cluster-only', 'SELECT txt FROM e2e.types WHERE id = 1', options);
  const rows = { error: undefined, columns: { txt: ['hello scylla'] } };
  expect(await read()).toEqual(rows);
  for (const consistency of ['LOCAL_ONE', 'ONE', 'LOCAL_QUORUM', 'QUORUM', 'ALL', 'LOCAL_SERIAL', 'SERIAL']) {
    expect(await read({ consistency }), consistency).toEqual(rows);
  }
  // The keyspace has one replica, so the server cannot serve these.
  for (const consistency of ['TWO', 'THREE']) {
    expect((await read({ consistency })).error, consistency).toContain(`consistency level for cl ${consistency}`);
  }
  expect((await read({ consistency: 'nope' })).error).toContain('invalid consistency');
});

test.describe('host selection', () => {
  test('a query host decides which node answers', async ({ request }) => {
    expect(await hostIdOf(request, 'scylla1')).not.toBe(await hostIdOf(request, 'scylla2'));
  });

  test('all hosts reads from every node', async ({ request }) => {
    const { error, columns } = await query(request, 'cluster-only', HOST_ID, { allHosts: true });
    expect(error).toBeUndefined();
    const expected = [await hostIdOf(request, 'scylla1'), await hostIdOf(request, 'scylla2')];
    expect([...columns.host_id].sort()).toEqual(expected.sort());
    expect(new Set(columns._host).size).toBe(2);
  });

  test('cluster_only always accepts a node of the cluster', async ({ request }) => {
    const errors = [];
    for (let i = 0; i < 40; i++) {
      errors.push((await query(request, 'cluster-only', HOST_ID, { queryHost: 'scylla1' })).error);
    }
    expect(errors.filter(Boolean)).toEqual([]);
  });

  test('cluster_only cannot be pointed at a node of another cluster', async ({ request }) => {
    // The other node is up and Grafana can query it, so only the connection scope is in the way.
    const other = await query(request, 'other-cluster', HOST_ID);
    expect(other.error).toBeUndefined();
    expect(other.columns.host_id).toHaveLength(1);

    for (const options of [
      { queryHost: 'scylla-other' },
      { queryHost: 'scylla-other:9042' },
      { queryHost: 'scylla-other', allHosts: true },
      { queryHost: 'scylla1,scylla-other', allHosts: true }, // hidden behind an allowed node
    ]) {
      const { error, columns } = await query(request, 'cluster-only', HOST_ID, options);
      expect(error, JSON.stringify(options)).toContain('is not part of the cluster');
      expect(columns, JSON.stringify(options)).toEqual({});
    }
  });

  test('cluster_only rejects an address where nothing runs', async ({ request }) => {
    const { error } = await query(request, 'cluster-only', HOST_ID, { queryHost: '10.255.0.1' });
    expect(error).toContain('is not part of the cluster');
  });

  test('specified_list allows only the listed hosts', async ({ request }) => {
    const listed = await query(request, 'specified-list', HOST_ID, { queryHost: 'scylla1' });
    expect(listed.error).toBeUndefined();
    expect(listed.columns.host_id).toEqual([await hostIdOf(request, 'scylla1')]);

    const unlisted = await query(request, 'specified-list', HOST_ID, { queryHost: 'scylla2' });
    expect(unlisted.error).toContain('is not allowed by connection scope');

    const missing = await query(request, 'specified-list', HOST_ID);
    expect(missing.error).toContain('query host is required');
  });
});

// Alert rules run on the server: no browser replaces variables or transforms the result.
test.describe('server-side expressions', () => {
  const LOAD = 'SELECT ts, host, cpu FROM e2e.load';

  // Reduces each series of the query to its sum, as an alert rule does. Returns the sums by label.
  async function sums(request: APIRequestContext, queryText: string, options = {}) {
    const response = await request.post('/api/ds/query', {
      data: {
        from: String(Date.parse('2026-01-02T10:00:30Z')),
        to: String(Date.parse('2026-01-02T10:01:30Z')),
        queries: [
          { refId: 'A', datasource: { uid: 'cluster-only' }, queryText, ...options },
          { refId: 'B', datasource: { uid: '__expr__' }, type: 'reduce', expression: 'A', reducer: 'sum' },
        ],
      },
    });
    const { results, message } = await response.json();
    const series: Record<string, unknown> = {};
    for (const frame of results?.B?.frames ?? []) {
      frame.schema.fields.forEach((f: { labels?: Record<string, string> }, i: number) => {
        series[Object.values(f.labels ?? {}).join()] = frame.data.values[i][0];
      });
    }
    return { error: results?.A?.error ?? results?.B?.error ?? message, series };
  }

  test('a label column gives one series per value', async ({ request }) => {
    const result = await sums(request, `${LOAD} WHERE host IN ('web1', 'web2')`, { format: 'time_series' });
    expect(result).toEqual({ error: undefined, series: { web1: 30, web2: 70 } });
  });

  test('all hosts gives one series per node', async ({ request }) => {
    const { error, series } = await sums(request, "SELECT ts, cpu FROM e2e.load WHERE host = 'web1'", {
      format: 'time_series',
      allHosts: true,
    });
    expect(error).toBeUndefined();
    expect(Object.values(series)).toEqual([30, 30]);
  });

  test('a time series query without rows is not an error', async ({ request }) => {
    const { error } = await sums(request, `${LOAD} WHERE host = 'nope'`, { format: 'time_series' });
    expect(error).toBeUndefined();
  });

  test('the time range variables limit the rows', async ({ request }) => {
    const text = "SELECT ts, cpu FROM e2e.load WHERE host = 'web1' AND ts >= ${__from} AND ts <= $__to";
    expect(await sums(request, text)).toEqual({ error: undefined, series: { '': 20 } });
  });

  // Evaluates a complete alert rule: the sum of each series is above 30. Returns its alerts.
  async function evaluateRule(request: APIRequestContext, queryText: string, options = {}) {
    const from = Math.round((Date.now() - Date.parse('2026-01-02T10:00:30Z')) / 1000);
    const step = (refId: string, datasourceUid: string, model: object) => ({
      refId,
      datasourceUid,
      relativeTimeRange: { from, to: 0 },
      model: { refId, ...model },
    });
    const response = await request.post('/api/v1/rule/test/grafana', {
      data: {
        folderUid: 'e2e',
        folderTitle: 'e2e',
        ruleGroup: 'e2e',
        rule: {
          for: '0s',
          grafana_alert: {
            title: 'load',
            condition: 'C',
            no_data_state: 'NoData',
            exec_err_state: 'Error',
            data: [
              step('A', 'cluster-only', { queryText, ...options }),
              step('B', '__expr__', { type: 'reduce', expression: 'A', reducer: 'sum' }),
              step('C', '__expr__', { type: 'math', expression: '$B > 30' }),
            ],
          },
        },
      },
    });
    expect(response.ok(), await response.text()).toBeTruthy();
    const alerts: Array<{ labels: Record<string, string>; annotations: Record<string, string> }> = await response.json();
    return alerts.map(({ labels, annotations }) => ({
      host: labels.host,
      error: annotations.Error,
      values: JSON.parse(annotations.__values__ ?? 'null'),
    }));
  }

  test.describe('alert rule', () => {
    test.beforeAll(async ({ request }) => {
      const folder = await request.post('/api/folders', { data: { uid: 'e2e', title: 'e2e' } });
      expect([200, 409, 412]).toContain(folder.status()); // a retry finds the folder of the first run
    });

    test('evaluates each label value on its own, in the time range', async ({ request }) => {
      const text = `${LOAD} WHERE host IN ('web1', 'web2') AND ts >= \${__from} AND ts <= \${__to}`;
      const alerts = await evaluateRule(request, text, { format: 'time_series' });
      expect(alerts.sort((a, b) => a.host.localeCompare(b.host))).toEqual([
        { host: 'web1', error: undefined, values: { B: 20, C: 0 } },
        { host: 'web2', error: undefined, values: { B: 40, C: 1 } },
      ]);
    });

    // A limit of Grafana, described in the README: alerts are told apart by their labels only.
    test('rejects two numeric columns', async ({ request }) => {
      const text = "SELECT ts, host, cpu, mem FROM e2e.load WHERE host = 'web1'";
      const alerts = await evaluateRule(request, text, { format: 'time_series' });
      expect(alerts).toHaveLength(1);
      expect(alerts[0].error).toContain('duplicate results with labels');
    });
  });
});

const EVENTS =
  'SELECT ts AS time, ts_end AS "timeEnd", message AS text, labels AS tags FROM e2e.events' +
  " WHERE service = 'api' AND ts >= ${__from} AND ts <= ${__to}";

test('an annotation query keeps nulls and separates tags with commas', async ({ request }) => {
  const text = EVENTS.replace('${__from}', "'2026-01-02'").replace('${__to}', "'2026-01-03'");
  const { error, columns } = await query(request, 'cluster-only', text, { format: 'annotations' });
  expect(error).toBeUndefined();
  expect(columns).toEqual({
    time: [Date.parse('2026-01-02T10:00:15Z'), Date.parse('2026-01-02T10:00:45Z')],
    timeEnd: [Date.parse('2026-01-02T10:00:30Z'), null],
    text: ['maintenance window', 'deployed v2'],
    tags: ['db,planned', null],
  });
});

test.describe('in the browser', () => {
  test('config editor saves and tests a data source', async ({ createDataSource, gotoDataSourceConfigPage, page }) => {
    const ds = await createDataSource({
      type: PLUGIN,
      jsonData: { host: 'nowhere.invalid' },
      secureJsonData: { user: 'e2e', password: 'e2e-password' },
    });
    const configPage = await gotoDataSourceConfigPage(ds.uid);
    await page.getByPlaceholder('Host or comma-separated host list').fill('scylla1');
    await expect(configPage.saveAndTest()).toBeOK();
    await expect(configPage).toHaveAlert('success', { hasText: 'Data source is working' });
  });

  test('config editor keeps the user when a password is typed', async ({ createDataSourceConfigPage, page }) => {
    const configPage = await createDataSourceConfigPage({ type: PLUGIN });
    await page.getByPlaceholder('Host or comma-separated host list').fill('scylla1');
    await page.getByPlaceholder('A Database user').fill('e2e');
    await page.getByPlaceholder('secure json field (backend only)').fill('e2e-password');
    await expect(page.getByPlaceholder('A Database user')).toHaveValue('e2e');
    await expect(configPage.saveAndTest()).toBeOK();
  });

  test('query editor runs a query and reads from all hosts', async ({ panelEditPage }) => {
    await panelEditPage.datasource.set('cluster-only');
    await panelEditPage.setVisualization('Table');
    const row = panelEditPage.getQueryEditorRow('A');
    await row.getByRole('textbox').first().fill('SELECT txt FROM e2e.types WHERE id = 1');
    await expect(panelEditPage.refreshPanel()).toBeOK();
    await expect(panelEditPage.panel.data).toContainText(['hello scylla']);

    await row.getByText('All host', { exact: true }).click();
    await expect(panelEditPage.panel.fieldNames).toContainText(['txt', '_host']);
  });

  test('query editor sets the consistency level', async ({ panelEditPage, page }) => {
    await panelEditPage.datasource.set('cluster-only');
    await panelEditPage.setVisualization('Table');
    const row = panelEditPage.getQueryEditorRow('A');
    await row.getByRole('textbox').first().fill('SELECT txt FROM e2e.types WHERE id = 1');
    const consistency = row.getByRole('combobox', { name: 'Consistency' });
    await expect(consistency).toHaveValue('LOCAL_ONE');

    await consistency.click();
    await page.getByRole('option', { name: 'LOCAL_QUORUM', exact: true }).click();
    await expect(consistency).toHaveValue('LOCAL_QUORUM');
    const response = await panelEditPage.refreshPanel();
    expect(response.request().postDataJSON().queries[0].consistency).toBe('LOCAL_QUORUM');
    await expect(panelEditPage.panel.data).toContainText(['hello scylla']);
  });

  test('query editor turns a label column into series', async ({ panelEditPage }) => {
    await panelEditPage.datasource.set('cluster-only');
    await panelEditPage.setVisualization('Table');
    const row = panelEditPage.getQueryEditorRow('A');
    await row.getByRole('textbox').first().fill("SELECT ts, host, cpu FROM e2e.load WHERE host IN ('web1', 'web2')");
    await expect(panelEditPage.refreshPanel()).toBeOK();
    await expect(panelEditPage.panel.fieldNames).toContainText(['ts', 'host', 'cpu']);

    await row.getByText('Time series', { exact: true }).click();
    await expect(panelEditPage.panel.fieldNames).toContainText(['ts', 'web1', 'web2']);
  });

  test('dashboard variables work in the query text and the host', async ({ request, gotoDashboardPage, page }) => {
    const variable = (name: string, value: string) => ({
      name,
      type: 'custom',
      query: value,
      current: { text: value, value },
      options: [{ text: value, value, selected: true }],
    });
    const response = await request.post('/api/dashboards/db', {
      data: {
        overwrite: true,
        dashboard: {
          uid: 'e2e-variables',
          title: 'e2e variables',
          templating: { list: [variable('id', '1'), variable('host', 'scylla2')] },
          panels: [
            {
              id: 1,
              type: 'table',
              title: 'by variable',
              gridPos: { x: 0, y: 0, w: 24, h: 8 },
              datasource: { uid: 'any', type: PLUGIN },
              targets: [{ refId: 'A', queryText: 'SELECT txt FROM e2e.types WHERE id = $id', queryHost: '$host' }],
            },
          ],
        },
      },
    });
    expect(response.ok()).toBeTruthy();
    await gotoDashboardPage({ uid: 'e2e-variables' });
    await expect(page.getByText('hello scylla')).toBeVisible();
  });

  test.describe('annotations', () => {
    test.beforeEach(async ({ request }) => {
      const response = await request.post('/api/dashboards/db', {
        data: {
          overwrite: true,
          dashboard: {
            uid: 'e2e-annotations',
            title: 'e2e annotations',
            time: { from: '2026-01-02T10:00:00.000Z', to: '2026-01-02T10:01:00.000Z' },
            annotations: {
              list: [
                {
                  name: 'events',
                  enable: true,
                  iconColor: 'red',
                  datasource: { uid: 'cluster-only', type: PLUGIN },
                  target: { refId: 'Anno', queryText: EVENTS },
                },
              ],
            },
            panels: [
              {
                id: 1,
                type: 'timeseries',
                title: 'load',
                gridPos: { x: 0, y: 0, w: 24, h: 12 },
                datasource: { uid: 'cluster-only', type: PLUGIN },
                targets: [{ refId: 'A', queryText: "SELECT ts, cpu FROM e2e.load WHERE host = 'web1'" }],
              },
            ],
          },
        },
      });
      expect(response.ok()).toBeTruthy();
    });

    test('rows are shown as events on a graph', async ({ gotoDashboardPage, page, selectors }) => {
      const dashboard = await gotoDashboardPage({ uid: 'e2e-annotations' });
      const markers = dashboard.getByGrafanaSelector(selectors.pages.Dashboard.Annotations.marker);
      await expect(markers).toHaveCount(2);

      await markers.first().hover();
      await expect(page.getByText('maintenance window')).toBeVisible();
      await expect(page.getByText('planned', { exact: true })).toBeVisible();
      await expect(page.getByText('db', { exact: true })).toBeVisible();
    });

    test('the annotation editor runs the query', async ({ gotoDashboardPage, page }) => {
      // Index 0 is the annotation that Grafana adds to each dashboard.
      const queryParams = new URLSearchParams({ editview: 'annotations', editIndex: '1' });
      await gotoDashboardPage({ uid: 'e2e-annotations', queryParams });
      const result = page.getByText('2 events (from 4 fields)');
      // Some Grafana versions have the editor in the sidebar of the dashboard and not in the settings.
      const sidebar = page.getByRole('button', { name: 'Take me there' });
      await expect(result.or(sidebar)).toBeVisible();
      if (await sidebar.isVisible()) {
        await sidebar.click();
        await page.getByText('events', { exact: true }).last().click();
        await page.getByRole('button', { name: 'Open query editor' }).click();
      }
      await expect(result).toBeVisible();
      await expect(page.getByText('All host', { exact: true })).toBeVisible();
      await expect(page.getByText('Time series', { exact: true })).toBeHidden();
    });
  });
});
