'use strict';
/** E-wallet, pulsa/data, QRIS payload and crypto (all simulated). */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { buildQrisPayload, parseQrisPayload, detectOperator } = require('../src/services');

let server, base, dbPath, db;
const jars = new Map();

before(async () => {
  dbPath = path.join(os.tmpdir(), `chainlybank-features-test-${process.pid}.db`);
  const created = createApp(dbPath);
  db = created.db;
  await new Promise((resolve) => { server = created.app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
});

async function req(method, url, { body, jar } = {}) {
  const res = await fetch(base + url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(jar && jars.get(jar) ? { Cookie: jars.get(jar) } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = res.headers.get('set-cookie');
  if (jar && setCookie) jars.set(jar, setCookie.split(';')[0]);
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}
const PIN = '123456';
async function loginDemo() {
  const r = await req('POST', '/api/auth/login', {
    jar: 'demo', body: { email: 'demo@chainlybank.id', password: 'chainlybank-demo' },
  });
  assert.equal(r.status, 200);
}
async function balance() {
  const r = await req('GET', '/api/account', { jar: 'demo' });
  return r.data.account.balance;
}

test('operator detection from prefixes', () => {
  assert.equal(detectOperator('081234567890').name, 'Telkomsel');
  assert.equal(detectOperator('085712345678').name, 'Indosat');
  assert.equal(detectOperator('087812345678').name, 'XL');
  assert.equal(detectOperator('083812345678').name, 'Axis');
  assert.equal(detectOperator('089612345678').name, 'Tri');
  assert.equal(detectOperator('088812345678').name, 'Smartfren');
  assert.equal(detectOperator('+6281234567890').name, 'Telkomsel');
  assert.equal(detectOperator('080012345678'), null);
});

test('qris payload build/parse round-trip + CRC tamper rejected', () => {
  const payload = buildQrisPayload({ name: 'Warung Kopi Chainly', city: 'Jakarta', amount: 25000 });
  const parsed = parseQrisPayload(payload);
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.name, 'WARUNG KOPI CHAINLY');
  assert.equal(parsed.city, 'JAKARTA');
  assert.equal(parsed.amount, 25000);
  assert.equal(parsed.dynamic, true);
  const staticPayload = buildQrisPayload({ name: 'Kedai Arunika', city: 'Bandung', amount: 0 });
  assert.equal(parseQrisPayload(staticPayload).amount, 0);
  const tampered = payload.slice(0, -1) + (payload.endsWith('0') ? '1' : '0');
  assert.equal(parseQrisPayload(tampered).error, 'crc');
  assert.ok(parseQrisPayload('bukan qris').error);
  // Receive-QR sync token (cross-device credit routing) round-trips.
  const recv = buildQrisPayload({ name: 'Pengguna Demo', city: 'Jakarta', amount: 30000,
    merchantId: '1018469211', ref: 'CB1018469211', accountNumber: '1018469211',
    accountToken: '85ba0920777ea3e5' });
  const recvParsed = parseQrisPayload(recv);
  assert.equal(recvParsed.destinationAccount, '1018469211');
  assert.equal(recvParsed.destinationToken, '85ba0920777ea3e5');
  assert.equal(recvParsed.amount, 30000);
});

test('ewallet topup: fee deducted, name detected, history recorded', async () => {
  await loginDemo();
  const beforeBal = await balance();
  const r = await req('POST', '/api/ewallet/topup', {
    jar: 'demo', body: { wallet: 'DANA', phone: '+6281234567890', amount: 50000, pin: PIN },
  });
  assert.equal(r.status, 201);
  assert.equal(r.data.fee, 1000);
  assert.equal(r.data.total, 51000);
  assert.equal(r.data.phone, '081234567890');
  assert.ok(r.data.recipientName.length > 3);
  assert.equal(r.data.balance, beforeBal - 51000);
  assert.equal(r.data.transaction.type, 'ewallet');

  const ovo = await req('POST', '/api/ewallet/topup', {
    jar: 'demo', body: { wallet: 'ovo', phone: '085712345678', amount: 10000, pin: PIN },
  });
  assert.equal(ovo.status, 201);
  assert.equal(ovo.data.fee, 1500);

  const hist = await req('GET', '/api/transactions?type=ewallet', { jar: 'demo' });
  assert.ok(hist.data.transactions.length >= 2);
});

test('ewallet validation, wrong PIN, insufficient balance', async () => {
  const badPhone = await req('POST', '/api/ewallet/topup', {
    jar: 'demo', body: { wallet: 'DANA', phone: '12345', amount: 50000, pin: PIN },
  });
  assert.equal(badPhone.status, 400);
  const badWallet = await req('POST', '/api/ewallet/topup', {
    jar: 'demo', body: { wallet: 'PayPal', phone: '081234567890', amount: 50000, pin: PIN },
  });
  assert.equal(badWallet.status, 400);
  const wrongPin = await req('POST', '/api/ewallet/topup', {
    jar: 'demo', body: { wallet: 'DANA', phone: '081234567890', amount: 50000, pin: '999999' },
  });
  assert.equal(wrongPin.status, 401);
  const tooBig = await req('POST', '/api/ewallet/topup', {
    jar: 'demo', body: { wallet: 'DANA', phone: '081234567890', amount: 999999999, pin: PIN },
  });
  assert.equal(tooBig.status, 400);
  assert.equal(tooBig.data.code, 'INSUFFICIENT_BALANCE');
});

test('pulsa & data: catalog price, markup fee, operator, insufficient', async () => {
  const products = await req('GET', '/api/pulsa/products');
  assert.equal(products.status, 200);
  assert.equal(products.data.pulsa.find((p) => p.id === 'pulsa-50000').price, 51500);
  assert.equal(products.data.data.find((p) => p.id === 'data-5gb').price, 42000);

  const beforeBal = await balance();
  const pulsa = await req('POST', '/api/pulsa', {
    jar: 'demo', body: { phone: '081234567890', productId: 'pulsa-50000', pin: PIN },
  });
  assert.equal(pulsa.status, 201);
  assert.equal(pulsa.data.operator, 'Telkomsel');
  assert.equal(pulsa.data.fee, 1500);
  assert.equal(pulsa.data.total, 51500);
  assert.equal(pulsa.data.balance, beforeBal - 51500);
  assert.equal(pulsa.data.transaction.type, 'pulsa');

  const data = await req('POST', '/api/pulsa', {
    jar: 'demo', body: { phone: '089612345678', productId: 'data-5gb', pin: PIN },
  });
  assert.equal(data.status, 201);
  assert.equal(data.data.operator, 'Tri');
  assert.equal(data.data.transaction.type, 'data');
  assert.equal(data.data.total, 42000);

  const unknown = await req('POST', '/api/pulsa', {
    jar: 'demo', body: { phone: '080012345678', productId: 'pulsa-50000', pin: PIN },
  });
  assert.equal(unknown.status, 400);
  const badProduct = await req('POST', '/api/pulsa', {
    jar: 'demo', body: { phone: '081234567890', productId: 'pulsa-12345', pin: PIN },
  });
  assert.equal(badProduct.status, 400);
});

test('qris pay via EMVCo payload: dynamic amount wins, bad CRC rejected', async () => {
  const beforeBal = await balance();
  const payload = buildQrisPayload({ name: 'Warung Kopi Chainly', city: 'Jakarta', amount: 25000 });
  const r = await req('POST', '/api/qris/pay', {
    jar: 'demo', body: { payload, amount: 1, pin: PIN }, // client amount must be ignored
  });
  assert.equal(r.status, 201);
  assert.equal(r.data.merchant, 'WARUNG KOPI CHAINLY');
  assert.equal(r.data.amount, 25000);
  assert.equal(r.data.balance, beforeBal - 25000);

  const staticPayload = buildQrisPayload({ name: 'Kedai Arunika', city: 'Bandung', amount: 0 });
  const r2 = await req('POST', '/api/qris/pay', {
    jar: 'demo', body: { payload: staticPayload, amount: 18000, pin: PIN },
  });
  assert.equal(r2.status, 201);
  assert.equal(r2.data.amount, 18000);

  const tampered = payload.slice(0, -1) + (payload.endsWith('0') ? '1' : '0');
  const bad = await req('POST', '/api/qris/pay', {
    jar: 'demo', body: { payload: tampered, pin: PIN },
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.code, 'INVALID_QRIS_PAYLOAD');

  // legacy merchant+amount still works
  const legacy = await req('POST', '/api/qris/pay', {
    jar: 'demo', body: { merchant: 'Toko Sari', amount: 10000, pin: PIN },
  });
  assert.equal(legacy.status, 201);
});

test('crypto prices simulated + buy/sell round-trip with 0.1% fees and P/L', async () => {
  const prices = await req('GET', '/api/crypto/prices');
  assert.equal(prices.status, 200);
  assert.equal(prices.data.coins.length, 6);
  const btc = prices.data.coins.find((c) => c.sym === 'BTC');
  assert.ok(btc.priceIdr > 1500000000 && btc.priceIdr < 1900000000);
  assert.ok(btc.priceUsd > 0);
  assert.equal(prices.data.simulated, true);

  const beforeBal = await balance();
  const buy = await req('POST', '/api/crypto/buy', {
    jar: 'demo', body: { coin: 'BTC', amountIdr: 1000000, pin: PIN },
  });
  assert.equal(buy.status, 201);
  assert.equal(buy.data.fee, 1000); // 0.1% of Rp1.000.000
  assert.ok(buy.data.qty > 0);
  assert.equal(buy.data.balance, beforeBal - 1000000);
  const holding = buy.data.portfolio.holdings.find((h) => h.coin === 'BTC');
  assert.ok(holding && holding.qty > 0 && holding.avgCost > 0);

  // sell half, then the rest
  const sellHalf = await req('POST', '/api/crypto/sell', {
    jar: 'demo', body: { coin: 'BTC', percent: 50, pin: PIN },
  });
  assert.equal(sellHalf.status, 201);
  assert.ok(sellHalf.data.credit > 400000 && sellHalf.data.credit < 600000);
  assert.ok(typeof sellHalf.data.profitLoss === 'number');

  const sellRest = await req('POST', '/api/crypto/sell', {
    jar: 'demo', body: { coin: 'BTC', percent: 100, pin: PIN },
  });
  assert.equal(sellRest.status, 201);
  const afterBal = await balance();
  // round-trip: back roughly the Rp1.000.000 minus two 0.1% fees + tiny drift
  assert.ok(Math.abs(afterBal - beforeBal) < 30000,
    `round-trip drift too large: ${beforeBal} -> ${afterBal}`);
  const holdings = await req('GET', '/api/crypto/holdings', { jar: 'demo' });
  assert.equal(holdings.data.portfolio.holdings.length, 0);

  const hist = await req('GET', '/api/transactions?type=crypto', { jar: 'demo' });
  assert.ok(hist.data.transactions.length >= 3);
});

test('crypto validation: unknown coin, min buy, insufficient, no holding, wrong PIN', async () => {
  const badCoin = await req('POST', '/api/crypto/buy', {
    jar: 'demo', body: { coin: 'DOGE', amountIdr: 100000, pin: PIN },
  });
  assert.equal(badCoin.status, 400);
  const tooSmall = await req('POST', '/api/crypto/buy', {
    jar: 'demo', body: { coin: 'ETH', amountIdr: 5000, pin: PIN },
  });
  assert.equal(tooSmall.status, 400);
  const tooBig = await req('POST', '/api/crypto/buy', {
    jar: 'demo', body: { coin: 'ETH', amountIdr: 999999999, pin: PIN },
  });
  assert.equal(tooBig.status, 400);
  assert.equal(tooBig.data.code, 'INSUFFICIENT_BALANCE');
  const noHolding = await req('POST', '/api/crypto/sell', {
    jar: 'demo', body: { coin: 'SOL', percent: 50, pin: PIN },
  });
  assert.equal(noHolding.status, 400);
  assert.equal(noHolding.data.code, 'INSUFFICIENT_HOLDING');
  const wrongPin = await req('POST', '/api/crypto/buy', {
    jar: 'demo', body: { coin: 'ETH', amountIdr: 100000, pin: '000000' },
  });
  assert.equal(wrongPin.status, 401);
});

test('qris pay credits destination: other account, own QR, merchant, pending', async () => {
  await loginDemo();
  const acct = await req('GET', '/api/account', { jar: 'demo' });
  const myNumber = acct.data.account.accountNumber;
  // Budi Santoso 2012932626 logs in to observe his side.
  const budiLogin = await req('POST', '/api/auth/login', {
    jar: 'budi', body: { email: 'budi@chainlybank.id', password: 'chainlybank-demo' },
  });
  assert.equal(budiLogin.status, 200);
  const budiBal = async () =>
    (await req('GET', '/api/account', { jar: 'budi' })).data.account.balance;

  // (a) Pay Budi's receive QR: payer debited, Budi credited + QRIS masuk.
  const beforeMine = await balance();
  const beforeBudi = await budiBal();
  const budiPayload = buildQrisPayload({
    name: 'Budi Santoso', city: 'Bekasi', amount: 30000,
    merchantId: '2012932626', ref: 'CB2012932626', accountNumber: '2012932626',
  });
  assert.equal(parseQrisPayload(budiPayload).destinationAccount, '2012932626');
  const payBudi = await req('POST', '/api/qris/pay', {
    jar: 'demo', body: { payload: budiPayload, pin: PIN },
  });
  assert.equal(payBudi.status, 201);
  assert.equal(payBudi.data.credited, true);
  assert.equal(payBudi.data.fee, 0);
  assert.equal(payBudi.data.balance, beforeMine - 30000);
  assert.equal(await budiBal(), beforeBudi + 30000);
  const budiTxs = await req('GET', '/api/transactions?type=qris', { jar: 'budi' });
  const masuk = budiTxs.data.transactions.find((x) => x.direction === 'credit');
  assert.ok(masuk, 'Budi must have a QRIS credit entry');
  assert.equal(masuk.amount, 30000);
  assert.match(masuk.description, /QRIS masuk/);

  // Legacy receive QR (no tag 62/05, only merchantId/ref) also credits.
  const legacyPayload = buildQrisPayload({
    name: 'Budi Santoso', city: 'Bekasi', amount: 5000,
    merchantId: '2012932626', ref: 'CB2012932626',
  });
  const payLegacy = await req('POST', '/api/qris/pay', {
    jar: 'demo', body: { payload: legacyPayload, pin: PIN },
  });
  assert.equal(payLegacy.data.credited, true);
  assert.equal(await budiBal(), beforeBudi + 35000);

  // (b) Own QR: debit + credit recorded, balance unchanged, fee Rp0.
  const beforeOwn = await balance();
  const ownPayload = buildQrisPayload({
    name: 'Nasabah Demo', city: 'Jakarta', amount: 20000,
    merchantId: myNumber, ref: `CB${myNumber}`, accountNumber: myNumber,
  });
  const payOwn = await req('POST', '/api/qris/pay', {
    jar: 'demo', body: { payload: ownPayload, pin: PIN },
  });
  assert.equal(payOwn.status, 201);
  assert.equal(payOwn.data.credited, true);
  assert.equal(payOwn.data.ownAccount, true);
  assert.equal(await balance(), beforeOwn);
  const myQris = await req('GET', '/api/transactions?type=qris', { jar: 'demo' });
  assert.ok(myQris.data.transactions.some(
    (x) => x.direction === 'credit' && x.amount === 20000));

  // (c) Demo merchant preset credits its settlement account.
  const merchantPayload = buildQrisPayload({
    name: 'Warung Kopi Chainly', city: 'Jakarta', amount: 25000,
    merchantId: '1019000015', ref: 'DEMO1', accountNumber: '1019000015',
  });
  const payMerchant = await req('POST', '/api/qris/pay', {
    jar: 'demo', body: { payload: merchantPayload, pin: PIN },
  });
  assert.equal(payMerchant.status, 201);
  assert.equal(payMerchant.data.credited, true);
  assert.equal(payMerchant.data.recipient.accountNumber, '1019000015');
  assert.equal(payMerchant.data.recipientBalance, 1500000 + 25000);

  // Destination account in payload but not opened: pending settlement.
  const pendingPayload = buildQrisPayload({
    name: 'Toko Belum Ada', city: 'Jakarta', amount: 7000,
    merchantId: '9999999999', ref: 'CB9999999999', accountNumber: '9999999999',
  });
  const payPending = await req('POST', '/api/qris/pay', {
    jar: 'demo', body: { payload: pendingPayload, pin: PIN },
  });
  assert.equal(payPending.status, 201);
  assert.equal(payPending.data.credited, false);
  assert.equal(payPending.data.settlementStatus, 'pending_account');

  // Insufficient funds: nothing debited or credited.
  const beforeIns = await balance();
  const beforeBudiIns = await budiBal();
  const bigPayload = buildQrisPayload({
    name: 'Budi Santoso', city: 'Bekasi', amount: beforeIns + 1,
    merchantId: '2012932626', ref: 'CB2012932626', accountNumber: '2012932626',
  });
  const payBig = await req('POST', '/api/qris/pay', {
    jar: 'demo', body: { payload: bigPayload, pin: PIN },
  });
  assert.equal(payBig.status, 400);
  assert.equal(payBig.data.code, 'INSUFFICIENT_BALANCE');
  assert.equal(await balance(), beforeIns);
  assert.equal(await budiBal(), beforeBudiIns);
});
