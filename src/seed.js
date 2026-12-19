'use strict';
/* ChainlyBank seed data — every person, branch and transaction below is fictional.
   Demo only: never enter a real NIK/KTP into this app. */
const crypto = require('node:crypto');
const { hashPassword, hashPin } = require('./auth');
const { generateAccountNumber, luhnCheckDigit } = require('./db');

const DEMO_PIN = '123456';
const OPENING_BALANCE = 5000000; // Rp5.000.000 demo balance on KYC approval

function reference() {
  return `CB-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-` +
    crypto.randomBytes(3).toString('hex').toUpperCase();
}

/** 16-digit card number: BIN 542512 + 9 random digits + Luhn check digit. */
function generateCardNumber() {
  const payload = '542512' + String(crypto.randomInt(0, 1000000000)).padStart(9, '0');
  return payload + luhnCheckDigit(payload);
}
function maskCardNumber(number) {
  return `${number.slice(0, 4)} **** **** ${number.slice(-4)}`;
}
/** Expiry MM/YY, 4 years from now. */
function cardExpiry(from = new Date()) {
  const d = new Date(from.getFullYear() + 4, from.getMonth(), 1);
  return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getFullYear()).slice(-2)}`;
}
function generateCvv() {
  return String(crypto.randomInt(100, 1000));
}

/** Issue a virtual debit card for an account (called on KYC approval + seed). */
function issueVirtualCard(db, { userId, accountId, cardholderName }) {
  const number = generateCardNumber();
  const info = db.prepare(`
    INSERT INTO cards (user_id, account_id, type, card_number, card_number_masked,
      card_last4, cardholder_name, expiry, cvv, status)
    VALUES (?, ?, 'virtual', ?, ?, ?, ?, ?, ?, 'active')`)
    .run(userId, accountId, number, maskCardNumber(number), number.slice(-4),
      cardholderName, cardExpiry(), generateCvv());
  return db.prepare('SELECT * FROM cards WHERE id = ?').get(info.lastInsertRowid);
}

function seed(db) {
  const existing = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (existing > 0) return { seeded: false };

  const insertUser = db.prepare(
    'INSERT INTO users (name, email, password_hash, role, provider) VALUES (?, ?, ?, ?, ?)');
  const demo = insertUser.run('Nasabah Demo', 'demo@chainlybank.id',
    hashPassword('chainlybank-demo'), 'customer', 'local');
  insertUser.run('Admin ChainlyBank', 'admin@chainlybank.id',
    hashPassword('chainlybank-admin'), 'admin', 'local');
  const demoId = demo.lastInsertRowid;

  // Demo user is already KYC-approved (fictional data; NIK stored masked+hashed only).
  const demoNik = '3171010101900001'; // fictional demo NIK, never a real one
  db.prepare(`
    INSERT INTO kyc (user_id, full_name, birth_date, phone, street, rt_rw, kelurahan,
      kecamatan, city, province, postal_code, nik_last4, nik_hash, ktp_photo_name,
      occupation, income_source, income_range, account_purpose, branch_code,
      face_verified, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'approved')`)
    .run(demoId, 'Nasabah Demo', '1990-01-01', '081234567890',
      'Jl. Merdeka No. 1', '001/002', 'Menteng', 'Menteng', 'Jakarta Pusat',
      'DKI Jakarta', '10310', demoNik.slice(-4),
      crypto.createHash('sha256').update(demoNik).digest('hex'),
      'ktp-demo.jpg', 'Karyawan Swasta', 'Gaji', 'Rp5-10 juta',
      'Tabungan & transaksi harian', '101');

  const accountNumber = generateAccountNumber('101', '234567');
  const account = db.prepare(`
    INSERT INTO accounts (user_id, account_number, branch_code, balance, pin_hash, card_number_masked)
    VALUES (?, ?, '101', 0, ?, '')`).run(demoId, accountNumber, hashPin(DEMO_PIN));
  const accountId = account.lastInsertRowid;

  const card = issueVirtualCard(db, {
    userId: demoId, accountId, cardholderName: 'Nasabah Demo',
  });
  db.prepare('UPDATE accounts SET card_number_masked = ? WHERE id = ?')
    .run(card.card_number_masked, accountId);

  // Seeded history with a consistent running balance, ending at Rp5.000.000.
  const history = [
    // type, direction, amount, fee, description, counterparty
    ['opening', 'credit', 7500000, 0, 'Setoran awal pembukaan rekening (demo)', 'ChainlyBank Jakarta Sudirman'],
    ['transfer', 'debit', 500000, 0, 'Transfer ke sesama ChainlyBank', 'Budi Santoso'],
    ['payment', 'debit', 100000, 0, 'Pembayaran pulsa 081234567890', 'Pulsa'],
    ['qris', 'debit', 75000, 0, 'Pembayaran QRIS', 'Kopi Nusantara'],
    ['topup', 'credit', 1000000, 0, 'Top up via virtual account', 'Virtual Account'],
    ['transfer', 'debit', 2818500, 6500, 'Transfer antarbank', 'Sari Wulandari'],
  ];
  let balance = 0;
  const insertTx = db.prepare(`
    INSERT INTO transactions (account_id, type, direction, amount, fee, balance_after,
      description, counterparty, reference) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const [type, direction, amount, fee, description, counterparty] of history) {
    balance += direction === 'credit' ? amount : -(amount + fee);
    insertTx.run(accountId, type, direction, amount, fee, balance,
      description, counterparty, reference());
  }
  db.prepare('UPDATE accounts SET balance = ? WHERE id = ?').run(balance, accountId);

  return { seeded: true, demoAccountNumber: accountNumber, demoBalance: balance };
}

if (require.main === module) {
  const { openDb } = require('./db');
  const db = openDb();
  console.log(seed(db));
  db.close();
}

module.exports = {
  seed, reference, OPENING_BALANCE, DEMO_PIN,
  generateCardNumber, maskCardNumber, cardExpiry, generateCvv, issueVirtualCard,
};
