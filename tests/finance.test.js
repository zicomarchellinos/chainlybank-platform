'use strict';
/** Finance: dashboard summary, goal savings math, bills, split bill. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const {
  BILLERS, billLookupAmount, generatePlnToken, splitEqual, splitManual,
  goalProgress, nextAutodebetDate, summarizeCashflow,
} = require('../src/finance');

test('split equal distributes remainder exactly', () => {
  assert.deepEqual(splitEqual(240000, 3), [80000, 80000, 80000]);
  assert.deepEqual(splitEqual(100000, 3), [33334, 33333, 33333]);
  assert.equal(splitEqual(0, 3), null);
  assert.equal(splitManual(240000, [80000, 80000, 80000]), true);
  assert.equal(splitManual(240000, [80000, 80000]), false);
});

test('goal progress and autodebet schedule', () => {
  assert.equal(goalProgress(1200000, 5000000), 24);
  assert.equal(goalProgress(6000000, 5000000), 100);
  assert.equal(nextAutodebetDate('mingguan', new Date('2026-12-20T00:00:00Z')), '2026-12-27');
  assert.equal(nextAutodebetDate('bulanan', new Date('2026-12-20T00:00:00Z')), '2027-01-20');
  assert.equal(nextAutodebetDate('tahunan'), null);
});

test('bill lookup is deterministic and PLN token is 20 digits', () => {
  assert.equal(BILLERS.length, 8);
  assert.equal(billLookupAmount('pln', '12345678901'), billLookupAmount('pln', '12345678901'));
  assert.ok(billLookupAmount('bpjs', '0001234567890') >= 35000);
  const token = generatePlnToken(() => 0.5);
  assert.match(token, /^\d{4} \d{4} \d{4} \d{4} \d{4}$/);
});

test('cashflow summary by category', () => {
  const now = new Date('2026-12-20T00:00:00Z');
  const s = summarizeCashflow([
    { at: '2026-12-01T00:00:00Z', amount: 5300000, category: 'Pemasukan' },
    { at: '2026-12-02T00:00:00Z', amount: -50000, category: 'Tagihan' },
    { at: '2026-12-03T00:00:00Z', amount: -28000, category: 'Makanan' },
    { at: '2026-11-03T00:00:00Z', amount: -999000, category: 'Makanan' },
  ], now);
  assert.equal(s.income, 5300000);
  assert.equal(s.spending, 78000);
  assert.equal(s.byCategory.Tagihan, 50000);
});

let server; let base; let dbPath; let db; let cookie = '';
before(async () => {
  dbPath = path.join(os.tmpdir(), `chainlybank-finance-test-${process.pid}.db`);
  const created = createApp(dbPath);
  db = created.db;
  await new Promise((resolve) => { server = created.app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'demo@chainlybank.id', password: 'chainlybank-demo' }),
  });
  assert.equal(res.status, 200);
  cookie = (res.headers.get('set-cookie') || '').split(';')[0];
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
});
async function req(method, url, body) {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

test('billers, lookup, split calculate and dashboard endpoints', async () => {
  const billers = await req('GET', '/api/finance/billers');
  assert.equal(billers.status, 200);
  assert.equal(billers.data.billers.length, 8);

  const lookup = await req('POST', '/api/finance/bills/lookup', { type: 'pln', customerId: '12345678901' });
  assert.equal(lookup.status, 200);
  assert.ok(lookup.data.name);
  assert.ok(lookup.data.amount > 0);
  assert.equal(lookup.data.total, lookup.data.amount + lookup.data.fee);

  const bad = await req('POST', '/api/finance/bills/lookup', { type: 'pln', customerId: '123' });
  assert.equal(bad.status, 400);

  const split = await req('POST', '/api/finance/split/calculate', { total: 100000, participants: 3 });
  assert.deepEqual(split.data.shares, [33334, 33333, 33333]);

  const dash = await req('GET', '/api/finance/dashboard');
  assert.equal(dash.status, 200);
  assert.equal(typeof dash.data.balance, 'number');
  assert.ok(Array.isArray(dash.data.series));
});
