'use strict';
const crypto = require('node:crypto');

const SECRET = process.env.SESSION_SECRET || 'chainlybank-dev-secret-change-in-production';
const COOKIE = 'chainlybank_session';
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Hash a password or PIN with scrypt and a random salt: "saltHex:hashHex". */
function hashSecret(secret) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(secret), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifySecret(secret, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, expected] = stored.split(':');
  const actual = crypto.scryptSync(String(secret), salt, 64);
  const exp = Buffer.from(expected, 'hex');
  return actual.length === exp.length && crypto.timingSafeEqual(actual, exp);
}
const hashPassword = hashSecret;
const verifyPassword = verifySecret;
const hashPin = hashSecret;
const verifyPin = verifySecret;

/** Stateless HMAC-signed session cookie payload: base64url(json).base64url(sig). */
function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}
function unsign(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch { return null; }
}

function setSessionCookie(res, user) {
  const token = sign({ uid: user.id, role: user.role, exp: Date.now() + MAX_AGE_MS });
  res.setHeader('Set-Cookie',
    `${COOKIE}=${token}; HttpOnly; Path=/; Max-Age=${MAX_AGE_MS / 1000}; SameSite=Lax` +
    (process.env.NODE_ENV === 'production' ? '; Secure' : ''));
}
function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax`);
}
function readSession(req) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === COOKIE) return unsign(decodeURIComponent(rest.join('=')));
  }
  return null;
}

module.exports = {
  hashPassword, verifyPassword, hashPin, verifyPin,
  setSessionCookie, clearSessionCookie, readSession, COOKIE,
};
