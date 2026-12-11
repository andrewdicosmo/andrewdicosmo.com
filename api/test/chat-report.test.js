const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/functions/chat-report.js'), 'utf8');

function reportFixture(now, { accepted = true } = {}) {
  let handler;
  const messages = [];
  const records = new Map();
  const table = {
    createTable: async () => {},
    getEntity: async (_, date) => {
      if (records.has(date)) return records.get(date);
      throw Object.assign(new Error('Not found'), { statusCode: 404 });
    },
    upsertEntity: async (entity) => records.set(entity.rowKey, entity),
    listEntities: async function* () {}
  };
  class ReportDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return new Date(now).valueOf(); }
  }
  const dependencies = {
    '@azure/functions': { app: { http: (_, config) => { handler = config.handler; } } },
    '@azure/data-tables': { TableClient: { fromConnectionString: () => table } },
    '../chat-storage': { recentSessions: async () => [] },
    '../chat-email': {
      emailShell: (_, html) => html,
      sendReport: async (message) => { messages.push(message); return { accepted }; }
    }
  };
  vm.runInNewContext(source, {
    require: (name) => {
      assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency: ${name}`);
      return dependencies[name];
    },
    Date: ReportDate,
    process: { env: {
      CHAT_REPORT_SECRET: 'test-secret',
      STORAGE_CONNECTION_STRING: 'test-storage',
      MAIL_TO: 'owner@example.com'
    } }
  });
  const call = (secret = 'test-secret') => handler({
    headers: new Map([['x-chat-report-secret', secret]]),
    json: async () => ({})
  }, { log: () => {}, error: () => {} });
  return { call, messages, records };
}

test('waits until 8 AM Chicago in both winter and daylight-saving time', async () => {
  for (const now of ['2026-12-10T13:59:59Z', '2026-07-10T12:59:59Z']) {
    const fixture = reportFixture(now);
    assert.equal((await fixture.call()).status, 204);
    assert.equal(fixture.messages.length, 0);
    assert.equal(fixture.records.size, 0);
  }
});

test('sends at 8 AM Chicago in both winter and daylight-saving time', async () => {
  for (const now of ['2026-12-10T14:00:00Z', '2026-07-10T13:00:00Z']) {
    const fixture = reportFixture(now);
    assert.equal((await fixture.call()).jsonBody.ok, true);
    assert.equal(fixture.messages.length, 1);
    assert.equal(fixture.records.size, 1);
  }
});

test('a late scheduled run sends once and later checks skip the same Chicago date', async () => {
  // December 11 UTC is still December 10 in Chicago.
  const fixture = reportFixture('2026-12-11T04:00:00Z');
  const response = await fixture.call();
  assert.equal(response.jsonBody.ok, true);
  assert.equal(response.jsonBody.date, '2026-12-10');
  assert.equal(fixture.messages[0].recipient, 'owner@example.com');
  assert.match(fixture.messages[0].subject, /2026-12-10$/);
  assert.ok(fixture.records.has('2026-12-10'));
  assert.equal((await fixture.call()).status, 204);
  assert.equal(fixture.messages.length, 1);
});

test('a failed email is not recorded as sent, allowing a later attempt', async () => {
  const fixture = reportFixture('2026-12-10T17:00:00Z', { accepted: false });
  assert.equal((await fixture.call()).status, 502);
  assert.equal(fixture.records.size, 0);
});

test('rejects an unauthenticated report request without sending', async () => {
  const fixture = reportFixture('2026-12-10T17:00:00Z');
  assert.equal((await fixture.call('wrong-secret')).status, 401);
  assert.equal(fixture.messages.length, 0);
  assert.equal(fixture.records.size, 0);
});
