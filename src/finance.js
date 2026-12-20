'use strict';
/** ChainlyBank finance: dashboard, goal savings, bills, split bill (simulated). */
const BILLERS = [
  { id: 'pln-token', name: 'PLN Token', fee: 2500, token: true },
  { id: 'pln', name: 'PLN Pascabayar', fee: 2500 },
  { id: 'pdam', name: 'PDAM', fee: 2500 },
  { id: 'internet', name: 'Internet / TV', fee: 2500 },
  { id: 'bpjs', name: 'BPJS Kesehatan', fee: 0 },
  { id: 'pajak', name: 'Pajak Kendaraan / PBB', fee: 5000 },
  { id: 'kartu-kredit', name: 'Kartu Kredit', fee: 0 },
  { id: 'pendidikan', name: 'Pendidikan', fee: 2500 },
];
const RANGES = {
  pln: [85000, 450000], pdam: [45000, 220000], internet: [199000, 549000],
  bpjs: [35000, 150000], pajak: [350000, 2400000],
  'kartu-kredit': [250000, 3500000], pendidikan: [500000, 4500000],
};
function hashStr(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h;
}
function billerById(id) { return BILLERS.find((b) => b.id === id) || null; }
function billLookupAmount(type, customerId) {
  const r = RANGES[type] || [50000, 300000];
  return Math.round((r[0] + (hashStr(type + customerId) % (r[1] - r[0]))) / 500) * 500;
}
function generatePlnToken(rng = Math.random) {
  let out = '';
  for (let i = 0; i < 20; i++) out += Math.floor(rng() * 10);
  return out.replace(/(.{4})/g, '$1 ').trim();
}
function splitEqual(total, count) {
  if (!Number.isInteger(total) || total <= 0 || !Number.isInteger(count) || count <= 0) return null;
  const each = Math.floor(total / count);
  const rest = total - each * count;
  return Array.from({ length: count }, (_, i) => each + (i < rest ? 1 : 0));
}
function splitManual(total, amounts) {
  if (!Array.isArray(amounts) || !amounts.length) return false;
  if (amounts.some((a) => !Number.isInteger(a) || a <= 0)) return false;
  return amounts.reduce((a, b) => a + b, 0) === total;
}
function goalProgress(balance, target) {
  if (!(target > 0)) return 0;
  return Math.min(100, Math.round((balance / target) * 100));
}
function nextAutodebetDate(freq, from = new Date()) {
  const d = new Date(from);
  if (freq === 'harian') d.setDate(d.getDate() + 1);
  else if (freq === 'mingguan') d.setDate(d.getDate() + 7);
  else if (freq === 'bulanan') d.setMonth(d.getMonth() + 1);
  else return null;
  return d.toISOString().slice(0, 10);
}
function summarizeCashflow(txs, now = new Date()) {
  let income = 0; let spending = 0;
  const byCategory = {};
  for (const tx of txs) {
    const d = new Date(tx.at || tx.created_at);
    if (d.getFullYear() !== now.getFullYear() || d.getMonth() !== now.getMonth()) continue;
    const amt = tx.amount;
    if (amt > 0) income += amt;
    else {
      spending += -amt;
      const cat = tx.category || 'Lainnya';
      byCategory[cat] = (byCategory[cat] || 0) - amt;
    }
  }
  return { income, spending, net: income - spending, byCategory };
}
module.exports = {
  BILLERS, billerById, billLookupAmount, generatePlnToken,
  splitEqual, splitManual, goalProgress, nextAutodebetDate, summarizeCashflow,
};
