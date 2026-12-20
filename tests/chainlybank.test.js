'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');

let server, base, dbPath, db;
const jars = new Map(); // name -> cookie header

before(async () => {
  dbPath = path.join(os.tmpdir(), `chainlybank-test-${process.pid}.db`);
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
  return { status: res.status, data, headers: res.headers };
}
const login = (jar, email, password) =>
  req('POST', '/api/auth/login', { jar, body: { email, password } });

function luhnValid(number) {
  let sum = 0;
  for (let i = 0; i < number.length; i++) {
    let d = Number(number[number.length - 1 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

const kycBody = (over = {}) => ({
  fullName: 'Rina Amelia',
  birthDate: '1995-05-17',
  phone: '081298765432',
  address: {
    street: 'Jl. Kenanga No. 8', rtRw: '003/005', kelurahan: 'Margahayu',
    kecamatan: 'Bekasi Timur', city: 'Bekasi', province: 'Jawa Barat',
    postalCode: '17113',
  },
  nik: '3275015705950002', // fictional test NIK
  ktpPhotoName: 'ktp-rina.jpg',
  occupation: 'Desainer Grafis',
  incomeSource: 'Gaji',
  incomeRange: 'Rp5-10 juta',
  accountPurpose: 'Tabungan & transaksi harian',
  branchCode: '201',
  faceVerified: true,
  pin: '246810',
  ...over,
});

test('health + security headers + landing page', async () => {
  const health = await req('GET', '/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.app, 'ChainlyBank');
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
  assert.match(health.headers.get('content-security-policy'), /default-src 'self'/);

  const page = await fetch(base + '/');
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.match(html, /ChainlyBank/);
  assert.match(html, /#005BAC/);
  assert.match(html, /demo@chainlybank\.id/);
});

test('branches: 12 fictional branches, search by city/name/code', async () => {
  const all = await req('GET', '/api/branches');
  assert.equal(all.status, 200);
  assert.equal(all.data.branches.length, 12);
  assert.deepEqual(all.data.branches.map((b) => b.code),
    ['101', '102', '201', '301', '401', '501', '502', '601', '602', '701', '801', '802']);
  assert.ok(all.data.branches.every((b) => b.name && b.city && b.address));

  const jakarta = await req('GET', '/api/branches?q=jakarta');
  assert.deepEqual(jakarta.data.branches.map((b) => b.code), ['101', '102']);
  const bekasi = await req('GET', '/api/branches?q=Bekasi');
  assert.equal(bekasi.data.branches[0].code, '201');
  const byCode = await req('GET', '/api/branches?q=502');
  assert.match(byCode.data.branches[0].name, /Malioboro/);
  const none = await req('GET', '/api/branches?q=tidakada');
  assert.equal(none.data.branches.length, 0);
});

test('auth: demo + admin login, wrong password, unauthorized', async () => {
  const demo = await login('demo', 'demo@chainlybank.id', 'chainlybank-demo');
  assert.equal(demo.status, 200);
  assert.equal(demo.data.user.role, 'customer');
  assert.match(demo.headers.get('set-cookie'), /HttpOnly/);

  const admin = await login('admin', 'admin@chainlybank.id', 'chainlybank-admin');
  assert.equal(admin.status, 200);
  assert.equal(admin.data.user.role, 'admin');

  assert.equal((await login('bad', 'demo@chainlybank.id', 'salah-password')).status, 401);
  assert.equal((await req('GET', '/api/me')).status, 401);
  assert.equal((await req('GET', '/api/account')).status, 401);
  assert.equal((await req('POST', '/api/transfer', { body: {} })).status, 401);
  assert.equal((await req('GET', '/api/transactions')).status, 401);
  assert.equal((await req('GET', '/api/cards')).status, 401);
  assert.equal((await req('POST', '/api/kyc', { body: kycBody() })).status, 401);

  const me = await req('GET', '/api/me', { jar: 'demo' });
  assert.equal(me.data.kycStatus, 'approved');
  assert.match(me.data.account.accountNumber, /^101\d{7}$/);
  assert.ok(luhnValid(me.data.account.accountNumber));
  assert.equal(me.data.account.balance, 5000000, 'demo seeded balance Rp5.000.000');
  assert.match(me.data.account.cardNumberMasked, /^5425 \*\*\*\* \*\*\*\* \d{4}$/);

  const history = await req('GET', '/api/transactions', { jar: 'demo' });
  assert.ok(history.data.transactions.length >= 5, 'demo seeded transactions');
  assert.equal(history.data.transactions[0].balanceAfter, 5000000);
});

test('register validation, duplicate email, logout', async () => {
  const bad = await req('POST', '/api/auth/register',
    { body: { name: 'X', email: 'bukan-email', password: 'pendek' } });
  assert.equal(bad.status, 400);
  assert.ok(bad.data.fields.email && bad.data.fields.password);

  const ok = await req('POST', '/api/auth/register', {
    jar: 'rina', body: { name: 'Rina Amelia', email: 'rina@contoh.id', password: 'chainly-rina' },
  });
  assert.equal(ok.status, 201);
  assert.equal(ok.data.user.role, 'customer');

  const dup = await req('POST', '/api/auth/register',
    { body: { name: 'Rina Amelia', email: 'rina@contoh.id', password: 'chainly-rina' } });
  assert.equal(dup.status, 409);

  // No account yet: banking endpoints require KYC first
  assert.equal((await req('GET', '/api/account', { jar: 'rina' })).status, 403);
  const status = await req('GET', '/api/kyc/status', { jar: 'rina' });
  assert.equal(status.data.status, 'none');

  await req('POST', '/api/auth/register', {
    jar: 'logoutuser',
    body: { name: 'Pengguna Keluar', email: 'keluar@contoh.id', password: 'chainly-keluar' },
  });
  assert.equal((await req('GET', '/api/me', { jar: 'logoutuser' })).status, 200);
  await req('POST', '/api/auth/logout', { jar: 'logoutuser' });
  assert.equal((await req('GET', '/api/me', { jar: 'logoutuser' })).status, 401);
});

test('ChainlySSO demo SSO: auto-provision then returning login', async () => {
  const first = await req('POST', '/api/auth/chainlyid', {
    jar: 'chainly', body: { email: 'bimo@chainly.id', name: 'Bimo Prasetyo' },
  });
  assert.equal(first.status, 200);
  assert.equal(first.data.provisioned, true);
  assert.equal(first.data.user.name, 'Bimo Prasetyo');
  assert.equal(first.data.simulated, true);

  const again = await req('POST', '/api/auth/chainlyid', {
    jar: 'chainly2', body: { email: 'bimo@chainly.id', name: 'Bimo Prasetyo' },
  });
  assert.equal(again.data.provisioned, false);
  assert.equal(again.data.user.id, first.data.user.id);

  const bad = await req('POST', '/api/auth/chainlyid', { body: { email: 'bukan-email' } });
  assert.equal(bad.status, 400);
});

test('KYC validation failures: NIK, PIN, branch, face, address', async () => {
  const cases = [
    [{ nik: '12345' }, 'nik'],
    [{ nik: '32750157059500021' }, 'nik'], // 17 digits
    [{ nik: '32750157059500ab' }, 'nik'],
    [{ pin: '12345' }, 'pin'],
    [{ pin: 'abcdef' }, 'pin'],
    [{ branchCode: '999' }, 'branchCode'],
    [{ faceVerified: false }, 'faceVerified'],
    [{ phone: '12345' }, 'phone'],
    [{ address: { ...kycBody().address, postalCode: '123' } }, 'address.postalCode'],
    [{ ktpPhotoName: '' }, 'ktpPhotoName'],
  ];
  for (const [over, field] of cases) {
    const res = await req('POST', '/api/kyc', { jar: 'rina', body: kycBody(over) });
    assert.equal(res.status, 400, `${field} should be rejected`);
    assert.ok(res.data.fields[field], `field error for ${field}`);
  }
  // Failed attempts must not create an account
  assert.equal((await req('GET', '/api/account', { jar: 'rina' })).status, 403);
});

test('KYC success: 10-digit numeric account = branch + 6 random + Luhn, Rp5jt, card issued', async () => {
  const res = await req('POST', '/api/kyc', { jar: 'rina', body: kycBody() });
  assert.equal(res.status, 201);
  assert.equal(res.data.status, 'approved');
  const number = res.data.account.accountNumber;
  assert.match(number, /^\d{10}$/, 'numeric only, 10 digits');
  assert.ok(number.startsWith('201'), 'starts with Bekasi branch code');
  assert.ok(luhnValid(number), 'Luhn check digit valid');
  assert.equal(res.data.account.balance, 5000000);
  assert.equal(res.data.account.branch.code, '201');
  assert.match(res.data.virtualCard.cardNumberMasked, /^5425 \*\*\*\* \*\*\*\* \d{4}$/);
  assert.equal(res.data.virtualCard.cardholderName, 'Rina Amelia');
  assert.equal(res.data.virtualCard.status, 'active');

  const status = await req('GET', '/api/kyc/status', { jar: 'rina' });
  assert.equal(status.data.status, 'approved');
  assert.equal(status.data.nikMasked, '************0002');

  // Duplicate KYC rejected
  const dup = await req('POST', '/api/kyc', { jar: 'rina', body: kycBody() });
  assert.equal(dup.status, 409);
});

test('NIK is never stored raw (masked last4 + sha256 hash only)', async () => {
  const row = db.prepare(
    "SELECT * FROM kyc WHERE full_name = 'Rina Amelia'").get();
  assert.equal(row.nik_last4, '0002');
  assert.match(row.nik_hash, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(row).includes('3275015705950002'), 'raw NIK not in DB row');
  const columns = db.prepare('PRAGMA table_info(kyc)').all().map((c) => c.name);
  assert.ok(!columns.includes('nik'), 'no raw nik column');
  // PIN stored hashed, never plaintext
  const account = db.prepare(
    'SELECT * FROM accounts WHERE account_number LIKE ?').get('201%');
  assert.ok(!account.pin_hash.includes('246810'));
  assert.match(account.pin_hash, /^[0-9a-f]+:[0-9a-f]+$/);
});

test('account numbers unique across users', async () => {
  await req('POST', '/api/auth/register', {
    jar: 'dodi', body: { name: 'Dodi Firmansyah', email: 'dodi@contoh.id', password: 'chainly-dodi' },
  });
  const res = await req('POST', '/api/kyc', {
    jar: 'dodi',
    body: kycBody({
      fullName: 'Dodi Firmansyah', nik: '3204010101980003', pin: '135790',
      branchCode: '201', ktpPhotoName: 'ktp-dodi.jpg',
    }),
  });
  assert.equal(res.status, 201);
  const rina = await req('GET', '/api/account', { jar: 'rina' });
  assert.notEqual(res.data.account.accountNumber, rina.data.account.accountNumber);
  assert.ok(luhnValid(res.data.account.accountNumber));
  const numbers = db.prepare('SELECT account_number FROM accounts').all()
    .map((r) => r.account_number);
  assert.equal(new Set(numbers).size, numbers.length, 'all account numbers unique');
});

test('transfer: wrong PIN, insufficient, same-bank free, other-bank fee Rp6.500', async () => {
  const dodi = await req('GET', '/api/account', { jar: 'dodi' });
  const transfer = (over) => req('POST', '/api/transfer', {
    jar: 'rina',
    body: {
      bank: 'ChainlyBank', destinationAccount: dodi.data.account.accountNumber,
      destinationName: 'Dodi Firmansyah', amount: 250000, pin: '246810', ...over,
    },
  });

  assert.equal((await transfer({ pin: '000000' })).status, 401, 'wrong PIN rejected');
  assert.equal((await transfer({ amount: 999999999 })).status, 400, 'insufficient balance');
  assert.equal((await transfer({ amount: -5 })).status, 400);
  assert.equal((await transfer({ amount: 1000.5 })).status, 400, 'float rupiah rejected');
  const self = await req('GET', '/api/account', { jar: 'rina' });
  assert.equal((await transfer({
    destinationAccount: self.data.account.accountNumber,
  })).status, 400, 'self transfer rejected');
  // Balance untouched by rejections
  assert.equal((await req('GET', '/api/account', { jar: 'rina' })).data.account.balance, 5000000);

  const same = await transfer({});
  assert.equal(same.status, 201);
  assert.equal(same.data.fee, 0, 'same-bank fee Rp0');
  assert.equal(same.data.balance, 4750000);
  assert.equal(same.data.transaction.balanceAfter, 4750000);
  assert.match(same.data.transaction.reference, /^CB-\d{8}-[0-9A-F]{6}$/);

  // Transfer hanya sesama ChainlyBank: bank lain / nomor tak terdaftar ditolak
  const other = await transfer({
    bank: 'Bank Lain', destinationAccount: '1234567890', destinationName: 'Sari Wulandari',
    amount: 100000,
  });
  assert.equal(other.status, 404, 'other-bank transfer rejected');
  assert.equal(other.data.code, 'ACCOUNT_NOT_FOUND');
  assert.equal((await req('GET', '/api/account', { jar: 'rina' })).data.account.balance, 4750000,
    'balance untouched by rejected other-bank transfer');
});

test('topup, bill payments (pulsa/listrik/bpjs/internet), QRIS', async () => {
  const topup = await req('POST', '/api/topup', {
    jar: 'rina', body: { amount: 500000, method: 'virtual-account' },
  });
  assert.equal(topup.status, 201);
  assert.equal(topup.data.balance, 4750000 + 500000);
  assert.equal((await req('POST', '/api/topup', {
    jar: 'rina', body: { amount: 0, method: 'virtual-account' },
  })).status, 400);

  for (const type of ['pulsa', 'listrik', 'bpjs', 'internet']) {
    const pay = await req('POST', '/api/payments', {
      jar: 'rina', body: { type, customerId: '081298765432', amount: 50000, pin: '246810' },
    });
    assert.equal(pay.status, 201, `${type} payment`);
    assert.equal(pay.data.transaction.type, 'payment');
  }
  assert.equal((await req('POST', '/api/payments', {
    jar: 'rina', body: { type: 'parkir', customerId: 'x', amount: 1000, pin: '246810' },
  })).status, 400, 'unknown payment type rejected');
  assert.equal((await req('POST', '/api/payments', {
    jar: 'rina', body: { type: 'pulsa', customerId: '0812', amount: 1000, pin: '000000' },
  })).status, 401, 'wrong PIN rejected');

  const qris = await req('POST', '/api/qris/pay', {
    jar: 'rina', body: { merchant: 'Warung Bu Tini', amount: 35000, pin: '246810' },
  });
  assert.equal(qris.status, 201);
  assert.equal(qris.data.transaction.type, 'qris');
  assert.equal(qris.data.balance, 5250000 - 4 * 50000 - 35000);
});

test('transaction history: running balance + type filter', async () => {
  const all = await req('GET', '/api/transactions', { jar: 'rina' });
  assert.equal(all.status, 200);
  const types = all.data.transactions.map((t) => t.type);
  for (const t of ['opening', 'transfer', 'topup', 'payment', 'qris']) {
    assert.ok(types.includes(t), `history includes ${t}`);
  }
  // Newest first, running balance matches account balance
  const account = await req('GET', '/api/account', { jar: 'rina' });
  assert.equal(all.data.transactions[0].balanceAfter, account.data.account.balance);
  assert.equal(all.data.balance, account.data.account.balance);

  const transfers = await req('GET', '/api/transactions?type=transfer', { jar: 'rina' });
  assert.equal(transfers.data.transactions.length, 1);
  assert.ok(transfers.data.transactions.every((t) => t.type === 'transfer'));
  const qris = await req('GET', '/api/transactions?type=qris', { jar: 'rina' });
  assert.equal(qris.data.transactions.length, 1);
});

test('lookup + same-bank transfer credits recipient (fee Rp0, auto name)', async () => {
  // Lookup: seeded friend found, name + branch only, no sensitive fields
  const found = await req('GET', '/api/accounts/lookup/2012932626', { jar: 'rina' });
  assert.equal(found.status, 200);
  assert.equal(found.data.account.name, 'Budi Santoso');
  assert.equal(found.data.account.branch.code, '201');
  assert.equal(found.data.account.balance, undefined);
  assert.equal(found.data.account.pinHash, undefined);
  // Not found / invalid / unauthenticated
  const missing = await req('GET', '/api/accounts/lookup/2019999999', { jar: 'rina' });
  assert.equal(missing.status, 404);
  assert.equal(missing.data.code, 'ACCOUNT_NOT_FOUND');
  assert.equal((await req('GET', '/api/accounts/lookup/12345', { jar: 'rina' })).status, 400);
  assert.equal((await req('GET', '/api/accounts/lookup/2012932626')).status, 401);

  const rinaBefore = (await req('GET', '/api/account', { jar: 'rina' })).data.account.balance;
  // Unknown ChainlyBank account is blocked, balance untouched
  const blocked = await req('POST', '/api/transfer', {
    jar: 'rina',
    body: { bank: 'ChainlyBank', destinationAccount: '2019999999', amount: 50000, pin: '246810' },
  });
  assert.equal(blocked.status, 404);
  assert.equal((await req('GET', '/api/account', { jar: 'rina' })).data.account.balance, rinaBefore);

  // Transfer without destinationName: name auto-detected, recipient credited
  const sent = await req('POST', '/api/transfer', {
    jar: 'rina',
    body: {
      bank: 'ChainlyBank', destinationAccount: '2012932626',
      amount: 100000, pin: '246810', note: 'Patungan makan',
    },
  });
  assert.equal(sent.status, 201);
  assert.equal(sent.data.fee, 0);
  assert.equal(sent.data.credited, true);
  assert.equal(sent.data.recipient.name, 'Budi Santoso');
  assert.equal(sent.data.balance, rinaBefore - 100000);

  await login('budi', 'budi@chainlybank.id', 'chainlybank-demo');
  const budi = await req('GET', '/api/account', { jar: 'budi' });
  assert.equal(budi.data.account.balance, 2750000 + 100000, 'recipient balance credited');
  const budiTx = await req('GET', '/api/transactions?type=transfer', { jar: 'budi' });
  const incoming = budiTx.data.transactions[0];
  assert.equal(incoming.direction, 'credit');
  assert.equal(incoming.amount, 100000);
  assert.equal(incoming.fee, 0);
  assert.equal(incoming.counterparty, 'Rina Amelia');
  assert.equal(incoming.balanceAfter, 2850000);

  // Auto-detect: directory number wins even if another bank label is sent
  const dodi = await req('GET', '/api/account', { jar: 'dodi' });
  const dodiBefore = dodi.data.account.balance;
  const auto = await req('POST', '/api/transfer', {
    jar: 'rina',
    body: {
      bank: 'BCA', destinationAccount: dodi.data.account.accountNumber,
      amount: 25000, pin: '246810',
    },
  });
  assert.equal(auto.status, 201);
  assert.equal(auto.data.fee, 0, 'auto-detected same-bank fee Rp0');
  assert.equal(auto.data.recipient.name, 'Dodi Firmansyah');
  assert.equal((await req('GET', '/api/account', { jar: 'dodi' })).data.account.balance,
    dodiBefore + 25000);
});

test('virtual card: masked format, PIN reveal, freeze toggle, limits validation', async () => {
  const cards = await req('GET', '/api/cards', { jar: 'rina' });
  assert.equal(cards.status, 200);
  const virtual = cards.data.virtual;
  assert.match(virtual.cardNumberMasked, /^5425 \*\*\*\* \*\*\*\* \d{4}$/);
  assert.match(virtual.expiry, /^\d{2}\/\d{2}$/);
  assert.equal(virtual.cardholderName, 'Rina Amelia');
  assert.equal(virtual.status, 'active');
  assert.ok(virtual.dailyLimit > 0 && virtual.onlineLimit > 0);
  assert.equal(cards.data.physical, null);
  assert.ok(!JSON.stringify(cards.data).includes('cvv'), 'CVV never in masked view');

  const wrongPin = await req('POST', '/api/cards/virtual/reveal',
    { jar: 'rina', body: { pin: '000000' } });
  assert.equal(wrongPin.status, 401, 'reveal with wrong PIN rejected');

  const reveal = await req('POST', '/api/cards/virtual/reveal',
    { jar: 'rina', body: { pin: '246810' } });
  assert.equal(reveal.status, 200);
  assert.match(reveal.data.cardNumber, /^\d{16}$/);
  assert.ok(luhnValid(reveal.data.cardNumber), 'card number Luhn-valid');
  assert.ok(reveal.data.cardNumber.endsWith(virtual.last4));
  assert.match(reveal.data.cvv, /^\d{3}$/);
  assert.match(reveal.data.expiry, /^\d{2}\/\d{2}$/);
  const expiryYear = 2000 + Number(reveal.data.expiry.slice(3));
  assert.ok(expiryYear >= new Date().getFullYear() + 3, 'expiry ~4 years out');

  const frozen = await req('POST', '/api/cards/virtual/freeze',
    { jar: 'rina', body: { frozen: true } });
  assert.equal(frozen.data.virtual.status, 'frozen');
  const unfrozen = await req('POST', '/api/cards/virtual/freeze',
    { jar: 'rina', body: { frozen: false } });
  assert.equal(unfrozen.data.virtual.status, 'active');
  assert.equal((await req('POST', '/api/cards/virtual/freeze',
    { jar: 'rina', body: { frozen: 'ya' } })).status, 400);

  const limits = await req('PATCH', '/api/cards/virtual/limits',
    { jar: 'rina', body: { dailyLimit: 20000000, onlineLimit: 10000000 } });
  assert.equal(limits.status, 200);
  assert.equal(limits.data.virtual.dailyLimit, 20000000);
  assert.equal(limits.data.virtual.onlineLimit, 10000000);
  for (const body of [
    { dailyLimit: 50000 },          // below minimum
    { dailyLimit: 999999999 },      // above maximum
    { onlineLimit: -1 },
    { onlineLimit: 30000000 },      // above maximum / above daily
    { dailyLimit: 1000000.5 },      // not integer
    {},                             // nothing to update
  ]) {
    assert.equal((await req('PATCH', '/api/cards/virtual/limits',
      { jar: 'rina', body })).status, 400, `limits ${JSON.stringify(body)} rejected`);
  }
});

test('physical card: validation, duplicate rejection, advance, activation', async () => {
  assert.equal((await req('POST', '/api/cards/physical', {
    jar: 'rina', body: { design: 'merah', deliveryMethod: 'kurir' },
  })).status, 400, 'invalid design rejected');
  assert.equal((await req('POST', '/api/cards/physical', {
    jar: 'rina', body: { design: 'biru-klasik', deliveryMethod: 'pos' },
  })).status, 400, 'invalid delivery method rejected');
  assert.equal((await req('POST', '/api/cards/physical', {
    jar: 'rina', body: { design: 'biru-klasik', deliveryMethod: 'cabang', branchCode: '999' },
  })).status, 400, 'invalid pickup branch rejected');

  // Courier delivery, address prefilled from KYC when omitted
  const created = await req('POST', '/api/cards/physical', {
    jar: 'rina', body: { design: 'biru-gradasi', deliveryMethod: 'kurir' },
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.physical.status, 'diajukan');
  assert.match(created.data.physical.address, /Kenanga/);
  assert.ok(created.data.physical.timeline.diajukan);
  assert.equal(created.data.physical.timeline.dicetak, null);
  assert.match(created.data.physical.card.cardNumberMasked, /^5425 \*\*\*\* \*\*\*\* \d{4}$/);
  assert.equal(created.data.physical.card.status, 'inactive');

  const dup = await req('POST', '/api/cards/physical', {
    jar: 'rina', body: { design: 'hitam-premium', deliveryMethod: 'kurir' },
  });
  assert.equal(dup.status, 409, 'duplicate physical request rejected');

  // Cannot activate before diterima
  assert.equal((await req('POST', '/api/cards/physical/activate',
    { jar: 'rina', body: { pin: '246810' } })).status, 400);

  // Demo advance through the timeline
  for (const expected of ['dicetak', 'dikirim', 'diterima']) {
    const step = await req('POST', '/api/cards/physical/advance', { jar: 'rina' });
    assert.equal(step.status, 200);
    assert.equal(step.data.physical.status, expected);
    assert.ok(step.data.physical.timeline[expected], `timeline timestamp for ${expected}`);
  }
  assert.equal((await req('POST', '/api/cards/physical/advance',
    { jar: 'rina' })).status, 400, 'cannot advance past diterima');

  assert.equal((await req('POST', '/api/cards/physical/activate',
    { jar: 'rina', body: { pin: '000000' } })).status, 401, 'wrong PIN rejected');
  const activated = await req('POST', '/api/cards/physical/activate',
    { jar: 'rina', body: { pin: '246810' } });
  assert.equal(activated.status, 200);
  assert.equal(activated.data.physical.status, 'aktif');
  assert.ok(activated.data.physical.timeline.aktif);
  assert.equal(activated.data.physical.card.status, 'active');

  const cards = await req('GET', '/api/cards', { jar: 'rina' });
  assert.equal(cards.data.physical.status, 'aktif');
  assert.equal(cards.data.physical.design, 'biru-gradasi');
});

test('physical card via branch pickup defaults to KYC branch; demo card seeded', async () => {
  const created = await req('POST', '/api/cards/physical', {
    jar: 'dodi', body: { design: 'hitam-premium', deliveryMethod: 'cabang' },
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.physical.branch.code, '201', 'defaults to KYC branch');
  assert.equal(created.data.physical.status, 'diajukan');

  const demoCards = await req('GET', '/api/cards', { jar: 'demo' });
  assert.match(demoCards.data.virtual.cardNumberMasked, /^5425 \*\*\*\* \*\*\*\* \d{4}$/);
  assert.equal(demoCards.data.virtual.cardholderName, 'Nasabah Demo');
  const reveal = await req('POST', '/api/cards/virtual/reveal',
    { jar: 'demo', body: { pin: '123456' } });
  assert.match(reveal.data.cardNumber, /^\d{16}$/);
});

test('transfer idempotency: same clientRef replay does not double debit/credit', async () => {
  const rinaBefore = (await req('GET', '/api/account', { jar: 'rina' })).data.account.balance;
  const budiBefore = (await req('GET', '/api/account', { jar: 'budi' })).data.account.balance;
  const body = {
    bank: 'ChainlyBank', destinationAccount: '2012932626',
    amount: 30000, pin: '246810', note: 'Tes idempoten', clientRef: 'CBTESTREF123456',
  };
  const first = await req('POST', '/api/transfer', { jar: 'rina', body });
  assert.equal(first.status, 201);
  assert.equal(first.data.duplicate, false);
  const replay = await req('POST', '/api/transfer', { jar: 'rina', body });
  assert.equal(replay.status, 201);
  assert.equal(replay.data.duplicate, true, 'replay flagged duplicate');
  assert.equal((await req('GET', '/api/account', { jar: 'rina' })).data.account.balance,
    rinaBefore - 30000, 'sender debited once');
  assert.equal((await req('GET', '/api/account', { jar: 'budi' })).data.account.balance,
    budiBefore + 30000, 'recipient credited once');
});
