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
});
