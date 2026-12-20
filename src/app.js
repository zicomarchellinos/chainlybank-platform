'use strict';
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const { openDb, generateAccountNumber } = require('./db');
const {
  hashPassword, verifyPassword, hashPin, verifyPin,
  setSessionCookie, clearSessionCookie, readSession,
} = require('./auth');
const {
  normalizePhone, validPhone, simulatedNameFor, EWALLETS, EWALLET_MIN,
  detectOperator, PULSA_PRODUCTS, DATA_PRODUCTS, ALL_PRODUCTS, parseQrisPayload,
  COINS, CRYPTO_FEE_RATE, CRYPTO_MIN_BUY, cryptoPrice, cryptoPrices,
} = require('./services');
const {
  seed, reference, OPENING_BALANCE,
  generateCardNumber, maskCardNumber, cardExpiry, generateCvv, issueVirtualCard,
} = require('./seed');
const {
  BILLERS, billerById, billLookupAmount, splitEqual,
} = require('./finance');

const PAYMENT_TYPES = ['pulsa', 'listrik', 'bpjs', 'internet'];
const CARD_DESIGNS = ['biru-klasik', 'biru-gradasi', 'hitam-premium'];
const PHYSICAL_FLOW = ['diajukan', 'dicetak', 'dikirim', 'diterima', 'aktif'];

function createApp(dbPath) {
  const db = openDb(dbPath);
  seed(db);
  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
      "base-uri 'self'; frame-ancestors 'none'");
    next();
  });
  app.use(express.json({ limit: '100kb' }));

  // ---------- helpers ----------
  const publicUser = (u) => ({
    id: u.id, name: u.name, email: u.email, role: u.role, provider: u.provider,
  });
  const getUser = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  const getAccount = (userId) =>
    db.prepare('SELECT * FROM accounts WHERE user_id = ?').get(userId);
  const getBranch = (code) =>
    db.prepare('SELECT * FROM branches WHERE code = ?').get(String(code));
  const getKyc = (userId) => db.prepare('SELECT * FROM kyc WHERE user_id = ?').get(userId);

  function requireAuth(req, res, next) {
    const session = readSession(req);
    const user = session && getUser(session.uid);
    if (!user) return res.status(401).json({ error: 'Silakan masuk terlebih dahulu.' });
    req.user = user;
    next();
  }
  function requireAccount(req, res, next) {
    const account = getAccount(req.user.id);
    if (!account) {
      return res.status(403).json({
        error: 'Selesaikan verifikasi KYC untuk membuka rekening terlebih dahulu.',
        code: 'KYC_REQUIRED',
      });
    }
    req.account = account;
    next();
  }
  const isEmail = (v) => typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim());
  const cleanEmail = (v) => String(v || '').trim().toLowerCase();
  /** Integer rupiah > 0, or null. Rejects floats/strings with decimals. */
  function validAmount(v) {
    const n = typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : v;
    return Number.isInteger(n) && n > 0 && n <= 1000000000000 ? n : null;
  }
  function checkPin(req, res) {
    const pin = req.body && req.body.pin;
    if (typeof pin !== 'string' || !/^\d{6}$/.test(pin) || !verifyPin(pin, req.account.pin_hash)) {
      res.status(401).json({ error: 'PIN salah.' });
      return false;
    }
    return true;
  }
  function accountView(account) {
    const branch = getBranch(account.branch_code);
    const virtual = db.prepare(
      "SELECT * FROM cards WHERE user_id = ? AND type = 'virtual'").get(account.user_id);
    return {
      accountNumber: account.account_number,
      balance: account.balance,
      currency: 'IDR',
      branch: branch && { code: branch.code, name: branch.name, city: branch.city },
      cardNumberMasked: virtual ? virtual.card_number_masked : account.card_number_masked,
      status: account.status,
      createdAt: account.created_at,
    };
  }
  function txView(tx) {
    return {
      id: tx.id, type: tx.type, direction: tx.direction,
      amount: tx.amount, fee: tx.fee, total: tx.amount + tx.fee,
      balanceAfter: tx.balance_after, description: tx.description,
      counterparty: tx.counterparty, reference: tx.reference, createdAt: tx.created_at,
    };
  }
  /**
   * Atomically apply a debit/credit: re-read balance, check funds, update
   * account and record the transaction with its running balance.
   * Returns { tx, balance } or null when funds are insufficient.
   */
  function applyTransaction(accountId, { type, direction, amount, fee = 0, description, counterparty }) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
      const total = amount + fee;
      if (direction === 'debit' && account.balance < total) {
        db.exec('ROLLBACK');
        return null;
      }
      const balance = direction === 'credit'
        ? account.balance + amount : account.balance - total;
      db.prepare('UPDATE accounts SET balance = ? WHERE id = ?').run(balance, accountId);
      const info = db.prepare(`
        INSERT INTO transactions (account_id, type, direction, amount, fee, balance_after,
          description, counterparty, reference) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(accountId, type, direction, amount, fee, balance,
          description || '', counterparty || '', reference());
      const tx = db.prepare('SELECT * FROM transactions WHERE id = ?').get(info.lastInsertRowid);
      db.exec('COMMIT');
      return { tx, balance };
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  /** Public directory lookup for ChainlyBank accounts: name + branch only. */
  function lookupAccount(number) {
    const row = db.prepare(`
      SELECT a.account_number, a.branch_code, a.status, u.name,
             k.full_name, b.name AS branch_name, b.city AS branch_city
      FROM accounts a
      JOIN users u ON u.id = a.user_id
      LEFT JOIN kyc k ON k.user_id = a.user_id
      JOIN branches b ON b.code = a.branch_code
      WHERE a.account_number = ?`).get(String(number));
    if (!row) return null;
    return {
      accountNumber: row.account_number,
      name: row.full_name || row.name,
      bank: 'ChainlyBank',
      branch: { code: row.branch_code, name: row.branch_name, city: row.branch_city },
      status: row.status,
    };
  }
  /**
   * Atomic ChainlyBank-to-ChainlyBank transfer: debit sender (fee Rp0) and
   * credit recipient in ONE database transaction, recording both sides.
   * Returns { tx, balance, recipientTx, recipientBalance } or null if the
   * sender balance is insufficient (nothing is written then).
   */
  function transferInternal(senderAccount, recipientNumber, amount, note, clientRef) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const sender = db.prepare('SELECT * FROM accounts WHERE id = ?').get(senderAccount.id);
      const recipient = db.prepare('SELECT * FROM accounts WHERE account_number = ?')
        .get(recipientNumber);
      if (!recipient) { db.exec('ROLLBACK'); return { notFound: true }; }
      if (clientRef) {
        const dup = db.prepare(
          'SELECT * FROM transactions WHERE account_id = ? AND reference = ?')
          .get(sender.id, clientRef);
        if (dup) {
          const dupIn = db.prepare(
            'SELECT * FROM transactions WHERE account_id = ? AND reference = ?')
            .get(recipient.id, `${clientRef}-IN`);
          db.exec('COMMIT');
          return { tx: dup, balance: sender.balance, recipientTx: dupIn || null,
            recipientBalance: recipient.balance,
            recipient: lookupAccount(recipientNumber), duplicate: true };
        }
      }
      if (sender.balance < amount) { db.exec('ROLLBACK'); return null; }
      const senderUser = getUser(sender.user_id);
      const recipientInfo = lookupAccount(recipientNumber);
      const senderBalance = sender.balance - amount;
      const recipientBalance = recipient.balance + amount;
      const ref = clientRef || reference();
      db.prepare('UPDATE accounts SET balance = ? WHERE id = ?').run(senderBalance, sender.id);
      db.prepare('UPDATE accounts SET balance = ? WHERE id = ?').run(recipientBalance, recipient.id);
      const insertTx = db.prepare(`
        INSERT INTO transactions (account_id, type, direction, amount, fee, balance_after,
          description, counterparty, reference) VALUES (?, 'transfer', ?, ?, 0, ?, ?, ?, ?)`);
      const outInfo = insertTx.run(sender.id, 'debit', amount, senderBalance,
        `Transfer sesama ChainlyBank ke ${recipientNumber}${note ? ' — ' + note : ''}`,
        recipientInfo.name, ref);
      const inInfo = insertTx.run(recipient.id, 'credit', amount, recipientBalance,
        `Transfer masuk sesama ChainlyBank dari ${sender.account_number}${note ? ' — ' + note : ''}`,
        senderUser.name, `${ref}-IN`);
      const tx = db.prepare('SELECT * FROM transactions WHERE id = ?').get(outInfo.lastInsertRowid);
      const recipientTx = db.prepare('SELECT * FROM transactions WHERE id = ?')
        .get(inInfo.lastInsertRowid);
      db.exec('COMMIT');
      return { tx, balance: senderBalance, recipientTx, recipientBalance, recipient: recipientInfo };
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Atomic QRIS payment that actually credits the destination.
   * Destination is a ChainlyBank account (from the payload tag 62/05,
   * legacy 62/01 or 26/02): debit payer (fee Rp0), credit destination,
   * record both sides as type 'qris' plus a settlement row, all in ONE
   * database transaction. Paying your OWN receive QR is allowed: debit
   * and credit entries both recorded, balance unchanged, no money
   * created or destroyed. Returns null on insufficient funds.
   */
  function qrisPayInternal(payerAccount, destinationNumber, amount, merchant, city) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const payer = db.prepare('SELECT * FROM accounts WHERE id = ?').get(payerAccount.id);
      const dest = db.prepare('SELECT * FROM accounts WHERE account_number = ?')
        .get(destinationNumber);
      if (!dest) { db.exec('ROLLBACK'); return { notFound: true }; }
      if (payer.balance < amount) { db.exec('ROLLBACK'); return null; }
      const payerUser = getUser(payer.user_id);
      const destInfo = lookupAccount(destinationNumber);
      const own = dest.id === payer.id;
      const ref = reference();
      const payerAfter = payer.balance - amount;
      const destAfter = own ? payer.balance : dest.balance + amount;
      const insertTx = db.prepare(`
        INSERT INTO transactions (account_id, type, direction, amount, fee, balance_after,
          description, counterparty, reference) VALUES (?, 'qris', ?, ?, 0, ?, ?, ?, ?)`);
      const outInfo = insertTx.run(payer.id, 'debit', amount, payerAfter,
        `Pembayaran QRIS ke ${destInfo.name}${city ? ` (${city})` : ''} — dana masuk ke rekening ${destinationNumber}`,
        destInfo.name, ref);
      const inInfo = insertTx.run(dest.id, 'credit', amount, destAfter,
        `QRIS masuk dari ${payerUser.name} (${payer.account_number})`,
        payerUser.name, `${ref}-IN`);
      db.prepare('UPDATE accounts SET balance = ? WHERE id = ?')
        .run(own ? payer.balance : payerAfter, payer.id);
      if (!own) {
        db.prepare('UPDATE accounts SET balance = ? WHERE id = ?').run(destAfter, dest.id);
      }
      db.prepare(`
        INSERT INTO qris_settlements (reference, payer_account_id, merchant_name,
          merchant_city, destination_account, amount, fee, status)
        VALUES (?, ?, ?, ?, ?, ?, 0, 'credited')`)
        .run(ref, payer.id, merchant, city || '', destinationNumber, amount);
      const tx = db.prepare('SELECT * FROM transactions WHERE id = ?').get(outInfo.lastInsertRowid);
      const recipientTx = db.prepare('SELECT * FROM transactions WHERE id = ?')
        .get(inInfo.lastInsertRowid);
      db.exec('COMMIT');
      return {
        tx, balance: own ? payer.balance : payerAfter, recipientTx,
        recipientBalance: destAfter, recipient: destInfo, own,
      };
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  const insufficient = (res) => res.status(400).json({
    error: 'Saldo tidak cukup.', code: 'INSUFFICIENT_BALANCE',
  });

  // ---------- health & branches ----------
  app.get('/api/health', (req, res) => {
    res.json({ ok: true, app: 'ChainlyBank', status: 'ok' });
  });

  app.get('/api/branches', (req, res) => {
    const q = String(req.query.q || '').trim().toLowerCase();
    const rows = db.prepare('SELECT * FROM branches ORDER BY code').all();
    const branches = q
      ? rows.filter((b) => [b.code, b.name, b.city, b.address]
          .some((f) => f.toLowerCase().includes(q)))
      : rows;
    res.json({ branches });
  });

  // ---------- auth ----------
  app.post('/api/auth/register', (req, res) => {
    const { name, email, password } = req.body || {};
    const fields = {};
    if (!name || String(name).trim().length < 3) fields.name = 'Nama minimal 3 karakter.';
    if (!isEmail(email)) fields.email = 'Format email tidak valid.';
    if (!password || String(password).length < 8) fields.password = 'Kata sandi minimal 8 karakter.';
    if (Object.keys(fields).length) {
      return res.status(400).json({ error: 'Data tidak valid.', fields });
    }
    const clean = cleanEmail(email);
    if (db.prepare('SELECT id FROM users WHERE email = ?').get(clean)) {
      return res.status(409).json({ error: 'Email sudah terdaftar.' });
    }
    const info = db.prepare(
      'INSERT INTO users (name, email, password_hash, role, provider) VALUES (?, ?, ?, ?, ?)')
      .run(String(name).trim(), clean, hashPassword(password), 'customer', 'local');
    const user = getUser(info.lastInsertRowid);
    setSessionCookie(res, user);
    res.status(201).json({ user: publicUser(user) });
  });

  app.post('/api/auth/login', (req, res) => {
    const { email, password } = req.body || {};
    const user = isEmail(email)
      ? db.prepare('SELECT * FROM users WHERE email = ?').get(cleanEmail(email)) : null;
    if (!user || !verifyPassword(password || '', user.password_hash)) {
      return res.status(401).json({ error: 'Email atau kata sandi salah.' });
    }
    setSessionCookie(res, user);
    res.json({ user: publicUser(user) });
  });

  app.post('/api/auth/logout', (req, res) => {
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  /**
   * ChainlySSO SSO — DEMO CONTRACT ONLY.
   * The static demo posts { email, name } after its simulated ChainlySSO
   * consent screen; this endpoint auto-provisions (or logs in) the matching
   * ChainlyBank user. In production this must instead verify an OIDC ID
   * token issued by the ChainlySSO IdP (signature, iss/aud/exp, PKCE code
   * exchange) and never trust a bare email from the client.
   */
  app.post('/api/auth/chainlyid', (req, res) => {
    const { email, name } = req.body || {};
    if (!isEmail(email)) {
      return res.status(400).json({
        error: 'Data tidak valid.', fields: { email: 'Format email tidak valid.' },
      });
    }
    const clean = cleanEmail(email);
    let user = db.prepare('SELECT * FROM users WHERE email = ?').get(clean);
    let provisioned = false;
    if (!user) {
      const displayName = name && String(name).trim().length >= 3
        ? String(name).trim() : clean.split('@')[0];
      const info = db.prepare(
        'INSERT INTO users (name, email, password_hash, role, provider) VALUES (?, ?, ?, ?, ?)')
        .run(displayName, clean,
          hashPassword(crypto.randomBytes(32).toString('hex')), 'customer', 'chainlyid');
      user = getUser(info.lastInsertRowid);
      provisioned = true;
    }
    setSessionCookie(res, user);
    res.json({ user: publicUser(user), provisioned, provider: 'chainlyid', simulated: true });
  });

  const me = (req, res) => {
    const account = getAccount(req.user.id);
    const kyc = getKyc(req.user.id);
    res.json({
      user: publicUser(req.user),
      kycStatus: kyc ? kyc.status : 'none',
      account: account ? accountView(account) : null,
    });
  };
  app.get('/api/me', requireAuth, me);
  app.get('/api/auth/me', requireAuth, me);

  // ---------- KYC ----------
  app.get('/api/kyc/status', requireAuth, (req, res) => {
    const kyc = getKyc(req.user.id);
    const account = getAccount(req.user.id);
    if (!kyc) return res.json({ status: 'none', account: null });
    res.json({
      status: kyc.status,
      fullName: kyc.full_name,
      nikMasked: `************${kyc.nik_last4}`,
      branchCode: kyc.branch_code,
      faceVerified: Boolean(kyc.face_verified),
      account: account ? accountView(account) : null,
    });
  });

  app.post('/api/kyc', requireAuth, (req, res) => {
    if (getAccount(req.user.id) || getKyc(req.user.id)) {
      return res.status(409).json({ error: 'KYC sudah selesai; rekening Anda sudah aktif.' });
    }
    const b = req.body || {};
    const addr = b.address || {};
    const fields = {};
    const need = (key, value, msg) => {
      if (!value || !String(value).trim()) fields[key] = msg || 'Wajib diisi.';
    };
    if (!b.fullName || String(b.fullName).trim().length < 3) {
      fields.fullName = 'Nama lengkap minimal 3 karakter.';
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(b.birthDate || '') ||
        Number.isNaN(Date.parse(b.birthDate)) || Date.parse(b.birthDate) > Date.now()) {
      fields.birthDate = 'Tanggal lahir tidak valid (format YYYY-MM-DD).';
    }
    const phone = String(b.phone || '').replace(/[\s-]/g, '');
    if (!/^(\+62|62|0)8\d{7,12}$/.test(phone)) {
      fields.phone = 'Nomor ponsel Indonesia tidak valid.';
    }
    for (const key of ['street', 'rtRw', 'kelurahan', 'kecamatan', 'city', 'province']) {
      need(`address.${key}`, addr[key]);
    }
    if (!/^\d{5}$/.test(String(addr.postalCode || ''))) {
      fields['address.postalCode'] = 'Kode pos harus 5 digit angka.';
    }
    // NIK: exactly 16 digits. Only last4 + SHA-256 hash are ever stored.
    const nik = String(b.nik || '');
    if (!/^\d{16}$/.test(nik)) fields.nik = 'NIK harus tepat 16 digit angka.';
    need('ktpPhotoName', b.ktpPhotoName, 'Nama berkas foto KTP wajib diisi (metadata saja).');
    need('occupation', b.occupation);
    need('incomeSource', b.incomeSource);
    need('incomeRange', b.incomeRange);
    need('accountPurpose', b.accountPurpose);
    const branchCode = String(b.branchCode || '').padStart(3, '0');
    const branch = /^\d{3}$/.test(branchCode) ? getBranch(branchCode) : null;
    if (!branch) fields.branchCode = 'Kode cabang tidak ditemukan.';
    if (b.faceVerified !== true) {
      fields.faceVerified = 'Verifikasi wajah harus berhasil (faceVerified: true).';
    }
    if (typeof b.pin !== 'string' || !/^\d{6}$/.test(b.pin)) {
      fields.pin = 'PIN harus tepat 6 digit angka.';
    }
    if (Object.keys(fields).length) {
      return res.status(400).json({ error: 'Data KYC tidak valid.', fields });
    }

    // Simulated approval: create KYC + account + virtual card + opening
    // balance atomically. Account number: branch(3) + 6 random + Luhn(1),
    // numeric only, unique — retry on the (rare) collision.
    let account = null;
    let virtualCard = null;
    for (let attempt = 0; attempt < 20 && !account; attempt++) {
      const accountNumber = generateAccountNumber(branchCode);
      if (db.prepare('SELECT id FROM accounts WHERE account_number = ?').get(accountNumber)) {
        continue;
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(`
          INSERT INTO kyc (user_id, full_name, birth_date, phone, street, rt_rw, kelurahan,
            kecamatan, city, province, postal_code, nik_last4, nik_hash, ktp_photo_name,
            occupation, income_source, income_range, account_purpose, branch_code,
            face_verified, status)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'approved')`)
          .run(req.user.id, String(b.fullName).trim(), b.birthDate, phone,
            String(addr.street).trim(), String(addr.rtRw).trim(),
            String(addr.kelurahan).trim(), String(addr.kecamatan).trim(),
            String(addr.city).trim(), String(addr.province).trim(),
            String(addr.postalCode), nik.slice(-4),
            crypto.createHash('sha256').update(nik).digest('hex'),
            String(b.ktpPhotoName).trim(), String(b.occupation).trim(),
            String(b.incomeSource).trim(), String(b.incomeRange).trim(),
            String(b.accountPurpose).trim(), branchCode);
        const info = db.prepare(`
          INSERT INTO accounts (user_id, account_number, branch_code, balance, pin_hash, card_number_masked)
          VALUES (?, ?, ?, ?, ?, '')`)
          .run(req.user.id, accountNumber, branchCode, OPENING_BALANCE, hashPin(b.pin));
        account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(info.lastInsertRowid);
        virtualCard = issueVirtualCard(db, {
          userId: req.user.id, accountId: account.id,
          cardholderName: String(b.fullName).trim(),
        });
        db.prepare('UPDATE accounts SET card_number_masked = ? WHERE id = ?')
          .run(virtualCard.card_number_masked, account.id);
        db.prepare(`
          INSERT INTO transactions (account_id, type, direction, amount, fee, balance_after,
            description, counterparty, reference) VALUES (?, 'opening', 'credit', ?, 0, ?, ?, ?, ?)`)
          .run(account.id, OPENING_BALANCE, OPENING_BALANCE,
            'Setoran awal pembukaan rekening (demo)',
            `ChainlyBank ${branch.name}`, reference());
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        account = null;
        if (!/UNIQUE constraint failed: accounts\.account_number/.test(err.message)) throw err;
      }
    }
    if (!account) {
      return res.status(500).json({ error: 'Gagal membuat nomor rekening. Coba lagi.' });
    }
    res.status(201).json({
      status: 'approved',
      simulated: true,
      nikMasked: `************${nik.slice(-4)}`,
      account: accountView(getAccount(req.user.id)),
      virtualCard: cardView(virtualCard),
    });
  });

  // ---------- banking ----------
  app.get('/api/account', requireAuth, requireAccount, (req, res) => {
    res.json({ account: accountView(req.account) });
  });

  app.get('/api/accounts/lookup/:number', requireAuth, (req, res) => {
    const number = String(req.params.number || '').replace(/[\s-]/g, '');
    if (!/^\d{10}$/.test(number)) {
      return res.status(400).json({
        error: 'Nomor rekening ChainlyBank harus 10 digit angka.',
        code: 'INVALID_ACCOUNT_NUMBER',
      });
    }
    const found = lookupAccount(number);
    if (!found) {
      return res.status(404).json({
        error: 'Nomor rekening tidak terdaftar di ChainlyBank.',
        code: 'ACCOUNT_NOT_FOUND',
      });
    }
    res.json({ found: true, account: found });
  });

  app.post('/api/transfer', requireAuth, requireAccount, (req, res) => {
    const b = req.body || {};
    // Transfer HANYA ke sesama ChainlyBank: nomor 10 digit harus terdaftar
    // di direktori ChainlyBank; nama penerima terdeteksi otomatis dari
    // direktori (input nama dari klien diabaikan). Bank lain ditolak.
    const destinationAccount = String(b.destinationAccount || '').replace(/[\s-]/g, '');
    const amount = validAmount(b.amount);
    const note = String(b.note || '').trim().slice(0, 140);
    const fields = {};
    if (!/^\d{10}$/.test(destinationAccount)) {
      fields.destinationAccount = 'Nomor rekening ChainlyBank harus 10 digit angka.';
    }
    if (!amount) fields.amount = 'Nominal harus bilangan bulat rupiah lebih dari 0.';
    if (Object.keys(fields).length) {
      return res.status(400).json({ error: 'Data transfer tidak valid.', fields });
    }
    const directoryHit = lookupAccount(destinationAccount);
    if (!directoryHit) {
      return res.status(404).json({
        error: 'Nomor rekening tidak terdaftar di ChainlyBank. Transfer hanya bisa ke sesama ChainlyBank.',
        code: 'ACCOUNT_NOT_FOUND',
      });
    }
    if (destinationAccount === req.account.account_number) {
      return res.status(400).json({ error: 'Tidak dapat transfer ke rekening sendiri.' });
    }
    if (!checkPin(req, res)) return;
    const clientRef = /^[A-Za-z0-9_-]{6,64}$/.test(String(b.clientRef || b.idempotencyKey || ''))
      ? String(b.clientRef || b.idempotencyKey) : null;
    const result = transferInternal(req.account, destinationAccount, amount, note, clientRef);
    if (!result) return insufficient(res);
    if (result.notFound) {
      return res.status(404).json({
        error: 'Nomor rekening tidak terdaftar di ChainlyBank. Transfer hanya bisa ke sesama ChainlyBank.',
        code: 'ACCOUNT_NOT_FOUND',
      });
    }
    return res.status(201).json({
      transaction: txView(result.tx), fee: 0, balance: result.balance,
      recipient: result.recipient, credited: true, duplicate: !!result.duplicate,
      message: `Dana masuk ke rekening ${result.recipient.name}`,
      simulated: true,
    });
  });

  app.post('/api/topup', requireAuth, requireAccount, (req, res) => {
    const b = req.body || {};
    const amount = validAmount(b.amount);
    const method = String(b.method || '').trim();
    const fields = {};
    if (!amount) fields.amount = 'Nominal harus bilangan bulat rupiah lebih dari 0.';
    if (!method) fields.method = 'Metode top up wajib diisi.';
    if (Object.keys(fields).length) {
      return res.status(400).json({ error: 'Data top up tidak valid.', fields });
    }
    const result = applyTransaction(req.account.id, {
      type: 'topup', direction: 'credit', amount,
      description: `Top up via ${method}`, counterparty: method,
    });
    res.status(201).json({
      transaction: txView(result.tx), balance: result.balance, simulated: true,
    });
  });

  app.post('/api/payments', requireAuth, requireAccount, (req, res) => {
    const b = req.body || {};
    const type = String(b.type || '').toLowerCase();
    const customerId = String(b.customerId || '').trim();
    const amount = validAmount(b.amount);
    const fields = {};
    if (!PAYMENT_TYPES.includes(type)) {
      fields.type = `Jenis pembayaran harus salah satu: ${PAYMENT_TYPES.join(', ')}.`;
    }
    if (!customerId) fields.customerId = 'ID pelanggan wajib diisi.';
    if (!amount) fields.amount = 'Nominal harus bilangan bulat rupiah lebih dari 0.';
    if (Object.keys(fields).length) {
      return res.status(400).json({ error: 'Data pembayaran tidak valid.', fields });
    }
    if (!checkPin(req, res)) return;
    const label = { pulsa: 'Pulsa', listrik: 'Listrik PLN', bpjs: 'BPJS', internet: 'Internet' }[type];
    const result = applyTransaction(req.account.id, {
      type: 'payment', direction: 'debit', amount,
      description: `Pembayaran ${label} ${customerId}`, counterparty: label,
    });
    if (!result) return insufficient(res);
    res.status(201).json({
      transaction: txView(result.tx), balance: result.balance, simulated: true,
    });
  });

  app.post('/api/qris/pay', requireAuth, requireAccount, (req, res) => {
    const b = req.body || {};
    let merchant = String(b.merchant || '').trim();
    let city = String(b.city || '').trim();
    let amount = validAmount(b.amount);
    let destinationAccount = null;
    // EMVCo payload path (camera scan / upload / paste in the demo UI):
    // merchant + dynamic amount come from the payload after CRC validation;
    // a client amount is only accepted for static QR (no tag 54). The
    // destination ChainlyBank account (tag 62/05, legacy 62/01 or 26/02)
    // is read from the payload so the money actually arrives there.
    if (b.payload) {
      const parsed = parseQrisPayload(b.payload);
      if (parsed.error) {
        return res.status(400).json({
          error: parsed.error === 'crc'
            ? 'Kode QR rusak / CRC tidak cocok.' : 'Payload QRIS tidak valid.',
          code: 'INVALID_QRIS_PAYLOAD',
        });
      }
      merchant = parsed.name;
      city = parsed.city;
      destinationAccount = parsed.destinationAccount;
      if (parsed.amount) amount = parsed.amount;
    }
    const fields = {};
    if (merchant.length < 2) fields.merchant = 'Nama merchant wajib diisi.';
    if (!amount) fields.amount = 'Nominal harus bilangan bulat rupiah lebih dari 0.';
    if (Object.keys(fields).length) {
      return res.status(400).json({ error: 'Data pembayaran QRIS tidak valid.', fields });
    }
    if (!checkPin(req, res)) return;
    // Destination is a ChainlyBank account: credit it for real (demo),
    // including demo merchant settlement accounts and your own QR.
    if (destinationAccount && lookupAccount(destinationAccount)) {
      const result = qrisPayInternal(req.account, destinationAccount, amount, merchant, city);
      if (!result) return insufficient(res);
      return res.status(201).json({
        transaction: txView(result.tx), balance: result.balance, fee: 0,
        merchant, city, amount, simulated: true, credited: true,
        ownAccount: result.own,
        recipient: result.recipient, recipientBalance: result.recipientBalance,
        message: `Berhasil — dana masuk ke tujuan ${result.recipient.name} (${destinationAccount})`,
        note: 'Demo — tidak ada dana nyata yang berpindah.',
      });
    }
    // External merchant QRIS (or destination account not opened yet in
    // this demo): debit payer, record settlement so the destination
    // side is never a black hole.
    const result = applyTransaction(req.account.id, {
      type: 'qris', direction: 'debit', amount,
      description: `Pembayaran QRIS ke ${merchant}${city ? ` (${city})` : ''}`,
      counterparty: merchant,
    });
    if (!result) return insufficient(res);
    const status = destinationAccount ? 'pending_account' : 'settled_external';
    db.prepare(`
      INSERT INTO qris_settlements (reference, payer_account_id, merchant_name,
        merchant_city, destination_account, amount, fee, status)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?)`)
      .run(result.tx.reference, req.account.id, merchant, city || '',
        destinationAccount, amount, status);
    res.status(201).json({
      transaction: txView(result.tx), balance: result.balance, fee: 0,
      merchant, city, amount, simulated: true, credited: false,
      settlementStatus: status,
      message: destinationAccount
        ? `Dana diteruskan ke merchant ${merchant}; rekening tujuan ${destinationAccount} belum terdaftar di demo ini, kredit dicatat sebagai pending.`
        : `Dana diteruskan ke merchant ${merchant}.`,
      note: 'Demo — tidak ada dana nyata yang berpindah.',
    });
  });

  // ---------- e-wallet top-up (simulated) ----------
  app.post('/api/ewallet/topup', requireAuth, requireAccount, (req, res) => {
    const b = req.body || {};
    const wallet = EWALLETS[String(b.wallet || '').trim().toLowerCase().replace(/[\s-]/g, '')];
    const phone = normalizePhone(b.phone);
    const amount = validAmount(b.amount);
    const fields = {};
    if (!wallet) fields.wallet = `E-wallet harus salah satu: ${Object.values(EWALLETS).map((w) => w.id).join(', ')}.`;
    if (!validPhone(phone)) fields.phone = 'Nomor HP harus format 08xxxxxxxxxx (9-14 digit).';
    if (!amount || amount < EWALLET_MIN) {
      fields.amount = `Nominal minimal Rp${EWALLET_MIN.toLocaleString('id-ID')}.`;
    }
    if (Object.keys(fields).length) {
      return res.status(400).json({ error: 'Data top up e-wallet tidak valid.', fields });
    }
    if (!checkPin(req, res)) return;
    const recipientName = simulatedNameFor(phone);
    const result = applyTransaction(req.account.id, {
      type: 'ewallet', direction: 'debit', amount, fee: wallet.fee,
      description: `Top up ${wallet.id} ${phone} a.n. ${recipientName}`,
      counterparty: `${wallet.id} ${phone}`,
    });
    if (!result) return insufficient(res);
    res.status(201).json({
      transaction: txView(result.tx), balance: result.balance,
      wallet: wallet.id, phone, recipientName, fee: wallet.fee,
      total: amount + wallet.fee, simulated: true,
    });
  });

  // ---------- pulsa & data packages (simulated) ----------
  app.get('/api/pulsa/products', (req, res) => {
    res.json({ pulsa: PULSA_PRODUCTS, data: DATA_PRODUCTS, simulated: true });
  });
  app.post('/api/pulsa', requireAuth, requireAccount, (req, res) => {
    const b = req.body || {};
    const phone = normalizePhone(b.phone);
    const operator = detectOperator(phone);
    let product = ALL_PRODUCTS.find((p) => p.id === String(b.productId || '').toLowerCase());
    if (!product && b.denomination) {
      product = PULSA_PRODUCTS.find((p) => p.denom === Number(b.denomination));
    }
    if (!product && b.packageId) {
      product = DATA_PRODUCTS.find((p) => p.id === String(b.packageId).toLowerCase());
    }
    const fields = {};
    if (!validPhone(phone)) fields.phone = 'Nomor HP harus format 08xxxxxxxxxx (9-14 digit).';
    else if (!operator) fields.phone = 'Operator tidak dikenali dari awalan nomor ini.';
    if (!product) fields.productId = 'Produk tidak ditemukan. Lihat GET /api/pulsa/products.';
    if (Object.keys(fields).length) {
      return res.status(400).json({ error: 'Data pembelian pulsa/data tidak valid.', fields });
    }
    if (!checkPin(req, res)) return;
    const fee = product.kind === 'pulsa' ? product.price - product.denom : 0;
    const nominal = product.kind === 'pulsa' ? product.denom : product.price;
    const label = product.kind === 'data'
      ? `Paket Data ${product.label} ${operator.name} ${product.days} hari`
      : `Pulsa ${operator.name} Rp${product.denom.toLocaleString('id-ID')}`;
    const result = applyTransaction(req.account.id, {
      type: product.kind, direction: 'debit', amount: nominal, fee,
      description: `${label} — ${phone}`, counterparty: `${operator.name} ${phone}`,
    });
    if (!result) return insufficient(res);
    res.status(201).json({
      transaction: txView(result.tx), balance: result.balance,
      operator: operator.name, phone, product, fee, total: product.price, simulated: true,
    });
  });

  // ---------- crypto investment (simulated prices, no real assets) ----------
  function holdingsView(accountId) {
    const rows = db.prepare(
      'SELECT * FROM crypto_holdings WHERE account_id = ? AND qty > 0').all(accountId);
    const holdings = rows.map((r) => {
      const price = cryptoPrice(r.coin).priceIdr;
      const value = Math.round(r.qty * price);
      const cost = Math.round(r.qty * r.avg_cost);
      return {
        coin: r.coin, qty: r.qty, avgCost: Math.round(r.avg_cost),
        priceIdr: price, value, cost, profitLoss: value - cost,
        profitLossPct: cost ? Math.round(((value - cost) / cost) * 10000) / 100 : 0,
      };
    });
    const totalValue = holdings.reduce((a, h) => a + h.value, 0);
    const totalCost = holdings.reduce((a, h) => a + h.cost, 0);
    return {
      holdings, totalValue, totalCost, profitLoss: totalValue - totalCost,
      profitLossPct: totalCost
        ? Math.round(((totalValue - totalCost) / totalCost) * 10000) / 100 : 0,
    };
  }
  app.get('/api/crypto/prices', (req, res) => {
    res.json({
      coins: cryptoPrices(), feeRate: CRYPTO_FEE_RATE, minBuy: CRYPTO_MIN_BUY,
      disclaimer: 'Harga simulasi untuk demo — bukan harga pasar sungguhan dan bukan nasihat investasi.',
      simulated: true,
    });
  });
  app.get('/api/crypto/holdings', requireAuth, requireAccount, (req, res) => {
    res.json({ portfolio: holdingsView(req.account.id), simulated: true });
  });
  /**
   * Atomic crypto trade: balance + transaction + holding in one DB
   * transaction. side 'buy': debit amountIdr (fee inside), credit qty.
   * side 'sell': debit qty, credit gross - fee.
   */
  function applyCryptoTrade(accountId, { side, coin, priceIdr, amountIdr, percent, qtyWanted }) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
      const holding = db.prepare(
        'SELECT * FROM crypto_holdings WHERE account_id = ? AND coin = ?').get(accountId, coin)
        || { qty: 0, avg_cost: 0 };
      let fee; let qty; let balance; let txAmount; let profitLoss = null;
      if (side === 'buy') {
        fee = Math.round(amountIdr * CRYPTO_FEE_RATE);
        const net = amountIdr - fee;
        qty = net / priceIdr;
        if (account.balance < amountIdr) { db.exec('ROLLBACK'); return null; }
        balance = account.balance - amountIdr;
        txAmount = net;
        const newQty = holding.qty + qty;
        const avgCost = newQty ? (holding.qty * holding.avg_cost + net) / newQty : 0;
        db.prepare(`INSERT INTO crypto_holdings (account_id, coin, qty, avg_cost, updated_at)
          VALUES (?, ?, ?, ?, datetime('now'))
          ON CONFLICT(account_id, coin) DO UPDATE SET qty = excluded.qty,
            avg_cost = excluded.avg_cost, updated_at = excluded.updated_at`)
          .run(accountId, coin, newQty, avgCost);
      } else {
        if (holding.qty <= 0) { db.exec('ROLLBACK'); return { noHolding: true }; }
        if (percent) qty = holding.qty * percent / 100;
        else if (qtyWanted) qty = qtyWanted;
        else qty = amountIdr / priceIdr;
        if (!(qty > 0) || qty > holding.qty + 1e-12) {
          db.exec('ROLLBACK'); return { noHolding: true };
        }
        qty = Math.min(qty, holding.qty);
        const gross = Math.floor(qty * priceIdr);
        fee = Math.round(gross * CRYPTO_FEE_RATE);
        const credit = gross - fee;
        profitLoss = Math.round(credit - qty * holding.avg_cost);
        balance = account.balance + credit;
        txAmount = gross;
        const newQty = Math.max(0, holding.qty - qty);
        db.prepare(`INSERT INTO crypto_holdings (account_id, coin, qty, avg_cost, updated_at)
          VALUES (?, ?, ?, ?, datetime('now'))
          ON CONFLICT(account_id, coin) DO UPDATE SET qty = excluded.qty,
            avg_cost = excluded.avg_cost, updated_at = excluded.updated_at`)
          .run(accountId, coin, newQty, newQty < 1e-12 ? 0 : holding.avg_cost);
        var sellCredit = credit;
      }
      db.prepare('UPDATE accounts SET balance = ? WHERE id = ?').run(balance, accountId);
      const info = db.prepare(`
        INSERT INTO transactions (account_id, type, direction, amount, fee, balance_after,
          description, counterparty, reference) VALUES (?, 'crypto', ?, ?, ?, ?, ?, ?, ?)`)
        .run(accountId, side === 'buy' ? 'debit' : 'credit', txAmount, fee, balance,
          `${side === 'buy' ? 'Beli' : 'Jual'} ${coin} ${qty} @ Rp${priceIdr.toLocaleString('id-ID')} (simulasi)`,
          `Crypto ${coin}`, reference());
      const tx = db.prepare('SELECT * FROM transactions WHERE id = ?').get(info.lastInsertRowid);
      db.exec('COMMIT');
      return { tx, balance, fee, qty, profitLoss, credit: sellCredit };
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  app.post('/api/crypto/buy', requireAuth, requireAccount, (req, res) => {
    const b = req.body || {};
    const coin = String(b.coin || '').trim().toUpperCase();
    const amount = validAmount(b.amountIdr !== undefined ? b.amountIdr : b.amount);
    const fields = {};
    if (!COINS.some((c) => c.sym === coin)) {
      fields.coin = `Koin harus salah satu: ${COINS.map((c) => c.sym).join(', ')}.`;
    }
    if (!amount || amount < CRYPTO_MIN_BUY) {
      fields.amountIdr = `Nominal beli minimal Rp${CRYPTO_MIN_BUY.toLocaleString('id-ID')}.`;
    }
    if (Object.keys(fields).length) {
      return res.status(400).json({ error: 'Data pembelian crypto tidak valid.', fields });
    }
    if (!checkPin(req, res)) return;
    const price = cryptoPrice(coin);
    const result = applyCryptoTrade(req.account.id, {
      side: 'buy', coin, priceIdr: price.priceIdr, amountIdr: amount,
    });
    if (!result) return insufficient(res);
    res.status(201).json({
      transaction: txView(result.tx), balance: result.balance, coin,
      priceIdr: price.priceIdr, qty: result.qty, fee: result.fee,
      portfolio: holdingsView(req.account.id), simulated: true,
    });
  });
  app.post('/api/crypto/sell', requireAuth, requireAccount, (req, res) => {
    const b = req.body || {};
    const coin = String(b.coin || '').trim().toUpperCase();
    const percent = b.percent === undefined ? null : Number(b.percent);
    const amount = b.amountIdr === undefined && b.amount === undefined
      ? null : validAmount(b.amountIdr !== undefined ? b.amountIdr : b.amount);
    const qtyWanted = b.qty === undefined ? null : Number(b.qty);
    const fields = {};
    if (!COINS.some((c) => c.sym === coin)) {
      fields.coin = `Koin harus salah satu: ${COINS.map((c) => c.sym).join(', ')}.`;
    }
    const modes = [percent !== null, amount !== null, qtyWanted !== null].filter(Boolean).length;
    if (modes !== 1) fields.percent = 'Isi salah satu: percent (1-100), amountIdr, atau qty.';
    if (percent !== null && !(percent > 0 && percent <= 100)) {
      fields.percent = 'percent harus antara 1 dan 100.';
    }
    if (qtyWanted !== null && !(qtyWanted > 0)) fields.qty = 'qty harus lebih dari 0.';
    if (Object.keys(fields).length) {
      return res.status(400).json({ error: 'Data penjualan crypto tidak valid.', fields });
    }
    if (!checkPin(req, res)) return;
    const price = cryptoPrice(coin);
    const result = applyCryptoTrade(req.account.id, {
      side: 'sell', coin, priceIdr: price.priceIdr,
      amountIdr: amount, percent, qtyWanted,
    });
    if (!result || result.noHolding) {
      return res.status(400).json({
        error: 'Kepemilikan koin tidak cukup.', code: 'INSUFFICIENT_HOLDING',
      });
    }
    res.status(201).json({
      transaction: txView(result.tx), balance: result.balance, coin,
      priceIdr: price.priceIdr, qty: result.qty, fee: result.fee,
      credit: result.credit, profitLoss: result.profitLoss,
      portfolio: holdingsView(req.account.id), simulated: true,
    });
  });


  // ---------- finance: dashboard, bills, split ----------
  app.get('/api/finance/billers', (req, res) => {
    res.json({ billers: BILLERS, simulated: true });
  });
  app.post('/api/finance/bills/lookup', requireAuth, requireAccount, (req, res) => {
    const b = req.body || {};
    const biller = billerById(String(b.type || ''));
    const customerId = String(b.customerId || '').replace(/\D/g, '');
    if (!biller || customerId.length < 6) {
      return res.status(400).json({ error: 'Jenis tagihan tidak dikenal atau ID pelanggan minimal 6 digit.' });
    }
    const amount = biller.token
      ? Math.max(20000, Math.floor(Number(b.amount) || 50000))
      : billLookupAmount(biller.id, customerId);
    res.json({
      type: biller.id, name: simulatedNameFor(customerId), customerId,
      amount, fee: biller.fee, total: amount + biller.fee, simulated: true,
    });
  });
  app.post('/api/finance/split/calculate', requireAuth, requireAccount, (req, res) => {
    const b = req.body || {};
    const shares = splitEqual(Math.floor(Number(b.total) || 0), Math.floor(Number(b.participants) || 0));
    if (!shares) return res.status(400).json({ error: 'Total dan jumlah peserta harus lebih dari 0.' });
    res.json({ total: Math.floor(Number(b.total)), shares, simulated: true });
  });
  app.get('/api/finance/dashboard', requireAuth, requireAccount, (req, res) => {
    const rows = db.prepare(
      'SELECT * FROM transactions WHERE account_id = ? ORDER BY id ASC').all(req.account.id);
    let income = 0; let spending = 0;
    const series = rows.map((r) => {
      const signed = r.direction === 'credit' ? r.amount : -(r.amount + r.fee);
      if (signed > 0) income += signed; else spending += -signed;
      return { at: r.created_at, balance: r.balance_after, amount: signed, type: r.type };
    });
    res.json({
      balance: req.account.balance, income, spending, net: income - spending,
      series: series.slice(-60), simulated: true,
    });
  });

  app.get('/api/transactions', requireAuth, requireAccount, (req, res) => {
    const type = String(req.query.type || '').trim().toLowerCase();
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const rows = type
      ? db.prepare(`SELECT * FROM transactions WHERE account_id = ? AND type = ?
                    ORDER BY id DESC LIMIT ?`).all(req.account.id, type, limit)
      : db.prepare(`SELECT * FROM transactions WHERE account_id = ?
                    ORDER BY id DESC LIMIT ?`).all(req.account.id, limit);
    res.json({ transactions: rows.map(txView), balance: req.account.balance });
  });

  // ---------- cards ----------
  function cardView(card) {
    if (!card) return null;
    return {
      id: card.id, type: card.type,
      cardNumberMasked: card.card_number_masked, last4: card.card_last4,
      cardholderName: card.cardholder_name, expiry: card.expiry,
      status: card.status, dailyLimit: card.daily_limit, onlineLimit: card.online_limit,
      createdAt: card.created_at,
    };
  }
  const getVirtualCard = (userId) => db.prepare(
    "SELECT * FROM cards WHERE user_id = ? AND type = 'virtual'").get(userId);
  const getPhysicalRequest = (userId) => db.prepare(
    'SELECT * FROM physical_card_requests WHERE user_id = ?').get(userId);
  function physicalView(row) {
    if (!row) return null;
    const card = db.prepare(
      "SELECT * FROM cards WHERE user_id = ? AND type = 'physical'").get(row.user_id);
    const branch = row.branch_code ? getBranch(row.branch_code) : null;
    return {
      id: row.id, design: row.design, deliveryMethod: row.delivery_method,
      address: row.address,
      branch: branch && { code: branch.code, name: branch.name, city: branch.city },
      status: row.status,
      card: card ? cardView(card) : null,
      timeline: {
        diajukan: row.requested_at, dicetak: row.printed_at,
        dikirim: row.shipped_at, diterima: row.received_at, aktif: row.activated_at,
      },
    };
  }

  app.get('/api/cards', requireAuth, requireAccount, (req, res) => {
    res.json({
      virtual: cardView(getVirtualCard(req.user.id)),
      physical: physicalView(getPhysicalRequest(req.user.id)),
    });
  });

  // Reveal full virtual card details — PIN-gated, demo only (see db.js note).
  app.post('/api/cards/virtual/reveal', requireAuth, requireAccount, (req, res) => {
    if (!checkPin(req, res)) return;
    const card = getVirtualCard(req.user.id);
    if (!card) return res.status(404).json({ error: 'Kartu virtual tidak ditemukan.' });
    res.json({
      cardNumber: card.card_number, expiry: card.expiry, cvv: card.cvv,
      cardholderName: card.cardholder_name, status: card.status, simulated: true,
    });
  });

  app.post('/api/cards/virtual/freeze', requireAuth, requireAccount, (req, res) => {
    if (typeof (req.body || {}).frozen !== 'boolean') {
      return res.status(400).json({
        error: 'Data tidak valid.', fields: { frozen: 'frozen harus boolean (true/false).' },
      });
    }
    const status = req.body.frozen ? 'frozen' : 'active';
    db.prepare("UPDATE cards SET status = ? WHERE user_id = ? AND type = 'virtual'")
      .run(status, req.user.id);
    res.json({ virtual: cardView(getVirtualCard(req.user.id)) });
  });

  app.patch('/api/cards/virtual/limits', requireAuth, requireAccount, (req, res) => {
    const b = req.body || {};
    const fields = {};
    const checkLimit = (key, value, min, max) => {
      if (value === undefined) return;
      if (!Number.isInteger(value) || value < min || value > max) {
        fields[key] = `Harus bilangan bulat antara Rp${min.toLocaleString('id-ID')} ` +
          `dan Rp${max.toLocaleString('id-ID')}.`;
      }
    };
    checkLimit('dailyLimit', b.dailyLimit, 100000, 50000000);
    checkLimit('onlineLimit', b.onlineLimit, 0, 25000000);
    if (b.dailyLimit === undefined && b.onlineLimit === undefined) {
      fields.dailyLimit = 'Isi dailyLimit dan/atau onlineLimit.';
    }
    if (Object.keys(fields).length) {
      return res.status(400).json({ error: 'Limit tidak valid.', fields });
    }
    const card = getVirtualCard(req.user.id);
    const daily = b.dailyLimit === undefined ? card.daily_limit : b.dailyLimit;
    const online = b.onlineLimit === undefined ? card.online_limit : b.onlineLimit;
    if (online > daily) {
      return res.status(400).json({
        error: 'Limit tidak valid.',
        fields: { onlineLimit: 'Limit online tidak boleh melebihi limit harian.' },
      });
    }
    db.prepare(`UPDATE cards SET daily_limit = ?, online_limit = ?
                WHERE user_id = ? AND type = 'virtual'`).run(daily, online, req.user.id);
    res.json({ virtual: cardView(getVirtualCard(req.user.id)) });
  });

  app.post('/api/cards/physical', requireAuth, requireAccount, (req, res) => {
    const b = req.body || {};
    const fields = {};
    if (!CARD_DESIGNS.includes(b.design)) {
      fields.design = `Desain harus salah satu: ${CARD_DESIGNS.join(', ')}.`;
    }
    if (!['kurir', 'cabang'].includes(b.deliveryMethod)) {
      fields.deliveryMethod = 'Metode pengiriman harus kurir atau cabang.';
    }
    const kyc = getKyc(req.user.id);
    let address = String(b.address || '').trim();
    let branchCode = b.branchCode ? String(b.branchCode).padStart(3, '0') : null;
    if (b.deliveryMethod === 'kurir' && !address && kyc) {
      address = `${kyc.street}, RT/RW ${kyc.rt_rw}, ${kyc.kelurahan}, ${kyc.kecamatan}, ` +
        `${kyc.city}, ${kyc.province} ${kyc.postal_code}`;
    }
    if (b.deliveryMethod === 'kurir' && !address) {
      fields.address = 'Alamat pengiriman wajib diisi untuk pengiriman kurir.';
    }
    if (b.deliveryMethod === 'cabang') {
      branchCode = branchCode || (kyc && kyc.branch_code);
      if (!branchCode || !getBranch(branchCode)) {
        fields.branchCode = 'Kode cabang pengambilan tidak ditemukan.';
      }
    } else if (branchCode && !getBranch(branchCode)) {
      fields.branchCode = 'Kode cabang tidak ditemukan.';
    }
    if (Object.keys(fields).length) {
      return res.status(400).json({ error: 'Data pengajuan kartu fisik tidak valid.', fields });
    }
    if (getPhysicalRequest(req.user.id)) {
      return res.status(409).json({
        error: 'Anda sudah memiliki pengajuan/kartu fisik. Satu nasabah satu kartu fisik (demo).',
      });
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      const number = generateCardNumber();
      db.prepare(`
        INSERT INTO cards (user_id, account_id, type, card_number, card_number_masked,
          card_last4, cardholder_name, expiry, cvv, status)
        VALUES (?, ?, 'physical', ?, ?, ?, ?, ?, ?, 'inactive')`)
        .run(req.user.id, req.account.id, number, maskCardNumber(number),
          number.slice(-4), kyc ? kyc.full_name : req.user.name,
          cardExpiry(), generateCvv());
      db.prepare(`
        INSERT INTO physical_card_requests
          (user_id, account_id, design, delivery_method, address, branch_code)
        VALUES (?, ?, ?, ?, ?, ?)`)
        .run(req.user.id, req.account.id, b.design, b.deliveryMethod,
          address, b.deliveryMethod === 'cabang' ? branchCode : branchCode);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    res.status(201).json({ physical: physicalView(getPhysicalRequest(req.user.id)) });
  });

  /**
   * DEMO ONLY: advance the physical-card status one step
   * (diajukan -> dicetak -> dikirim -> diterima) so the static demo can show
   * the timeline without waiting days. Production status changes come from
   * the card printer/courier/branch systems, never from the customer.
   */
  app.post('/api/cards/physical/advance', requireAuth, requireAccount, (req, res) => {
    const row = getPhysicalRequest(req.user.id);
    if (!row) return res.status(404).json({ error: 'Belum ada pengajuan kartu fisik.' });
    const idx = PHYSICAL_FLOW.indexOf(row.status);
    if (row.status === 'diterima') {
      return res.status(400).json({
        error: 'Kartu sudah diterima; aktivasi kartu untuk melanjutkan.',
      });
    }
    if (row.status === 'aktif') {
      return res.status(400).json({ error: 'Kartu fisik sudah aktif.' });
    }
    const next = PHYSICAL_FLOW[idx + 1];
    const column = { dicetak: 'printed_at', dikirim: 'shipped_at', diterima: 'received_at' }[next];
    db.prepare(`UPDATE physical_card_requests SET status = ?, ${column} = datetime('now')
                WHERE id = ?`).run(next, row.id);
    res.json({ physical: physicalView(getPhysicalRequest(req.user.id)), simulated: true });
  });

  app.post('/api/cards/physical/activate', requireAuth, requireAccount, (req, res) => {
    const row = getPhysicalRequest(req.user.id);
    if (!row) return res.status(404).json({ error: 'Belum ada pengajuan kartu fisik.' });
    if (row.status !== 'diterima') {
      return res.status(400).json({
        error: `Kartu belum dapat diaktifkan (status: ${row.status}). ` +
          'Aktivasi hanya setelah kartu diterima.',
      });
    }
    if (!checkPin(req, res)) return;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`UPDATE physical_card_requests
                  SET status = 'aktif', activated_at = datetime('now') WHERE id = ?`).run(row.id);
      db.prepare("UPDATE cards SET status = 'active' WHERE user_id = ? AND type = 'physical'")
        .run(req.user.id);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    res.json({ physical: physicalView(getPhysicalRequest(req.user.id)) });
  });

  // ---------- static + fallbacks ----------
  app.use(express.static(path.join(__dirname, '..', 'public')));
  app.use('/api', (req, res) => res.status(404).json({ error: 'Endpoint tidak ditemukan.' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Body JSON tidak valid.' });
    }
    console.error(err);
    res.status(500).json({ error: 'Terjadi kesalahan pada server.' });
  });

  return { app, db };
}

module.exports = { createApp };
