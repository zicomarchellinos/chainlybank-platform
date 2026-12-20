'use strict';
/**
 * Simulated consumer services mirroring the ChainlyBank demo UI:
 * e-wallet top-up, pulsa & data packages, QRIS EMVCo payloads and
 * crypto investment. Everything here is fictional/demo — no real
 * e-wallet, telco, QRIS rail or crypto asset is ever touched.
 */

// ---------- phone helpers ----------
function normalizePhone(raw) {
  let p = String(raw || '').replace(/[\s.\-()]/g, '');
  if (p.startsWith('+62')) p = '0' + p.slice(3);
  else if (p.startsWith('62') && p.length >= 11) p = '0' + p.slice(2);
  return p;
}
const validPhone = (p) => /^08\d{7,12}$/.test(p);

const SIM_FIRST = ['Budi', 'Sari', 'Agus', 'Dewi', 'Rina', 'Andi', 'Fitri', 'Joko', 'Maya', 'Rudi',
  'Putri', 'Dedi', 'Lilis', 'Hendra', 'Nina', 'Bayu', 'Ratna', 'Fajar', 'Intan', 'Yusuf'];
const SIM_LAST = ['Santoso', 'Wijaya', 'Pratama', 'Saputra', 'Nugroho', 'Hidayat', 'Kusuma',
  'Rahmawati', 'Firmansyah', 'Anggraini', 'Setiawan', 'Maharani', 'Pramudya', 'Lestari', 'Hartono'];
/** Deterministic simulated recipient name for a phone number (demo only). */
function simulatedNameFor(phone) {
  let h = 0;
  for (let i = 0; i < phone.length; i++) h = (h * 31 + phone.charCodeAt(i)) >>> 0;
  return `${SIM_FIRST[h % SIM_FIRST.length]} ${SIM_LAST[Math.floor(h / 7) % SIM_LAST.length]}`;
}

// ---------- e-wallet ----------
const EWALLETS = {
  dana: { id: 'DANA', fee: 1000 },
  ovo: { id: 'OVO', fee: 1500 },
  gopay: { id: 'GoPay', fee: 1000 },
  shopeepay: { id: 'ShopeePay', fee: 1500 },
  linkaja: { id: 'LinkAja', fee: 1000 },
};
const EWALLET_MIN = 10000;

// ---------- pulsa & data ----------
const OPERATORS = [
  { name: 'Telkomsel', prefixes: ['0811', '0812', '0813', '0821', '0822', '0823', '0851', '0852', '0853'] },
  { name: 'Indosat', prefixes: ['0814', '0815', '0816', '0855', '0856', '0857', '0858'] },
  { name: 'XL', prefixes: ['0817', '0818', '0819', '0859', '0877', '0878'] },
  { name: 'Axis', prefixes: ['0831', '0832', '0833', '0838'] },
  { name: 'Tri', prefixes: ['0895', '0896', '0897', '0898', '0899'] },
  { name: 'Smartfren', prefixes: ['0881', '0882', '0883', '0884', '0885', '0886', '0887', '0888', '0889'] },
];
function detectOperator(phone) {
  const pre = normalizePhone(phone).slice(0, 4);
  return OPERATORS.find((o) => o.prefixes.includes(pre)) || null;
}
const PULSA_PRODUCTS = [5000, 10000, 15000, 20000, 25000, 50000, 75000, 100000].map((denom) => ({
  id: `pulsa-${denom}`, kind: 'pulsa', denom, price: denom + 1500, label: `Pulsa Rp${denom.toLocaleString('id-ID')}`,
}));
const DATA_PRODUCTS = [
  { id: 'data-1gb', kind: 'data', label: '1 GB', days: 7, price: 12000 },
  { id: 'data-3gb', kind: 'data', label: '3 GB', days: 30, price: 28000 },
  { id: 'data-5gb', kind: 'data', label: '5 GB', days: 30, price: 42000 },
  { id: 'data-10gb', kind: 'data', label: '10 GB', days: 30, price: 65000 },
  { id: 'data-25gb', kind: 'data', label: '25 GB', days: 30, price: 105000 },
  { id: 'data-unlimited', kind: 'data', label: 'Unlimited', days: 30, price: 150000 },
];
const ALL_PRODUCTS = [...PULSA_PRODUCTS, ...DATA_PRODUCTS];

// ---------- QRIS EMVCo payload ----------
function crc16ccitt(str) {
  let crc = 0xFFFF;
  for (let i = 0; i < str.length; i++) {
    crc ^= (str.charCodeAt(i) & 0xFF) << 8;
    for (let j = 0; j < 8; j++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}
const tlv = (id, val) => `${id}${String(String(val).length).padStart(2, '0')}${val}`;
function buildQrisPayload({ name, city, amount, merchantId, ref, mcc, postal, accountNumber, accountToken } = {}) {
  const cleanName = String(name || 'MERCHANT').toUpperCase().replace(/[^A-Z0-9 .,&'-]/g, '').slice(0, 25) || 'MERCHANT';
  const cleanCity = String(city || 'JAKARTA').toUpperCase().replace(/[^A-Z0-9 .]/g, '').slice(0, 15) || 'JAKARTA';
  const mai = tlv('00', 'ID.CO.QRIS.WWW') + tlv('01', '9360091530123456789') +
    tlv('02', merchantId || 'CHAINLYBANK') + tlv('03', 'UMI');
  let p = tlv('00', '01') + tlv('01', amount ? '12' : '11') + tlv('26', mai) +
    tlv('52', mcc || '5411') + tlv('53', '360') +
    (amount ? tlv('54', String(Math.round(amount))) : '') +
    tlv('55', '01') + tlv('58', 'ID') + tlv('59', cleanName) + tlv('60', cleanCity) +
    tlv('61', postal || '10110') +
    // Tag 62 (additional data): sub 01 = bill/reference label,
    // sub 05 = ChainlyBank destination account so a QRIS payment can
    // actually credit the receiver (demo routing, CRC-protected).
    tlv('62', tlv('01', ref || 'CHAINLYBANK') +
      (accountNumber ? tlv('05', `CB:${accountNumber}${accountToken ? `:${accountToken}` : ''}`) : ''));
  p += '6304';
  return p + crc16ccitt(p);
}
/** Parse + CRC-validate an EMVCo QRIS payload. Returns {error} or fields. */
function parseQrisPayload(str) {
  const s = String(str || '').trim();
  if (s.length < 40) return { error: 'short' };
  const fields = {};
  let i = 0;
  while (i + 4 <= s.length) {
    const id = s.slice(i, i + 2);
    const len = parseInt(s.slice(i + 2, i + 4), 10);
    if (!/^\d{2}$/.test(id) || Number.isNaN(len) || i + 4 + len > s.length) return { error: 'tlv' };
    fields[id] = s.slice(i + 4, i + 4 + len);
    i += 4 + len;
    if (id === '63') break;
  }
  if (i !== s.length || !fields['63']) return { error: 'tlv' };
  if (crc16ccitt(s.slice(0, -4)) !== fields['63'].toUpperCase()) return { error: 'crc' };
  if (fields['00'] !== '01' || fields['53'] !== '360' || fields['58'] !== 'ID' || !fields['59']) {
    return { error: 'notqris' };
  }
  const amount = fields['54'] ? Math.round(parseFloat(fields['54'])) : 0;
  const sub = (v) => {
    const out = {}; let j = 0; const str = String(v || '');
    while (j + 4 <= str.length) {
      const id = str.slice(j, j + 2), len = parseInt(str.slice(j + 2, j + 4), 10);
      if (!/^\d{2}$/.test(id) || Number.isNaN(len) || j + 4 + len > str.length) break;
      out[id] = str.slice(j + 4, j + 4 + len); j += 4 + len;
    }
    return out;
  };
  const mai = sub(fields['26']), add = sub(fields['62']);
  // Destination ChainlyBank account, newest format first, then the legacy
  // receive-QR formats (tag 62/01 "CB<acct>", tag 26/02 merchantId=<acct>).
  let destinationAccount = null, destinationToken = null;
  const m05 = /^CB:(\d{10})(?::([A-Za-z0-9]{8,32}))?$/.exec(add['05'] || '');
  const m01 = /^CB(\d{10})$/.exec(add['01'] || '');
  if (m05) { destinationAccount = m05[1]; destinationToken = m05[2] || null; }
  else if (m01) destinationAccount = m01[1];
  else if (/^\d{10}$/.test(mai['02'] || '')) destinationAccount = mai['02'];
  return {
    name: fields['59'], city: fields['60'] || '', amount: amount > 0 ? amount : 0,
    dynamic: fields['01'] === '12', mcc: fields['52'] || '', payload: s, fields,
    merchantId: mai['02'] || null, destinationAccount, destinationToken,
  };
}

// ---------- crypto (simulated prices) ----------
const USD_IDR = 16500;
const COINS = [
  { sym: 'BTC', name: 'Bitcoin', base: 1700000000, change24: 2.4 },
  { sym: 'ETH', name: 'Ethereum', base: 55000000, change24: 3.1 },
  { sym: 'SOL', name: 'Solana', base: 3500000, change24: -1.8 },
  { sym: 'USDT', name: 'Tether', base: 16500, change24: 0.1 },
  { sym: 'BNB', name: 'BNB', base: 11000000, change24: 1.2 },
  { sym: 'XRP', name: 'XRP', base: 35000, change24: -0.6 },
];
const CRYPTO_FEE_RATE = 0.001; // 0.1%
const CRYPTO_MIN_BUY = 10000;
/**
 * Simulated price: base price with a small deterministic wave that moves
 * every 3 seconds, so buy/sell round-trips see a realistic tiny drift.
 * NOT a market feed.
 */
function cryptoPrice(sym, now = Date.now()) {
  const coin = COINS.find((c) => c.sym === sym);
  if (!coin) return null;
  const bucket = Math.floor(now / 3000);
  const phase = COINS.indexOf(coin) * 1.7;
  const wave = Math.sin(bucket / 9 + phase) * 0.006 + Math.sin(bucket / 3.1 + phase * 2) * 0.002;
  const priceIdr = Math.round(coin.base * (1 + wave));
  return {
    sym: coin.sym, name: coin.name, priceIdr,
    priceUsd: Math.round((priceIdr / USD_IDR) * 10000) / 10000,
    change24h: Math.round((coin.change24 + wave * 100) * 100) / 100,
    simulated: true,
  };
}
const cryptoPrices = (now) => COINS.map((c) => cryptoPrice(c.sym, now));

module.exports = {
  normalizePhone, validPhone, simulatedNameFor,
  EWALLETS, EWALLET_MIN,
  OPERATORS, detectOperator, PULSA_PRODUCTS, DATA_PRODUCTS, ALL_PRODUCTS,
  crc16ccitt, buildQrisPayload, parseQrisPayload,
  COINS, USD_IDR, CRYPTO_FEE_RATE, CRYPTO_MIN_BUY, cryptoPrice, cryptoPrices,
};
