'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

/**
 * Fictional ChainlyBank branches. The 3-digit code is the prefix of every
 * account number opened at that branch (see generateAccountNumber).
 */
const BRANCHES = [
  { code: '101', name: 'Jakarta Sudirman', city: 'Jakarta', address: 'Jl. Jenderal Sudirman Kav. 101, Jakarta Selatan (fiktif)' },
  { code: '102', name: 'Jakarta Thamrin', city: 'Jakarta', address: 'Jl. M.H. Thamrin No. 102, Jakarta Pusat (fiktif)' },
  { code: '201', name: 'Bekasi', city: 'Bekasi', address: 'Jl. Ahmad Yani No. 201, Bekasi Selatan (fiktif)' },
  { code: '301', name: 'Bandung Dago', city: 'Bandung', address: 'Jl. Ir. H. Juanda No. 301, Bandung (fiktif)' },
  { code: '401', name: 'Surabaya Tunjungan', city: 'Surabaya', address: 'Jl. Tunjungan No. 401, Surabaya (fiktif)' },
  { code: '501', name: 'Semarang Pemuda', city: 'Semarang', address: 'Jl. Pemuda No. 501, Semarang (fiktif)' },
  { code: '502', name: 'Yogyakarta Malioboro', city: 'Yogyakarta', address: 'Jl. Malioboro No. 502, Yogyakarta (fiktif)' },
  { code: '601', name: 'Medan Merdeka', city: 'Medan', address: 'Jl. Merdeka No. 601, Medan (fiktif)' },
  { code: '602', name: 'Palembang Sudirman', city: 'Palembang', address: 'Jl. Jenderal Sudirman No. 602, Palembang (fiktif)' },
  { code: '701', name: 'Makassar Pettarani', city: 'Makassar', address: 'Jl. A.P. Pettarani No. 701, Makassar (fiktif)' },
  { code: '801', name: 'Denpasar Renon', city: 'Denpasar', address: 'Jl. Raya Puputan Renon No. 801, Denpasar (fiktif)' },
  { code: '802', name: 'Balikpapan', city: 'Balikpapan', address: 'Jl. Jenderal Sudirman No. 802, Balikpapan (fiktif)' },
];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'customer' CHECK (role IN ('customer','admin')),
  provider TEXT NOT NULL DEFAULT 'local' CHECK (provider IN ('local','chainlyid')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS branches (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  city TEXT NOT NULL,
  address TEXT NOT NULL
);
-- KYC record. Privacy by design (demo): the raw NIK is NEVER stored — only
-- its last 4 digits (for display) and a SHA-256 hash (for duplicate checks).
-- The KTP photo itself is never stored either, only its file name/metadata.
CREATE TABLE IF NOT EXISTS kyc (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
  full_name TEXT NOT NULL,
  birth_date TEXT NOT NULL,
  phone TEXT NOT NULL,
  street TEXT NOT NULL,
  rt_rw TEXT NOT NULL,
  kelurahan TEXT NOT NULL,
  kecamatan TEXT NOT NULL,
  city TEXT NOT NULL,
  province TEXT NOT NULL,
  postal_code TEXT NOT NULL,
  nik_last4 TEXT NOT NULL,
  nik_hash TEXT NOT NULL,
  ktp_photo_name TEXT NOT NULL,
  occupation TEXT NOT NULL,
  income_source TEXT NOT NULL,
  income_range TEXT NOT NULL,
  account_purpose TEXT NOT NULL,
  branch_code TEXT NOT NULL REFERENCES branches(code),
  face_verified INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'approved' CHECK (status IN ('pending','approved','rejected')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
  account_number TEXT NOT NULL UNIQUE,
  branch_code TEXT NOT NULL REFERENCES branches(code),
  balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
  pin_hash TEXT NOT NULL,
  card_number_masked TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','blocked','closed')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- All money is integer rupiah. amount = principal, fee = admin fee,
-- balance_after = running balance immediately after this transaction.
CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  type TEXT NOT NULL CHECK (type IN ('opening','transfer','topup','payment','qris','ewallet','pulsa','data','crypto')),
  direction TEXT NOT NULL CHECK (direction IN ('debit','credit')),
  amount INTEGER NOT NULL CHECK (amount > 0),
  fee INTEGER NOT NULL DEFAULT 0 CHECK (fee >= 0),
  balance_after INTEGER NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  counterparty TEXT NOT NULL DEFAULT '',
  reference TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tx_account ON transactions(account_id, id DESC);
-- Debit cards. DEMO ONLY: the full number + CVV are stored so the PIN-gated
-- reveal endpoint can show them; a production bank must tokenize the PAN in
-- an HSM/vault and must never store the CVV (PCI DSS). API responses return
-- the masked number except POST /api/cards/virtual/reveal after PIN check.
CREATE TABLE IF NOT EXISTS cards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  type TEXT NOT NULL CHECK (type IN ('virtual','physical')),
  card_number TEXT NOT NULL UNIQUE,
  card_number_masked TEXT NOT NULL,
  card_last4 TEXT NOT NULL,
  cardholder_name TEXT NOT NULL,
  expiry TEXT NOT NULL,
  cvv TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','frozen','inactive')),
  daily_limit INTEGER NOT NULL DEFAULT 10000000,
  online_limit INTEGER NOT NULL DEFAULT 5000000,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_id, type)
);
CREATE TABLE IF NOT EXISTS physical_card_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  design TEXT NOT NULL CHECK (design IN ('biru-klasik','biru-gradasi','hitam-premium')),
  delivery_method TEXT NOT NULL CHECK (delivery_method IN ('kurir','cabang')),
  address TEXT NOT NULL DEFAULT '',
  branch_code TEXT REFERENCES branches(code),
  status TEXT NOT NULL DEFAULT 'diajukan'
    CHECK (status IN ('diajukan','dicetak','dikirim','diterima','aktif')),
  requested_at TEXT NOT NULL DEFAULT (datetime('now')),
  printed_at TEXT,
  shipped_at TEXT,
  received_at TEXT,
  activated_at TEXT
);

-- QRIS settlement ledger (demo): every QRIS payment records where the
-- money went. status: credited (ChainlyBank account), settled_external
-- (merchant outside ChainlyBank), pending_account (destination account
-- number in payload not opened yet in this demo).
CREATE TABLE IF NOT EXISTS qris_settlements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reference TEXT NOT NULL UNIQUE,
  payer_account_id INTEGER NOT NULL REFERENCES accounts(id),
  merchant_name TEXT NOT NULL,
  merchant_city TEXT NOT NULL DEFAULT '',
  destination_account TEXT,
  amount INTEGER NOT NULL CHECK (amount > 0),
  fee INTEGER NOT NULL DEFAULT 0 CHECK (fee >= 0),
  status TEXT NOT NULL CHECK (status IN ('credited','settled_external','pending_account')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Simulated crypto holdings per account (demo prices, no real assets).
CREATE TABLE IF NOT EXISTS crypto_holdings (
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  coin TEXT NOT NULL,
  qty REAL NOT NULL DEFAULT 0 CHECK (qty >= 0),
  avg_cost REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (account_id, coin)
);
`;

/** Luhn check digit for a numeric payload (the digit that makes it Luhn-valid). */
function luhnCheckDigit(payload) {
  let sum = 0;
  const digits = `${payload}0`;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return String((10 - (sum % 10)) % 10);
}
function luhnValid(number) {
  if (!/^\d+$/.test(String(number))) return false;
  const s = String(number);
  return luhnCheckDigit(s.slice(0, -1)) === s.slice(-1);
}

/**
 * Account number: NUMERIC ONLY, 10 digits =
 * branch code (3) + 6 random digits + Luhn check digit (1).
 * e.g. branch 101 -> 101XXXXXXC. Uniqueness is enforced by the DB UNIQUE
 * constraint; callers retry on collision (see createAccount in app.js).
 */
function generateAccountNumber(branchCode, randomDigits) {
  const middle = randomDigits ||
    String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const payload = `${branchCode}${middle}`;
  return payload + luhnCheckDigit(payload);
}

/** Virtual card: only the masked form is ever stored/returned. */
function generateCardMasked() {
  const last4 = String(crypto.randomInt(0, 10000)).padStart(4, '0');
  return `5425 **** **** ${last4}`;
}

function openDb(dbPath) {
  const resolved = dbPath || process.env.CHAINLYBANK_DB ||
    path.join(__dirname, '..', 'data', 'chainlybank.db');
  if (resolved !== ':memory:') fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const db = new DatabaseSync(resolved);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  // Migrate older databases: widen the transactions.type CHECK to include
  // ewallet/pulsa/data/crypto (CREATE TABLE IF NOT EXISTS cannot alter it).
  const txSql = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'transactions'").get();
  if (txSql && !txSql.sql.includes("'ewallet'")) {
    db.exec(`PRAGMA foreign_keys = OFF;
      BEGIN IMMEDIATE;
      ALTER TABLE transactions RENAME TO transactions_old;
      CREATE TABLE transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id INTEGER NOT NULL REFERENCES accounts(id),
        type TEXT NOT NULL CHECK (type IN ('opening','transfer','topup','payment','qris','ewallet','pulsa','data','crypto')),
        direction TEXT NOT NULL CHECK (direction IN ('debit','credit')),
        amount INTEGER NOT NULL CHECK (amount > 0),
        fee INTEGER NOT NULL DEFAULT 0 CHECK (fee >= 0),
        balance_after INTEGER NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        counterparty TEXT NOT NULL DEFAULT '',
        reference TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO transactions SELECT * FROM transactions_old;
      DROP TABLE transactions_old;
      CREATE INDEX IF NOT EXISTS idx_tx_account ON transactions(account_id, id DESC);
      COMMIT;
      PRAGMA foreign_keys = ON;`);
  }
  const insertBranch = db.prepare(
    'INSERT OR IGNORE INTO branches (code, name, city, address) VALUES (?, ?, ?, ?)');
  for (const b of BRANCHES) insertBranch.run(b.code, b.name, b.city, b.address);
  return db;
}

module.exports = { openDb, SCHEMA, BRANCHES, generateAccountNumber, generateCardMasked, luhnCheckDigit, luhnValid };
