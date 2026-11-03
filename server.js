'use strict';
/*
 * Toranit cable planner — self-hosted backend.
 * Stores the app's JSON documents in PostgreSQL, plan images on a volume,
 * and protects everything behind a password login (signed session cookie).
 *
 * CLI:
 *   node server.js adduser <email> <password|-> [name]   ('-' reads the password from stdin)
 *   node server.js passwd  <email> <new-password>
 *   node server.js deluser <email>
 *   node server.js users
 */
const express = require('express');
const { Pool } = require('pg');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const PORT = +process.env.PORT || 3000;
const SECRET = process.env.SESSION_SECRET || '';
const UPLOAD_DIR = process.env.UPLOAD_DIR || '/data/uploads';
const COOKIE_SECURE = String(process.env.COOKIE_SECURE || 'true') !== 'false';
const COOKIE = 'cp_session';
const SESSION_DAYS = 30;
const MAX_DOC_BYTES = 256 * 1024;
const PUBLIC_DIR = path.join(__dirname, 'public');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

/* ---------- database ---------- */
async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      pass_hash TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'admin';
    ALTER TABLE users ADD COLUMN IF NOT EXISTS perms JSONB NOT NULL DEFAULT '{}'::jsonb;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS disabled BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login TIMESTAMPTZ;
    CREATE TABLE IF NOT EXISTS docs (
      path TEXT PRIMARY KEY,
      collection TEXT NOT NULL,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_by INT
    );
    CREATE INDEX IF NOT EXISTS docs_collection_idx ON docs (collection);
    CREATE TABLE IF NOT EXISTS secrets (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS sumit_log (
      id SERIAL PRIMARY KEY,
      at TIMESTAMPTZ NOT NULL DEFAULT now(),
      user_id INT,
      endpoint TEXT NOT NULL,
      ok BOOLEAN NOT NULL,
      message TEXT,
      ref TEXT
    );
    CREATE TABLE IF NOT EXISTS uploads (
      id TEXT PRIMARY KEY,
      mime TEXT NOT NULL,
      size INT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_by INT
    );
  `);
}

/* ---------- passwords & sessions ---------- */
const SCRYPT = { N: 16384, r: 8, p: 1 };
function hashPw(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, 64, SCRYPT);
  return 'scrypt$' + salt.toString('base64') + '$' + h.toString('base64');
}
function checkPw(pw, stored) {
  const [kind, s, h] = String(stored).split('$');
  if (kind !== 'scrypt' || !s || !h) return false;
  const want = Buffer.from(h, 'base64');
  const got = crypto.scryptSync(pw, Buffer.from(s, 'base64'), 64, SCRYPT);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}
function sign(obj) {
  const body = Buffer.from(JSON.stringify(obj)).toString('base64url');
  const mac = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  return body + '.' + mac;
}
function verify(tok) {
  if (!tok || typeof tok !== 'string') return null;
  const [body, mac] = tok.split('.');
  if (!body || !mac) return null;
  const want = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  if (want.length !== mac.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(mac))) return null;
  try {
    const o = JSON.parse(Buffer.from(body, 'base64url').toString());
    return o && o.uid && o.exp > Date.now() ? o : null;
  } catch (e) { return null; }
}
function readCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach(part => {
    const i = part.indexOf('=');
    if (i > 0) { try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch (e) {} }
  });
  return out;
}
function cookieAttrs(maxAge) {
  return `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}` + (COOKIE_SECURE ? '; Secure' : '');
}

/* ---------- app ---------- */
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: blob:",
    "connect-src 'self' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://fonts.googleapis.com https://fonts.gstatic.com",
    "worker-src 'self' blob: https://cdn.jsdelivr.net https://cdnjs.cloudflare.com",
    "manifest-src 'self'",
    "frame-ancestors 'self'",
    "base-uri 'self'",
    "form-action 'self'"
  ].join('; '));
  next();
});

app.get('/healthz', async (req, res) => {
  try { await pool.query('SELECT 1'); res.json({ ok: true }); }
  catch (e) { res.status(503).json({ ok: false }); }
});

/* roles and permissions: 0 = none, 1 = view, 2 = edit */
const MODULES = { dashboard: 'דשבורד', customers: 'לקוחות', service: 'קריאות שירות', billing: 'גבייה ומסמכים', sales: 'מכירות מחשוב', finance: 'כספים (הוצאות, בנק, דוח)', projects: 'פרויקטים ומצלמות', devices: 'מחשבים (RMM)', calendar: 'יומן', pricelist: 'מחירון', settings: 'הגדרות', users: 'משתמשים והרשאות' };
const ROLES = {
  admin:      { label: 'מנהל מערכת', perms: { dashboard: 2, customers: 2, service: 2, billing: 2, sales: 2, finance: 2, projects: 2, devices: 2, calendar: 2, pricelist: 2, settings: 2, users: 2 } },
  manager:    { label: 'מנהל', perms: { dashboard: 2, customers: 2, service: 2, billing: 2, sales: 2, finance: 2, projects: 2, devices: 0, calendar: 2, pricelist: 2, settings: 2, users: 0 } },
  office:     { label: 'מנהל משרד', perms: { dashboard: 1, customers: 2, service: 2, billing: 2, sales: 2, finance: 1, projects: 1, devices: 0, calendar: 2, pricelist: 1, settings: 0, users: 0 } },
  accountant: { label: 'הנהלת חשבונות', perms: { dashboard: 1, customers: 1, service: 0, billing: 2, sales: 1, finance: 2, projects: 0, devices: 0, calendar: 1, pricelist: 1, settings: 0, users: 0 } },
  sales:      { label: 'מכירות', perms: { dashboard: 1, customers: 2, service: 1, billing: 1, sales: 2, finance: 0, projects: 2, devices: 0, calendar: 2, pricelist: 1, settings: 0, users: 0 } },
  technician: { label: 'טכנאי', perms: { dashboard: 1, customers: 1, service: 2, billing: 0, sales: 1, finance: 0, projects: 2, devices: 0, calendar: 2, pricelist: 1, settings: 0, users: 0 } },
  custom:     { label: 'מותאם אישית', perms: {} }
};
function effPerms(u) {
  const base = (ROLES[u.role] || ROLES.admin).perms, out = {};
  Object.keys(MODULES).forEach(k => { const v = u.role === 'custom' ? +((u.perms || {})[k] || 0) : +(base[k] || 0); out[k] = Math.max(0, Math.min(2, v)); });
  out.dashboard = Math.max(1, out.dashboard);
  return out;
}
const can = (req, mod, lvl) => !!(req.user && req.user.perm && (req.user.perm[mod] || 0) >= lvl);
const needAny = (mods, lvl) => (req, res, next) => mods.some(m => can(req, m, lvl)) ? next() : res.status(403).json({ code: 'permission_denied', message: 'אין לך הרשאה לפעולה הזו.' });
/* which module owns a stored path (data/users/team/...) */
function pathModule(p) {
  const m = /^data\/users\/[^/]+\/(?:root\/)?([^/]+)/.exec(String(p || '')); const c = m ? m[1] : '';
  if (/^(documents|maillog)$/.test(c)) return 'billing';
  if (/^(expenses|banktx|expinbox)$/.test(c)) return 'finance';
  if (/^(deals|assets|licenses|pimages|webitems)$/.test(c)) return 'sales';
  if (/^(customers)$/.test(c)) return 'customers';
  if (/^(tickets)$/.test(c)) return 'service';
  if (/^(projects|summaries)$/.test(c)) return 'projects';
  if (/^(calendar)$/.test(c)) return 'calendar';
  if (/^(pricelists|plitems|plinbox)$/.test(c)) return 'pricelist';
  if (/^(catalog)$/.test(c)) return 'catalog';
  if (/^(extkeys|plsources|sumitcustcfg)$/.test(c)) return 'settings';
  return 'shared';
}
const READ_OPEN = { customers: 1, service: 1, projects: 1, pricelist: 1, catalog: 1, shared: 1 };
function docAccess(req, p, write) {
  const mod = pathModule(p);
  if (mod === 'catalog') return write ? (can(req, 'pricelist', 2) || can(req, 'settings', 2) || can(req, 'billing', 2) || can(req, 'projects', 2)) : true;
  if (mod === 'shared') return write ? Object.keys(MODULES).some(k => k !== 'users' && k !== 'dashboard' && can(req, k, 2)) : true;
  if (write) return can(req, mod, 2) || (mod === 'customers' && ['billing', 'service', 'sales', 'projects'].some(k => can(req, k, 2))) || (mod === 'billing' && ['service', 'sales', 'projects'].some(k => can(req, k, 2)));
  return READ_OPEN[mod] ? true : can(req, mod, 1);
}
const denied = res => res.status(403).json({ code: 'permission_denied', message: 'אין לך הרשאה לפעולה הזו.' });

/* auth helpers */
async function auth(req, res, next) {
  const s = verify(readCookies(req)[COOKIE]);
  if (!s) return res.status(401).json({ code: 'unauthenticated', message: 'login required' });
  try {
    const r = await pool.query('SELECT id, email, name, role, perms, disabled FROM users WHERE id = $1', [s.uid]);
    if (!r.rows[0] || r.rows[0].disabled) return res.status(401).json({ code: 'unauthenticated', message: 'login required' });
    req.user = r.rows[0]; req.user.perm = effPerms(req.user);
    const rule = ROUTE_RULES.find(x => (x[0] === '*' || x[0] === req.method) && x[1].test(req.path));
    if (rule && !rule[2].some(m => can(req, m, rule[3]))) return denied(res);
    next();
  } catch (e) { next(e); }
}
/* Custom header check: cross-site pages cannot send it without a CORS preflight, which we never allow. */
function csrf(req, res, next) {
  if (req.get('X-CP') !== '1') return res.status(403).json({ code: 'invalid_argument', message: 'missing header' });
  next();
}

/* login rate limit: 10 failed attempts per IP per 15 minutes */
const attempts = new Map();
function limited(ip) {
  const now = Date.now(), a = attempts.get(ip);
  if (!a || now - a.t > 15 * 60e3) return false;
  return a.n >= 10;
}
function failed(ip) {
  const now = Date.now(), a = attempts.get(ip);
  if (!a || now - a.t > 15 * 60e3) attempts.set(ip, { n: 1, t: now }); else a.n++;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of attempts) if (now - v.t > 15 * 60e3) attempts.delete(k); }, 60e3).unref();

app.post('/api/login', express.json({ limit: '10kb' }), csrf, async (req, res, next) => {
  try {
    const ip = req.ip || '';
    if (limited(ip)) return res.status(429).json({ code: 'rate_limited', message: 'יותר מדי ניסיונות. נסה שוב בעוד רבע שעה.' });
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    const password = String((req.body && req.body.password) || '');
    const r = await pool.query('SELECT id, pass_hash, disabled FROM users WHERE email = $1', [email]);
    const u = r.rows[0];
    if (!u || !checkPw(password, u.pass_hash)) { failed(ip); return res.status(401).json({ code: 'bad_login', message: 'אימייל או סיסמה שגויים.' }); }
    if (u.disabled) return res.status(403).json({ code: 'disabled', message: 'המשתמש הזה הושבת. פנה למנהל המערכת.' });
    pool.query('UPDATE users SET last_login = now() WHERE id = $1', [u.id]).catch(() => {});
    attempts.delete(ip);
    const exp = Date.now() + SESSION_DAYS * 864e5;
    res.setHeader('Set-Cookie', `${COOKIE}=${sign({ uid: u.id, exp })}; ${cookieAttrs(SESSION_DAYS * 86400)}`);
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.post('/api/logout', csrf, (req, res) => {
  res.setHeader('Set-Cookie', `${COOKIE}=; ${cookieAttrs(0)}`);
  res.json({ ok: true });
});
app.get('/api/me', auth, (req, res) => res.json({ id: req.user.id, email: req.user.email, name: req.user.name, role: req.user.role, roleLabel: (ROLES[req.user.role] || {}).label || '', perms: req.user.perm }));
/* per-route permissions (checked inside auth, before any body is read) */
const ROUTE_RULES = [
  ['*', /^\/api\/users/, ['users'], 1],
  ['GET', /^\/api\/(devices|enrollkeys|scripts)/, ['devices'], 1], ['DELETE', /^\/api\/(devices|enrollkeys|scripts)/, ['devices'], 2],
  ['POST', /^\/api\/(devices|enrollkeys|scripts)/, ['devices'], 2], ['PUT', /^\/api\/devices/, ['devices'], 2],
  ['GET', /^\/api\/rmm\//, ['devices'], 1], ['PUT', /^\/api\/rmm\//, ['devices'], 2], ['POST', /^\/api\/rmm\//, ['devices'], 2],
  ['PUT', /^\/api\/sumit\/credentials/, ['settings'], 2], ['POST', /^\/api\/sumit\/test/, ['settings'], 2],
  ['POST', /^\/api\/sumit\/customer/, ['customers', 'billing', 'sales', 'service', 'projects'], 2],
  ['POST', /^\/api\/sumit\/document/, ['billing', 'sales', 'service', 'projects'], 2],
  ['POST', /^\/api\/sumit\/sync$/, ['billing'], 2], ['POST', /^\/api\/sumit\/synccustomers/, ['customers'], 2], ['GET', /^\/api\/sumit\/custfolders/, ['customers'], 2],
  ['*', /^\/api\/extkeys/, ['settings'], 2], ['*', /^\/api\/plsources/, ['pricelist', 'settings'], 2],
  ['PUT', /^\/api\/mail\/settings/, ['settings'], 2], ['POST', /^\/api\/mail\/test/, ['settings'], 2], ['PUT', /^\/api\/ai\/settings/, ['settings'], 2],
  ['POST', /^\/api\/mail\/send/, ['billing'], 2], ['POST', /^\/api\/mail\/poll/, ['finance'], 2],
  ['POST', /^\/api\/expupload/, ['finance'], 2], ['PUT', /^\/api\/wa\/settings/, ['settings'], 2], ['POST', /^\/api\/wa\/test/, ['settings'], 2], ['POST', /^\/api\/ai\/receipt/, ['finance'], 2],
  ['POST', /^\/api\/productimage/, ['sales', 'pricelist'], 2], ['POST', /^\/api\/fetchproduct/, ['sales', 'pricelist'], 2],
  ['POST', /^\/api\/uploads/, ['projects', 'service', 'sales', 'pricelist', 'finance'], 2]
];
/* user management (admin) */
const pubUser = u => ({ id: u.id, email: u.email, name: u.name, role: u.role, roleLabel: (ROLES[u.role] || {}).label || u.role, perms: u.role === 'custom' ? u.perms : (ROLES[u.role] || ROLES.admin).perms, disabled: u.disabled, lastLogin: u.last_login, created: u.created_at });
async function adminsLeft(exceptId) { const r = await pool.query("SELECT count(*)::int AS n FROM users WHERE role = 'admin' AND NOT disabled AND id <> $1", [exceptId || 0]); return r.rows[0].n; }
app.get('/api/users', auth, async (req, res, next) => {
  try { const r = await pool.query('SELECT id, email, name, role, perms, disabled, last_login, created_at FROM users ORDER BY id');
    res.json({ users: r.rows.map(pubUser), roles: Object.fromEntries(Object.entries(ROLES).map(([k, v]) => [k, { label: v.label, perms: v.perms }])), modules: MODULES, me: req.user.id });
  } catch (e) { next(e); }
});
const cleanPerms = p => { const o = {}; Object.keys(MODULES).forEach(k => { o[k] = Math.max(0, Math.min(2, Math.round(+((p || {})[k] || 0)))); }); return o; };
app.post('/api/users', auth, csrf, express.json({ limit: '8kb' }), async (req, res, next) => {
  try {
    if (!can(req, 'users', 2)) return denied(res);
    const b = req.body || {}, email = str(b.email, 120).toLowerCase(), pw = String(b.password || ''), role = ROLES[b.role] ? b.role : 'technician';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return bad(res, 'כתובת מייל לא תקינה');
    if (pw.length < 8) return bad(res, 'סיסמה של 8 תווים לפחות');
    const ex = await pool.query('SELECT 1 FROM users WHERE email = $1', [email]); if (ex.rows[0]) return bad(res, 'כבר קיים משתמש עם המייל הזה');
    const r = await pool.query('INSERT INTO users (email, pass_hash, name, role, perms) VALUES ($1, $2, $3, $4, $5::jsonb) RETURNING id, email, name, role, perms, disabled, last_login, created_at', [email, hashPw(pw), str(b.name, 80), role, JSON.stringify(cleanPerms(b.perms))]);
    res.json(pubUser(r.rows[0]));
  } catch (e) { next(e); }
});
app.put('/api/users/:id', auth, csrf, express.json({ limit: '8kb' }), async (req, res, next) => {
  try {
    if (!can(req, 'users', 2)) return denied(res);
    const id = +req.params.id, b = req.body || {}, cur = (await pool.query('SELECT * FROM users WHERE id = $1', [id])).rows[0];
    if (!cur) return res.status(404).json({ code: 'not_found', message: 'המשתמש לא נמצא' });
    const role = b.role && ROLES[b.role] ? b.role : cur.role, disabled = b.disabled == null ? cur.disabled : !!b.disabled;
    if (cur.role === 'admin' && !cur.disabled && (role !== 'admin' || disabled) && await adminsLeft(id) === 0) return bad(res, 'חייב להישאר לפחות מנהל מערכת פעיל אחד');
    if (id === req.user.id && disabled) return bad(res, 'אי אפשר להשבית את המשתמש שלך');
    const email = b.email ? str(b.email, 120).toLowerCase() : cur.email;
    if (email !== cur.email) { if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return bad(res, 'כתובת מייל לא תקינה'); const ex = await pool.query('SELECT 1 FROM users WHERE email = $1 AND id <> $2', [email, id]); if (ex.rows[0]) return bad(res, 'כבר קיים משתמש עם המייל הזה'); }
    let hash = cur.pass_hash; if (b.password) { if (String(b.password).length < 8) return bad(res, 'סיסמה של 8 תווים לפחות'); hash = hashPw(String(b.password)); }
    const r = await pool.query('UPDATE users SET email = $2, name = $3, role = $4, perms = $5::jsonb, disabled = $6, pass_hash = $7 WHERE id = $1 RETURNING id, email, name, role, perms, disabled, last_login, created_at',
      [id, email, b.name != null ? str(b.name, 80) : cur.name, role, JSON.stringify(b.perms ? cleanPerms(b.perms) : cur.perms), disabled, hash]);
    res.json(pubUser(r.rows[0]));
  } catch (e) { next(e); }
});
app.post('/api/me/password', auth, csrf, express.json({ limit: '4kb' }), async (req, res, next) => {
  try { const b = req.body || {}, cur = (await pool.query('SELECT pass_hash FROM users WHERE id = $1', [req.user.id])).rows[0];
    if (!checkPw(String(b.current || ''), cur.pass_hash)) return bad(res, 'הסיסמה הנוכחית שגויה');
    if (String(b.password || '').length < 8) return bad(res, 'סיסמה של 8 תווים לפחות');
    await pool.query('UPDATE users SET pass_hash = $2 WHERE id = $1', [req.user.id, hashPw(String(b.password))]); res.json({ ok: true });
  } catch (e) { next(e); }
});

/* ---------- document store (mirrors the app's db API) ---------- */
const SEG = /^[A-Za-z0-9_\-.~:@+]{1,200}$/;
function parsePath(p, wantDoc) {
  if (typeof p !== 'string' || p.length > 1000) return null;
  const segs = p.split('/');
  if (segs.length > 16 || !segs.every(s => SEG.test(s) && s !== '.' && s !== '..')) return null;
  if (wantDoc !== (segs.length % 2 === 0)) return null;
  return { path: p, collection: segs.slice(0, -1).join('/'), id: segs[segs.length - 1] };
}
const bad = (res, msg) => res.status(400).json({ code: 'invalid_argument', message: msg });
const jsonBody = express.json({ limit: '600kb' });

app.get('/api/doc', auth, async (req, res, next) => {
  try {
    const p = parsePath(req.query.path, true); if (!p) return bad(res, 'bad path');
    if (!docAccess(req, p.path, false)) return denied(res);
    const r = await pool.query('SELECT data FROM docs WHERE path = $1', [p.path]);
    res.json({ exists: !!r.rows[0], data: r.rows[0] ? r.rows[0].data : null });
  } catch (e) { next(e); }
});
app.put('/api/doc', auth, csrf, jsonBody, async (req, res, next) => {
  try {
    const p = parsePath(req.body && req.body.path, true); if (!p) return bad(res, 'bad path');
    if (!docAccess(req, p.path, true)) return denied(res);
    if (pathModule(p.path) === 'billing' && !can(req, 'billing', 2) && (await pool.query('SELECT 1 FROM docs WHERE path = $1', [p.path])).rows[0]) return denied(res);
    const data = req.body.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return bad(res, 'body must be an object');
    const txt = JSON.stringify(data);
    if (Buffer.byteLength(txt) > MAX_DOC_BYTES) return bad(res, 'document too large');
    await pool.query(
      `INSERT INTO docs (path, collection, data, updated_at, updated_by) VALUES ($1, $2, $3::jsonb, now(), $4)
       ON CONFLICT (path) DO UPDATE SET data = EXCLUDED.data, updated_at = now(), updated_by = EXCLUDED.updated_by`,
      [p.path, p.collection, txt, req.user.id]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.patch('/api/doc', auth, csrf, jsonBody, async (req, res, next) => {
  try {
    const p = parsePath(req.body && req.body.path, true); if (!p) return bad(res, 'bad path');
    if (!docAccess(req, p.path, true) || (pathModule(p.path) === 'billing' && !can(req, 'billing', 2))) return denied(res);
    const data = req.body.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return bad(res, 'body must be an object');
    const r = await pool.query(
      'UPDATE docs SET data = data || $2::jsonb, updated_at = now(), updated_by = $3 WHERE path = $1',
      [p.path, JSON.stringify(data), req.user.id]);
    if (!r.rowCount) return bad(res, 'document does not exist');
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.delete('/api/doc', auth, csrf, async (req, res, next) => {
  try {
    const p = parsePath(req.query.path, true); if (!p) return bad(res, 'bad path');
    if (!docAccess(req, p.path, true) || (pathModule(p.path) === 'billing' && !can(req, 'billing', 2))) return denied(res);
    await pool.query('DELETE FROM docs WHERE path = $1', [p.path]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.get('/api/collection', auth, async (req, res, next) => {
  try {
    const p = parsePath(req.query.path, false); if (!p) return bad(res, 'bad path');
    if (!docAccess(req, p.path + '/x', false)) return denied(res);
    const r = await pool.query('SELECT path, data FROM docs WHERE collection = $1 ORDER BY path LIMIT 5000', [p.path]);
    res.json({ docs: r.rows.map(x => ({ id: x.path.split('/').pop(), data: x.data })) });
  } catch (e) { next(e); }
});

/* ---------- plan images ---------- */
const IMG_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
app.post('/api/uploads', auth, csrf, express.raw({ type: IMG_TYPES, limit: '20mb' }), async (req, res, next) => {
  try {
    const mime = String(req.get('Content-Type') || '').split(';')[0].trim();
    if (!IMG_TYPES.includes(mime) || !Buffer.isBuffer(req.body) || !req.body.length) return bad(res, 'image required');
    const id = crypto.randomBytes(16).toString('hex');
    await fs.promises.writeFile(path.join(UPLOAD_DIR, id), req.body, { flag: 'wx' });
    await pool.query('INSERT INTO uploads (id, mime, size, created_by) VALUES ($1, $2, $3, $4)', [id, mime, req.body.length, req.user.id]);
    res.json({ id });
  } catch (e) { next(e); }
});
app.get('/_blob/:id', auth, async (req, res, next) => {
  try {
    const id = req.params.id;
    if (!/^[a-f0-9]{32}$/.test(id)) return res.status(404).end();
    const r = await pool.query('SELECT mime FROM uploads WHERE id = $1', [id]);
    if (!r.rows[0]) return res.status(404).end();
    res.setHeader('Content-Type', r.rows[0].mime);
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.sendFile(path.join(UPLOAD_DIR, id));
  } catch (e) { next(e); }
});

/* ---------- public share links for documents (sent to customers by WhatsApp) ---------- */
const SHARE_COL = 'data/users/team/shares';
app.post('/api/share', auth, csrf, express.raw({ type: () => true, limit: '25mb' }), async (req, res, next) => {
  try {
    if (!['billing', 'sales', 'service', 'projects'].some(m => can(req, m, 2))) return denied(res);
    if (!Buffer.isBuffer(req.body) || req.body.length < 100) return bad(res, 'הקובץ ריק');
    const mime = sniffMime(req.body); if (!EXP_TYPES[mime]) return bad(res, 'אפשר לשתף PDF או תמונה');
    const blobId = await storeExpenseFile(req.body, mime, req.user.id);
    const token = crypto.randomBytes(18).toString('base64url');
    const days = Math.min(365, Math.max(1, Math.round(+req.query.days || 60)));
    const data = { token, blobId, mime, title: str(req.query.title, 160) || 'מסמך', customerId: str(req.query.customer, 40) || null, kind: str(req.query.kind, 30) || '', created: Date.now(), expires: Date.now() + days * 864e5, by: req.user.id, views: 0 };
    await writeDoc(SHARE_COL + '/' + token, data, req.user.id);
    const base = (req.get('x-forwarded-proto') || req.protocol) + '://' + req.get('host');
    res.json({ token, url: base + '/s/' + token, expires: data.expires });
  } catch (e) { next(e); }
});
app.delete('/api/share/:token', auth, csrf, async (req, res, next) => {
  try { if (!/^[A-Za-z0-9_-]{20,40}$/.test(req.params.token)) return bad(res, 'bad token');
    const r = await pool.query('SELECT data FROM docs WHERE path = $1', [SHARE_COL + '/' + req.params.token]); const d = r.rows[0] && r.rows[0].data;
    if (!d) return res.json({ ok: true });
    if (d.by !== req.user.id && !can(req, 'billing', 2) && !can(req, 'settings', 2)) return denied(res);
    d.expires = Date.now() - 1; d.revoked = Date.now(); await writeDoc(SHARE_COL + '/' + d.token, d, req.user.id); res.json({ ok: true });
  } catch (e) { next(e); }
});
const shareHits = new Map();
app.get('/s/:token', async (req, res, next) => {
  try {
    const ip = req.ip || 'x', now = Date.now(), h = (shareHits.get(ip) || []).filter(t => now - t < 60e3); h.push(now); shareHits.set(ip, h);
    if (h.length > 30) return res.status(429).send('Too many requests');
    const gone = msg => res.status(404).type('html').send('<!doctype html><html lang="he" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>המסמך לא זמין</title><body style="font-family:Arial,sans-serif;text-align:center;padding:40px;color:#272336"><h2>המסמך לא זמין</h2><p>' + msg + '</p></body></html>');
    if (!/^[A-Za-z0-9_-]{20,40}$/.test(req.params.token)) return gone('הקישור לא תקין.');
    const r = await pool.query('SELECT data FROM docs WHERE path = $1', [SHARE_COL + '/' + req.params.token]); const d = r.rows[0] && r.rows[0].data;
    if (!d) return gone('הקישור לא תקין.');
    if (d.expires < now) return gone('תוקף הקישור פג. פנה לשולח לקבלת קישור חדש.');
    const file = path.join(UPLOAD_DIR, d.blobId);
    d.views = (d.views || 0) + 1; d.lastView = now; pool.query('UPDATE docs SET data = $2::jsonb WHERE path = $1', [SHARE_COL + '/' + d.token, JSON.stringify(d)]).catch(() => {});
    const ext = d.mime === 'application/pdf' ? '.pdf' : '.' + (EXP_TYPES[d.mime] || 'bin');
    res.set({ 'Content-Type': d.mime, 'Content-Disposition': "inline; filename*=UTF-8''" + encodeURIComponent(String(d.title).replace(/[\\/:*?"<>|]/g, '_') + (String(d.title).toLowerCase().endsWith(ext) ? '' : ext)),
      'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' });
    fs.createReadStream(file).on('error', () => gone('הקובץ לא נמצא.')).pipe(res);
  } catch (e) { next(e); }
});

/* ---------- price-list inbox (Chrome extension uploads files with an extension key) ---------- */
const EXT_COL = 'data/users/team/extkeys';
const sha256 = s => crypto.createHash('sha256').update(String(s)).digest('hex');
app.get('/api/extkeys', auth, async (req, res, next) => {
  try { const r = await pool.query('SELECT data FROM docs WHERE collection = $1', [EXT_COL]); res.json(r.rows.map(x => ({ id: x.data.id, label: x.data.label, created: x.data.created, lastUsed: x.data.lastUsed || null }))); } catch (e) { next(e); }
});
app.post('/api/extkeys', auth, csrf, express.json({ limit: '4kb' }), async (req, res, next) => {
  try {
    const id = crypto.randomBytes(8).toString('hex'), key = 'tk_' + crypto.randomBytes(24).toString('hex');
    const data = { id, hash: sha256(key), label: str(req.body && req.body.label, 60) || 'תוסף כרום', created: Date.now(), by: req.user.id };
    await pool.query(`INSERT INTO docs (path, collection, data, updated_at, updated_by) VALUES ($1, $2, $3::jsonb, now(), $4)`, [EXT_COL + '/' + id, EXT_COL, JSON.stringify(data), req.user.id]);
    res.json({ id, key, label: data.label });
  } catch (e) { next(e); }
});
app.delete('/api/extkeys/:id', auth, csrf, async (req, res, next) => {
  try { if (!/^[a-f0-9]{16}$/.test(req.params.id)) return bad(res, 'bad id'); await pool.query('DELETE FROM docs WHERE path = $1', [EXT_COL + '/' + req.params.id]); res.json({ ok: true }); } catch (e) { next(e); }
});
const extHits = new Map();
async function extAuth(req, res, next) {
  const m = /^Bearer\s+(tk_[a-f0-9]{48})$/.exec(String(req.get('Authorization') || ''));
  const ip = req.ip || 'x', now = Date.now(), h = (extHits.get(ip) || []).filter(t => now - t < 60e3); h.push(now); extHits.set(ip, h);
  if (h.length > 60) return res.status(429).json({ code: 'rate_limited', message: 'too many requests' });
  if (!m) return res.status(401).json({ code: 'unauthenticated', message: 'מפתח תוסף חסר או שגוי' });
  try {
    const r = await pool.query("SELECT path, data FROM docs WHERE collection = $1 AND data->>'hash' = $2", [EXT_COL, sha256(m[1])]);
    if (!r.rows[0]) return res.status(401).json({ code: 'unauthenticated', message: 'המפתח בוטל או לא קיים. צור מפתח חדש במסך מחירון.' });
    const d = r.rows[0].data; d.lastUsed = Date.now();
    await pool.query('UPDATE docs SET data = $2::jsonb WHERE path = $1', [r.rows[0].path, JSON.stringify(d)]);
    req.extKey = d; next();
  } catch (e) { next(e); }
}
app.get('/api/ext/ping', extAuth, (req, res) => res.json({ ok: true, label: req.extKey.label }));
/* receipts from a phone (iPhone Shortcut "Share -> Toranit receipt"), authenticated with an extension key */
app.post('/api/receipt', extAuth, express.raw({ type: () => true, limit: '20mb' }), async (req, res, next) => {
  try {
    if (!Buffer.isBuffer(req.body) || req.body.length < 100) return bad(res, 'הקובץ ריק');
    const mime = sniffMime(req.body);
    if (!EXP_TYPES[mime]) return bad(res, 'אפשר לשלוח PDF או תמונה (jpg, png). באייפון, הוסף לקיצור הדרך פעולת "המר תמונה" ל-JPEG.');
    const dec = v => { try { return decodeURIComponent(String(v || '')); } catch (e) { return String(v || ''); } };
    const blobId = await storeExpenseFile(req.body, mime, null);
    const r = await autoExpense({ buf: req.body, mime, blobId, fileName: dec(req.get('X-Filename')).slice(0, 160) || ('receipt.' + EXP_TYPES[mime]), from: req.extKey.label, subject: dec(req.get('X-Note')).slice(0, 200), source: 'phone' });
    const x = r.expense, m = v => '₪' + (Math.round((+v || 0) * 100) / 100).toLocaleString('en-US');
    res.json({ ok: true, duplicate: !!r.duplicate, message: r.duplicate ? 'הקבלה הזו כבר רשומה: ' + (x.vendor || '') + ' ' + m(x.total) : '✓ נרשמה הוצאה: ' + (x.vendor || 'ספק לא זוהה') + ' · ' + m(x.total) + ' · ' + x.category + (x.needsReview ? ' (לבדיקה: ' + x.reviewReason + ')' : '') });
  } catch (e) { next(e); }
});
/* a share that reached the server (service worker not active yet): send the user back with a hint */
app.post('/share-receipt', (req, res) => res.redirect(303, '/?share=retry'));
/* the extension's "add to Toranit" button on supplier product pages */
const WEB_COL = 'data/users/team/root/webitems', DEAL_COL = 'data/users/team/root/deals';
app.get('/api/ext/deals', extAuth, async (req, res, next) => {
  try {
    const [d, c] = await Promise.all([pool.query('SELECT data FROM docs WHERE collection = $1', [DEAL_COL]), pool.query('SELECT data FROM docs WHERE collection = $1', [ROOT + '/customers'])]);
    const names = {}; c.rows.forEach(r => { names[r.data.id] = r.data.name; });
    res.json(d.rows.map(r => r.data).filter(x => ['draft', 'quote', 'approved'].includes(x.stage)).sort((a, b) => (b.updated || 0) - (a.updated || 0)).slice(0, 30)
      .map(x => ({ id: x.id, number: x.number, title: x.title || '', customer: names[x.customerId] || '', lines: (x.lines || []).length })));
  } catch (e) { next(e); }
});
app.post('/api/ext/product', extAuth, express.json({ limit: '64kb' }), async (req, res, next) => {
  try {
    const b = req.body || {};
    const name = str(b.name, 200), supplier = str(b.supplier, 60), mpn = str(b.mpn, 60).replace(/\s+/g, ''), sku = str(b.sku, 60);
    const price = Number(b.price); const qty = Math.max(1, Math.min(999, Math.round(+b.qty || 1)));
    if (!name || !supplier) return bad(res, 'חסר שם מוצר או ספק');
    if (!(price > 0) || price > 1e6) return bad(res, 'המחיר לא תקין');
    const key = (mpn || sku || name).toUpperCase().replace(/\s+/g, '');
    const id = sha256('web:' + supplier + ':' + key).slice(0, 24);
    const old = (await pool.query('SELECT data FROM docs WHERE path = $1', [WEB_COL + '/' + id])).rows[0];
    const item = Object.assign(old ? old.data : { id, created: Date.now() }, { s: sku || mpn, code: sku, mp: mpn, n: name, p: Math.round(price * 100) / 100, b: str(b.brand, 40), c: 'other', q: str(b.stock, 40), sup: supplier, url: str(b.url, 400), at: Date.now(),
      d: Array.isArray(b.specs) ? b.specs.slice(0, 16).map(x => [str(x && x[0], 30), str(x && x[1], 160)]).filter(x => x[0] && x[1]) : [] });
    await writeDoc(WEB_COL + '/' + id, item, null);
    let image = null;
    if (b.image && (/^https:\/\//i.test(String(b.image)) || (process.env.PLSOURCE_ALLOW_HTTP === 'true' && /^http:\/\//i.test(String(b.image))))) {
      const has = (await pool.query("SELECT 1 FROM docs WHERE path = $1 AND data->>'status' = 'ok'", [PIMG_COL + '/' + pimgId(key)])).rows[0];
      if (!has) { try { const blobId = await saveImageFrom(String(b.image), null); image = await putPimg(key, { status: 'ok', src: '/_blob/' + blobId, source: 'supplier' }, null); } catch (e) { image = { status: 'error', reason: e.message }; } }
    }
    let deal = null;
    if (b.dealId) {
      if (!/^[A-Za-z0-9_-]{4,40}$/.test(String(b.dealId))) return bad(res, 'bad deal');
      const r = await pool.query('SELECT data FROM docs WHERE path = $1', [DEAL_COL + '/' + b.dealId]);
      if (!r.rows[0]) return bad(res, 'ההזמנה לא נמצאה');
      const d = r.rows[0].data; d.lines = d.lines || [];
      const ex = d.lines.find(l => l.key === key && l.sup === supplier);
      if (ex) ex.qty = (+ex.qty || 0) + qty;
      else d.lines.push({ id: 'ln' + crypto.randomBytes(5).toString('hex'), key, name, sku: sku || mpn, mp: mpn, sup: supplier, cat: null, cost: item.p, price: null, qty, warr: null, fromWeb: true });
      d.updated = Date.now(); await writeDoc(DEAL_COL + '/' + d.id, d, null);
      deal = { id: d.id, number: d.number };
    }
    res.json({ ok: true, added: !old, key, image: image && image.status, deal });
  } catch (e) { next(e); }
});
const INBOX_EXT = /\.(xlsx|xlsm|xlsb|xls|ods|csv|tsv|pdf|docx|txt)$/i;
app.post('/api/inbox', extAuth, express.raw({ type: () => true, limit: '40mb' }), async (req, res, next) => {
  try {
    const dec = v => { try { return decodeURIComponent(String(v || '')); } catch (e) { return String(v || ''); } };
    const fileName = dec(req.get('X-Filename')).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 160), supplier = dec(req.get('X-Supplier')).slice(0, 60), sourceUrl = dec(req.get('X-Source-Url')).slice(0, 300);
    if (!INBOX_EXT.test(fileName)) return bad(res, 'סוג קובץ לא נתמך: ' + fileName);
    if (!Buffer.isBuffer(req.body) || req.body.length < 20) return bad(res, 'הקובץ ריק');
    const head = req.body.slice(0, 200).toString('latin1').toLowerCase();
    if (/<html|<!doctype/.test(head)) return bad(res, 'התקבל דף אינטרנט ולא קובץ. כנראה שהחיבור לפורטל של הספק פג. התחבר מחדש ונסה שוב.');
    const blobId = crypto.randomBytes(16).toString('hex');
    await fs.promises.writeFile(path.join(UPLOAD_DIR, blobId), req.body, { flag: 'wx' });
    await pool.query('INSERT INTO uploads (id, mime, size, created_by) VALUES ($1, $2, $3, $4)', [blobId, 'application/octet-stream', req.body.length, null]);
    const id = 'in' + crypto.randomBytes(6).toString('hex');
    const data = { id, blobId, supplier, fileName, size: req.body.length, at: Date.now(), status: 'new', source: 'extension', sourceUrl, key: req.extKey.label };
    await pool.query(`INSERT INTO docs (path, collection, data, updated_at) VALUES ($1, $2, $3::jsonb, now())`, ['data/users/team/root/plinbox/' + id, 'data/users/team/root/plinbox', JSON.stringify(data)]);
    res.json({ ok: true, id });
  } catch (e) { next(e); }
});

/* ---------- price-list sources: a fixed download link per supplier, fetched every morning ---------- */
const SRC_COL = 'data/users/team/plsources', INBOX_COL = 'data/users/team/root/plinbox';
const dnsLookup = require('dns').promises.lookup;
const isPrivateIp = ip => /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip) || /^(::1|::|fc|fd|fe80:)/i.test(ip) || ip === '::ffff:127.0.0.1';
async function checkPublicUrl(raw) {
  let u; try { u = new URL(String(raw || '').trim()); } catch (e) { throw new SumitError('הקישור לא תקין'); }
  const allowHttp = process.env.PLSOURCE_ALLOW_HTTP === 'true';
  if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) throw new SumitError('אפשר רק קישור https');
  if (process.env.PLSOURCE_ALLOW_PRIVATE !== 'true') {
    if (/^(localhost|.*\.local|.*\.internal)$/i.test(u.hostname)) throw new SumitError('כתובת פנימית לא מותרת');
    const addrs = await dnsLookup(u.hostname, { all: true }).catch(() => { throw new SumitError('הכתובת לא נמצאה'); });
    if (addrs.some(a => isPrivateIp(a.address))) throw new SumitError('כתובת פנימית לא מותרת');
  }
  return u;
}
const israelHour = () => +new Date().toLocaleString('en-US', { timeZone: 'Asia/Jerusalem', hour: 'numeric', hour12: false }) % 24;
const israelDay = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
async function runSource(src) {
  const started = Date.now();
  try {
    const u = await checkPublicUrl(src.url);
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 90e3);
    let r; try { r = await fetch(u.toString(), { signal: ctl.signal, redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (Toranit CRM price list)' } }); } finally { clearTimeout(t); }
    if (!r.ok) throw new Error('הספק החזיר שגיאה ' + r.status);
    if (r.url && r.url !== u.toString()) await checkPublicUrl(r.url);
    const len = +(r.headers.get('content-length') || 0); if (len > 40e6) throw new Error('הקובץ גדול מדי');
    const buf = Buffer.from(await r.arrayBuffer()); if (buf.length > 40e6) throw new Error('הקובץ גדול מדי');
    if (buf.length < 20) throw new Error('הקובץ ריק');
    const head = buf.slice(0, 300).toString('latin1').toLowerCase();
    if (/<html|<!doctype/.test(head)) throw new Error('התקבל דף אינטרנט ולא קובץ. ייתכן שהקישור דורש עכשיו כניסה לפורטל.');
    const hash = sha256(buf.toString('base64'));
    if (hash === src.lastHash) { Object.assign(src, { lastRun: Date.now(), lastDay: israelDay(), lastStatus: 'unchanged', lastError: '' }); }
    else {
      const cd = r.headers.get('content-disposition') || '';
      let fileName = ''; const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd); if (m) { try { fileName = decodeURIComponent(m[1]); } catch (e) { fileName = m[1]; } }
      if (!fileName) fileName = decodeURIComponent(u.pathname.split('/').pop() || 'pricelist.xlsx');
      if (!INBOX_EXT.test(fileName)) fileName += /^PK/.test(buf.slice(0, 2).toString('latin1')) ? '.xlsx' : /^%PDF/.test(head) ? '.pdf' : '.csv';
      fileName = fileName.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 160);
      const blobId = crypto.randomBytes(16).toString('hex');
      await fs.promises.writeFile(path.join(UPLOAD_DIR, blobId), buf, { flag: 'wx' });
      await pool.query('INSERT INTO uploads (id, mime, size, created_by) VALUES ($1, $2, $3, $4)', [blobId, 'application/octet-stream', buf.length, null]);
      const id = 'in' + crypto.randomBytes(6).toString('hex');
      const data = { id, blobId, supplier: src.supplier, fileName, size: buf.length, at: Date.now(), status: 'new', source: 'url', sourceId: src.id };
      await pool.query('INSERT INTO docs (path, collection, data, updated_at) VALUES ($1, $2, $3::jsonb, now())', [INBOX_COL + '/' + id, INBOX_COL, JSON.stringify(data)]);
      Object.assign(src, { lastRun: Date.now(), lastDay: israelDay(), lastStatus: 'new', lastError: '', lastHash: hash, lastSize: buf.length });
    }
  } catch (e) {
    Object.assign(src, { lastRun: Date.now(), lastDay: israelDay(), lastStatus: 'error', lastError: (e && e.name === 'AbortError') ? 'הספק לא ענה בזמן' : String((e && e.message) || e).slice(0, 200) });
  }
  src.lastMs = Date.now() - started;
  await pool.query('UPDATE docs SET data = $2::jsonb, updated_at = now() WHERE path = $1', [SRC_COL + '/' + src.id, JSON.stringify(src)]);
  return src;
}
const pubSrc = d => ({ id: d.id, supplier: d.supplier, url: d.url, hour: d.hour, lastRun: d.lastRun || null, lastStatus: d.lastStatus || '', lastError: d.lastError || '', lastSize: d.lastSize || 0 });
app.get('/api/plsources', auth, async (req, res, next) => {
  try { const r = await pool.query('SELECT data FROM docs WHERE collection = $1', [SRC_COL]); res.json(r.rows.map(x => pubSrc(x.data))); } catch (e) { next(e); }
});
app.post('/api/plsources', auth, csrf, express.json({ limit: '8kb' }), async (req, res, next) => {
  try {
    const b = req.body || {}, supplier = str(b.supplier, 60), hour = Math.min(23, Math.max(0, Math.round(+b.hour || 6)));
    if (!supplier) return bad(res, 'חסר שם ספק');
    const u = await checkPublicUrl(b.url);
    const id = /^[a-f0-9]{12}$/.test(b.id || '') ? b.id : crypto.randomBytes(6).toString('hex');
    const old = (await pool.query('SELECT data FROM docs WHERE path = $1', [SRC_COL + '/' + id])).rows[0];
    const data = Object.assign(old ? old.data : { id, created: Date.now() }, { supplier, url: u.toString(), hour });
    await pool.query(`INSERT INTO docs (path, collection, data, updated_at, updated_by) VALUES ($1, $2, $3::jsonb, now(), $4)
      ON CONFLICT (path) DO UPDATE SET data = EXCLUDED.data, updated_at = now(), updated_by = EXCLUDED.updated_by`, [SRC_COL + '/' + id, SRC_COL, JSON.stringify(data), req.user.id]);
    res.json(pubSrc(data));
  } catch (e) { next(e); }
});
app.delete('/api/plsources/:id', auth, csrf, async (req, res, next) => {
  try { if (!/^[a-f0-9]{12}$/.test(req.params.id)) return bad(res, 'bad id'); await pool.query('DELETE FROM docs WHERE path = $1', [SRC_COL + '/' + req.params.id]); res.json({ ok: true }); } catch (e) { next(e); }
});
app.post('/api/plsources/:id/run', auth, csrf, async (req, res, next) => {
  try {
    if (!/^[a-f0-9]{12}$/.test(req.params.id)) return bad(res, 'bad id');
    const r = await pool.query('SELECT data FROM docs WHERE path = $1', [SRC_COL + '/' + req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ code: 'not_found', message: 'not found' });
    const src = r.rows[0].data; src.lastHash = req.query.force === '1' ? '' : src.lastHash;
    res.json(pubSrc(await runSource(src)));
  } catch (e) { next(e); }
});
async function runDueSources() {
  const r = await pool.query('SELECT data FROM docs WHERE collection = $1', [SRC_COL]);
  const day = israelDay(), hour = israelHour();
  for (const row of r.rows) { const s = row.data; if (s.lastDay !== day && hour >= (s.hour ?? 6)) { const x = await runSource(s); console.log('price list source', s.supplier, x.lastStatus, x.lastError || ''); } }
}

/* ---------- accounting: mail (SMTP send, IMAP receipts), receipt recognition with AI, expense files ---------- */
const nodemailer = require('nodemailer');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const EXPIN_COL = 'data/users/team/root/expinbox', MAILLOG_COL = 'data/users/team/root/maillog';
async function getSecret(key) { const r = await pool.query('SELECT value FROM secrets WHERE key = $1', [key]); if (!r.rows[0]) return null; try { return JSON.parse(r.rows[0].value); } catch (e) { return null; } }
async function setSecret(key, val) { await pool.query(`INSERT INTO secrets (key, value, updated_at) VALUES ($1, $2, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [key, JSON.stringify(val)]); }
const mailPub = m => m ? { configured: !!(m.user && m.pass && m.smtpHost), user: m.user, fromName: m.fromName || '', fromEmail: m.fromEmail || m.user, smtpHost: m.smtpHost, smtpPort: m.smtpPort, imapHost: m.imapHost || '', imapPort: m.imapPort || 993, folder: m.folder || 'INBOX', poll: m.poll !== false, lastPoll: m.lastPoll || null, lastPollResult: m.lastPollResult || '' } : { configured: false };
const smtpOf = m => nodemailer.createTransport({ host: m.smtpHost, port: +m.smtpPort || 465, secure: (+m.smtpPort || 465) === 465, auth: { user: m.user, pass: m.pass }, connectionTimeout: 20000, greetingTimeout: 20000 });
app.get('/api/mail/status', auth, async (req, res, next) => { try { res.json(mailPub(await getSecret('mail'))); } catch (e) { next(e); } });
app.put('/api/mail/settings', auth, csrf, express.json({ limit: '8kb' }), async (req, res, next) => {
  try {
    const b = req.body || {}, old = (await getSecret('mail')) || {};
    const m = { user: str(b.user, 120), pass: b.pass ? String(b.pass).slice(0, 200) : old.pass, fromName: str(b.fromName, 80), fromEmail: str(b.fromEmail, 120) || str(b.user, 120),
      smtpHost: str(b.smtpHost, 120), smtpPort: Math.round(+b.smtpPort || 465), imapHost: str(b.imapHost, 120), imapPort: Math.round(+b.imapPort || 993), folder: str(b.folder, 80) || 'INBOX', poll: b.poll !== false, lastPoll: old.lastPoll, lastPollResult: old.lastPollResult };
    if (!m.user || !m.smtpHost) return bad(res, 'חסר משתמש או שרת SMTP');
    await setSecret('mail', m); res.json(mailPub(m));
  } catch (e) { next(e); }
});
app.post('/api/mail/test', auth, csrf, async (req, res, next) => {
  try {
    const m = await getSecret('mail'); if (!m || !m.pass) return bad(res, 'הגדרות המייל לא מלאות');
    const out = { smtp: '', imap: '' };
    try { await smtpOf(m).verify(); out.smtp = 'ok'; } catch (e) { out.smtp = e.message; }
    if (m.imapHost) { const c = new ImapFlow({ host: m.imapHost, port: m.imapPort || 993, secure: (m.imapPort || 993) === 993, auth: { user: m.user, pass: m.pass }, logger: false, socketTimeout: 30000 });
      try { await c.connect(); const st = await c.status(m.folder || 'INBOX', { messages: true, unseen: true }); out.imap = 'ok'; out.unseen = st.unseen; await c.logout(); } catch (e) { out.imap = e.message; try { await c.logout(); } catch (_) {} } }
    res.json(out);
  } catch (e) { next(e); }
});
const mailDay = { day: '', n: 0 };
app.post('/api/mail/send', auth, csrf, express.json({ limit: '300kb' }), async (req, res, next) => {
  try {
    const m = await getSecret('mail'); if (!m || !m.pass) throw new SumitError('לא הוגדרה תיבת מייל. הגדר אותה במסך מחירון ← מייל.');
    const b = req.body || {}, to = str(b.to, 200), subject = str(b.subject, 200), html = String(b.html || '').slice(0, 250000), text = String(b.text || '').slice(0, 100000);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return bad(res, 'כתובת מייל לא תקינה: ' + to);
    if (!subject || (!html && !text)) return bad(res, 'חסר נושא או תוכן');
    const today = new Date().toISOString().slice(0, 10); if (mailDay.day !== today) { mailDay.day = today; mailDay.n = 0; } if (++mailDay.n > 300) throw new SumitError('הגעת למגבלת 300 מיילים ביום');
    const id = 'ml' + crypto.randomBytes(6).toString('hex'), entry = { id, to, subject, at: Date.now(), by: req.user.id, customerId: str(b.customerId, 40) || null, docId: str(b.docId, 40) || null, kind: str(b.kind, 30) || 'other' };
    try {
      const info = await smtpOf(m).sendMail({ from: (m.fromName ? '"' + m.fromName.replace(/"/g, '') + '" ' : '') + '<' + (m.fromEmail || m.user) + '>', to, subject, html: html || undefined, text: text || undefined, replyTo: m.fromEmail || m.user });
      Object.assign(entry, { ok: true, messageId: info.messageId || '' });
    } catch (e) { Object.assign(entry, { ok: false, error: e.message }); }
    await writeDoc(MAILLOG_COL + '/' + id, entry, req.user.id);
    if (!entry.ok) throw new SumitError('השליחה נכשלה: ' + entry.error);
    res.json(entry);
  } catch (e) { next(e); }
});
const EXP_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' };
async function storeExpenseFile(buf, mime, userId) {
  const blobId = crypto.randomBytes(16).toString('hex');
  await fs.promises.writeFile(path.join(UPLOAD_DIR, blobId), buf, { flag: 'wx' });
  await pool.query('INSERT INTO uploads (id, mime, size, created_by) VALUES ($1, $2, $3, $4)', [blobId, mime, buf.length, userId || null]);
  return blobId;
}
const sniffMime = buf => { const h = buf.slice(0, 12); if (h.slice(0, 4).toString('latin1') === '%PDF') return 'application/pdf'; if (h[0] === 0xFF && h[1] === 0xD8) return 'image/jpeg'; if (h.slice(1, 4).toString('latin1') === 'PNG') return 'image/png'; if (h.slice(0, 4).toString('latin1') === 'RIFF' && h.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp'; return ''; };
app.post('/api/expupload', auth, csrf, express.raw({ type: () => true, limit: '20mb' }), async (req, res, next) => {
  try {
    if (!Buffer.isBuffer(req.body) || req.body.length < 100) return bad(res, 'הקובץ ריק');
    const mime = sniffMime(req.body); if (!EXP_TYPES[mime]) return bad(res, 'אפשר להעלות PDF או תמונה (jpg, png, webp)');
    const blobId = await storeExpenseFile(req.body, mime, req.user.id);
    res.json({ blobId, src: '/_blob/' + blobId, mime });
  } catch (e) { next(e); }
});
let pollRunning = false;
async function pollExpenseMail() {
  if (pollRunning) return { skipped: true }; pollRunning = true;
  const m = await getSecret('mail'); let result = '';
  try {
    if (!m || !m.pass || !m.imapHost || m.poll === false) return { skipped: true };
    const pending = Object.values(await readCollection(EXPIN_COL)).filter(x => x.status === 'new' && x.blobId);
    for (const it of pending) { try { const buf = await fs.promises.readFile(path.join(UPLOAD_DIR, it.blobId)); await autoExpense({ buf, mime: it.mime, blobId: it.blobId, fileName: it.fileName, from: it.from, subject: it.subject, source: 'email' }); } catch (e) {} it.status = 'done'; await writeDoc(EXPIN_COL + '/' + it.id, it, null); }
    const c = new ImapFlow({ host: m.imapHost, port: m.imapPort || 993, secure: (m.imapPort || 993) === 993, auth: { user: m.user, pass: m.pass }, logger: false, socketTimeout: 60000 });
    let files = 0, mails = 0, recorded = 0, dups = 0;
    await c.connect();
    const lock = await c.getMailboxLock(m.folder || 'INBOX');
    try {
      const uids = await c.search({ seen: false }, { uid: true });
      for (const uid of (uids || []).slice(0, 50)) {
        const msg = await c.fetchOne(String(uid), { source: true }, { uid: true });
        if (!msg || !msg.source) continue;
        const mail = await simpleParser(msg.source);
        const from = (mail.from && mail.from.text) || '', subject = mail.subject || '';
        const atts = (mail.attachments || []).filter(a => EXP_TYPES[sniffMime(a.content)]);
        for (const a of atts) {
          const mime = sniffMime(a.content), blobId = await storeExpenseFile(a.content, mime, null);
          const r = await autoExpense({ buf: a.content, mime, blobId, fileName: (a.filename || ('receipt.' + EXP_TYPES[mime])).slice(0, 160), from: from.slice(0, 200), subject: subject.slice(0, 200), source: 'email' });
          files++; if (r.duplicate) dups++; else recorded++;
        }
        if (!atts.length && mail.text && /סה["״]?כ|לתשלום|total|חשבונית|קבלה|invoice|receipt/i.test(mail.text)) {
          const pr = parseReceiptText(mail.text);
          if (pr.total > 0) { const r = await autoExpense({ text: mail.text.slice(0, 20000), mime: 'text/plain', from: from.slice(0, 200), subject: subject.slice(0, 200), source: 'email' }); if (r.duplicate) dups++; else recorded++; }
        }
        await c.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
        mails++;
      }
    } finally { lock.release(); }
    await c.logout();
    result = mails ? 'נקלטו ' + mails + ' מיילים, נרשמו ' + recorded + ' הוצאות' + (dups ? ', ' + dups + ' כפולות דולגו' : '') : 'אין מיילים חדשים';
    return { mails, files, recorded, dups };
  } catch (e) { result = 'שגיאה: ' + e.message; throw e; }
  finally {
    pollRunning = false;
    if (m) { m.lastPoll = Date.now(); m.lastPollResult = result; await setSecret('mail', m).catch(() => {}); }
  }
}
app.post('/api/mail/poll', auth, csrf, async (req, res, next) => { try { res.json(await pollExpenseMail()); } catch (e) { next(new SumitError('קליטת המייל נכשלה: ' + e.message)); } });
app.get('/api/ai/status', auth, async (req, res, next) => { try { const a = await getSecret('ai'); res.json({ configured: !!(a && a.apiKey), model: (a && a.model) || 'claude-haiku-4-5-20251001' }); } catch (e) { next(e); } });
app.put('/api/ai/settings', auth, csrf, express.json({ limit: '4kb' }), async (req, res, next) => {
  try { const b = req.body || {}, old = (await getSecret('ai')) || {};
    if (b.remove) { await pool.query("DELETE FROM secrets WHERE key = 'ai'"); return res.json({ configured: false }); }
    const a = { apiKey: b.apiKey ? String(b.apiKey).trim().slice(0, 200) : old.apiKey, model: str(b.model, 80) || old.model || 'claude-haiku-4-5-20251001' };
    if (!a.apiKey) return bad(res, 'חסר מפתח'); await setSecret('ai', a); res.json({ configured: true, model: a.model });
  } catch (e) { next(e); }
});
const RECEIPT_PROMPT = `You read an Israeli receipt or tax invoice (Hebrew or English). Return ONLY a JSON object, no markdown, with these keys:
{"vendor": supplier business name, "vendorId": supplier company/ID number (ח.פ / ע.מ / עוסק מורשה, digits only) or "", "invoiceNumber": document number or "", "date": "YYYY-MM-DD" or "",
"total": final amount paid including VAT (number), "vat": VAT amount (number, 0 if none), "currency": "ILS"/"USD"/"EUR", "docType": "invoice"|"receipt"|"invoice_receipt"|"other",
"category": one of ["ציוד ומחשבים","תוכנה ומנויים","רכב ודלק","תקשורת וטלפון","משרד ואחזקה","שכירות","שיווק ופרסום","הנהלת חשבונות וייעוץ","ספקים וסחורה","נסיעות וחניה","אוכל ואירוח","אחר"],
"description": short Hebrew description of what was bought}. Use null for numbers you cannot find.`;
async function aiRecognize(a, buf, mime) {
  const block = mime === 'application/pdf' ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: buf.toString('base64') } } : { type: 'image', source: { type: 'base64', media_type: mime, data: buf.toString('base64') } };
  const r = await fetchT((process.env.ANTHROPIC_URL || 'https://api.anthropic.com') + '/v1/messages', 60000, { method: 'POST', headers: { 'x-api-key': a.apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: a.model || 'claude-haiku-4-5-20251001', max_tokens: 800, messages: [{ role: 'user', content: [block, { type: 'text', text: RECEIPT_PROMPT }] }] }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new SumitError('שירות הזיהוי החזיר שגיאה: ' + ((j.error && j.error.message) || r.status));
  const txt = (j.content || []).filter(x => x.type === 'text').map(x => x.text).join('').replace(/```json|```/g, '').trim();
  try { return JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1)); } catch (e) { throw new SumitError('הזיהוי לא החזיר תוצאה קריאה'); }
}

/* ---------- automatic receipts: recognize on the server and record the expense, no screen needed ---------- */
const os = require('os');
const EXP_COL = 'data/users/team/root/expenses';
const EXP_CATS = ['ציוד ומחשבים','תוכנה ומנויים','רכב ודלק','תקשורת וטלפון','משרד ואחזקה','שכירות','שיווק ופרסום','הנהלת חשבונות וייעוץ','ספקים וסחורה','נסיעות וחניה','אוכל ואירוח','אחר'];
let tessDir = null;
function tessdata() {
  if (tessDir) return tessDir;
  const dir = path.join(os.tmpdir(), 'tessdata'); fs.mkdirSync(dir, { recursive: true });
  for (const l of ['heb', 'eng']) { const dst = path.join(dir, l + '.traineddata.gz'); if (!fs.existsSync(dst)) fs.copyFileSync(path.join(path.dirname(require.resolve('@tesseract.js-data/' + l + '/package.json')), '4.0.0_best_int', l + '.traineddata.gz'), dst); }
  return (tessDir = dir);
}
let ocrChain = Promise.resolve();
const ocrQueue = fn => { const run = ocrChain.then(fn, fn); ocrChain = run.catch(() => {}); return run; };
async function ocrPass(buf, lang) {
  const { createWorker } = require('tesseract.js');
  const w = await createWorker(lang, 1, { langPath: tessdata(), gzip: true, cachePath: path.join(os.tmpdir(), 'tesscache'), logger: () => {}, errorHandler: () => {} });
  try { const r = await w.recognize(buf); return r.data.lines.map(l => ({ y: l.bbox.y0, h: l.bbox.y1 - l.bbox.y0, text: String(l.text || '').trim() })); } finally { await w.terminate(); }
}
const HEB = /[\u0590-\u05FF]/, NUMTOK = /^[(]?[-+]?\d[\d,./:%]*[)]?$/;
/* Hebrew words come from the Hebrew pass (visual order, so each word and the word order are reversed); numbers come from the English pass, which reads digits reliably */
async function ocrReceipt(buf) {
  return ocrQueue(async () => {
    const he = await ocrPass(buf, 'heb'), en = await ocrPass(buf, 'eng');
    const lines = [];
    he.forEach(l => {
      const words = l.text.split(/\s+/).filter(t => HEB.test(t)).reverse().map(t => [...t].reverse().join('').replace(/^[|]+|[|]+$/g, ''));
      const tol = Math.max(14, l.h * 0.7), e = en.find(x => Math.abs(x.y - l.y) <= tol);
      const nums = e ? e.text.split(/\s+/).filter(t => NUMTOK.test(t)) : l.text.split(/\s+/).filter(t => NUMTOK.test(t));
      lines.push({ y: l.y, text: (words.join(' ') + ' ' + nums.join(' ')).trim() });
    });
    en.forEach(e => { if (!lines.some(l => Math.abs(l.y - e.y) <= Math.max(14, e.h * 0.7)) && /[A-Za-z]{3}|\d/.test(e.text)) lines.push({ y: e.y, text: e.text }); });
    const hebrewDoc = he.some(l => HEB.test(l.text) && l.text.replace(/[^\u0590-\u05FF]/g, '').length > 3);
    return hebrewDoc ? lines.sort((a, b) => a.y - b.y).map(l => l.text).join('\n') : en.map(l => l.text).join('\n');
  });
}
async function pdfTextServer(buf) {
  const pdfjs = require('pdfjs-dist/legacy/build/pdf.js');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), isEvalSupported: false, disableFontFace: true, useSystemFonts: false }).promise; let out = '';
  for (let i = 1; i <= Math.min(doc.numPages, 3); i++) { const tc = await (await doc.getPage(i)).getTextContent(); const rows = {};
    tc.items.forEach(it => { const y = Math.round(it.transform[5] / 3); (rows[y] = rows[y] || []).push(it); });
    out += Object.keys(rows).sort((a, b) => b - a).map(y => rows[y].sort((a, b) => a.transform[4] - b.transform[4]).map(it => it.str).join(' ')).join('\n') + '\n'; }
  return out;
}
/* a scanned PDF usually holds the page as one embedded picture: take the largest one from page 1 and turn it into a PNG for OCR */
async function pdfScanImage(buf) {
  const pdfjs = require('pdfjs-dist/legacy/build/pdf.js'), { PNG } = require('pngjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), isEvalSupported: false, disableFontFace: true }).promise;
  const page = await doc.getPage(1), ops = await page.getOperatorList();
  const names = []; ops.fnArray.forEach((fn, i) => { if (fn === pdfjs.OPS.paintImageXObject || fn === pdfjs.OPS.paintJpegXObject) names.push(ops.argsArray[i][0]); });
  let best = null;
  for (const n of names) {
    const img = await new Promise(res => { try { page.objs.get(n, o => res(o)); } catch (e) { try { page.commonObjs.get(n, o => res(o)); } catch (_) { res(null); } } setTimeout(() => res(null), 5000); });
    if (img && img.data && (!best || img.width * img.height > best.width * best.height)) best = img;
  }
  if (!best || best.width < 200 || best.height < 200) return null;
  const { width: w, height: h, data: d } = best, png = new PNG({ width: w, height: h }), px = w * h;
  if (d.length >= px * 4) png.data = Buffer.from(d.buffer, d.byteOffset, px * 4);
  else if (d.length >= px * 3) { for (let i = 0; i < px; i++) { png.data[i * 4] = d[i * 3]; png.data[i * 4 + 1] = d[i * 3 + 1]; png.data[i * 4 + 2] = d[i * 3 + 2]; png.data[i * 4 + 3] = 255; } }
  else if (d.length >= px) { for (let i = 0; i < px; i++) { png.data[i * 4] = png.data[i * 4 + 1] = png.data[i * 4 + 2] = d[i]; png.data[i * 4 + 3] = 255; } }
  else { const row = Math.ceil(w / 8); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const v = (d[y * row + (x >> 3)] >> (7 - (x & 7))) & 1 ? 255 : 0; const i = y * w + x; png.data[i * 4] = png.data[i * 4 + 1] = png.data[i * 4 + 2] = v; png.data[i * 4 + 3] = 255; } }
  return PNG.sync.write(png);
}
function parseReceiptText(raw) {
  const text = String(raw || '').replace(/\r/g, ''), lines = text.split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const nums = l => (String(l).replace(/(?<![\d.,])\d{8,}(?![\d.,])/g, ' ').match(/(?<![\d.,])(?:\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+\.\d{1,2}|\d{2,7})(?![\d,]|\.\d)/g) || []).map(s => +s.replace(/,/g, '')).filter(v => v > 0 && v < 1e7);
  const r = { vendor: '', vendorId: '', invoiceNumber: '', date: '', total: null, vat: null, description: '' };
  const totLine = lines.filter(l => /סה["״׳']?כ\s*(לתשלום|כולל)|לתשלום|total|סכום\s*כולל|סה["״׳']?כ/i.test(l) && !/לפני\s*מע|before\s*vat|subtotal/i.test(l) && nums(l).length);
  if (totLine.length) { const c = totLine.flatMap(nums).filter(v => !(v >= 17 && v <= 18 && Number.isInteger(v))); if (c.length) r.total = Math.max(...c); }
  if (r.total == null) { const all = lines.flatMap(nums).filter(v => v < 500000 && !(v > 1900 && v < 2100 && Number.isInteger(v))); if (all.length) r.total = Math.max(...all); }
  const vatLine = lines.find(l => /מע["״׳']?מ|vat/i.test(l) && !/לא\s*כולל|פטור|vat\s*(no|number|id|reg)|עוסק|מס['׳]?\s*עוסק|ע\.?מ|לפני\s*מע|כולל\s*מע|ללא\s*מע|before\s*vat|excl|incl/i.test(l) && nums(l).some(v => v !== 17 && v !== 18 && v < (r.total || Infinity)));
  if (vatLine) { const v = nums(vatLine).filter(v => v !== 17 && v !== 18 && v < (r.total || Infinity)); if (v.length) r.vat = Math.max(...v); }
  const dm = /(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})/.exec(text); if (dm) { const y = dm[3].length === 2 ? '20' + dm[3] : dm[3], mo = +dm[2], da = +dm[1]; if (mo >= 1 && mo <= 12 && da >= 1 && da <= 31) r.date = y + '-' + String(mo).padStart(2, '0') + '-' + String(da).padStart(2, '0'); }
  const im = /(חשבונית(?:\s*מס)?(?:\s*\/?\s*קבלה)?|קבלה|מס['׳"]?\s*מסמך|invoice|receipt)[^\d\n]{0,16}(\d{3,12})/i.exec(text); if (im) r.invoiceNumber = im[2];
  const vm = /(ע\.?\s?מ\.?|ח\.?\s?פ\.?|עוסק\s*מורשה|מס['׳]?\s*עוסק|vat\s*(?:no|number)|tax\s*id)[^\d\n]{0,10}(\d{8,9})/i.exec(text); if (vm) r.vendorId = vm[2];
  r.vendor = (lines.find(l => /[A-Za-z\u0590-\u05FF]{3}/.test(l) && !/חשבונית|קבלה|invoice|receipt|תאריך|date|עוסק|ע\.מ|ח\.פ|טלפון|tel|כתובת|www\.|@|סה["״]?כ/i.test(l) && l.length <= 50) || '').replace(/\s+\d[\d\s.,/:-]*$/, '').slice(0, 80);
  return r;
}
const normV = s => String(s || '').replace(/["'״׳`]/g, '').replace(/בע"?מ|בעמ|ltd\.?|inc\.?/gi, '').replace(/\s+/g, ' ').trim().toLowerCase();
function guessCategory(vendor, text, existing) {
  const prev = existing.filter(x => x.vendor && vendor && normV(x.vendor) === normV(vendor)).sort((a, b) => (b.updated || 0) - (a.updated || 0))[0];
  if (prev && prev.category) return prev.category;
  const t = (vendor + ' ' + (text || '')).toLowerCase();
  const R = [['משרד ואחזקה', /משרד|ניקיון|אופיס דיפו|office depot|נייר|דיו|טונר|toner|paper/], ['רכב ודלק', /דלק|תדלוק|פז\b|פז |סונול|דור אלון|delek|ten |yellow|מוסך|צמיגים|בנזין|סולר/], ['תקשורת וטלפון', /בזק|סלקום|פרטנר|הוט|גולן|019|012|אינטרנט|cellcom|partner|bezeq/],
    ['תוכנה ומנויים', /microsoft|google|adobe|aws|amazon web|zoom|office\s*365|office365|ms office|dropbox|github|openai|anthropic|godaddy|cloudflare|kamatera|מנוי|subscription|eset|gamers/],
    ['ציוד ומחשבים', /ksp|ivory|באג|bug|מחשב|מורלוי|ביטק|גרנד|b-tech|morlevi|grand/], ['נסיעות וחניה', /חניה|פנגו|cellopark|רב.?קו|רכבת|מונית|gett|כביש 6|מנהרות/],
    ['אוכל ואירוח', /מסעד|קפה|cafe|פיצה|wolt|תן ביס|10bis|סופר|שופרסל|רמי לוי/], ['שיווק ופרסום', /facebook|meta|פרסום|google ads|שיווק|דפוס/]];
  const hit = R.find(r => r[1].test(t)); return hit ? hit[0] : 'אחר';
}
async function recognizeReceipt(buf, mime, extraText) {
  const a = await getSecret('ai');
  if (a && a.apiKey && buf) {
    try { const x = await aiRecognize(a, buf, mime);
      return { by: 'ai', vendor: x.vendor || '', vendorId: String(x.vendorId || '').replace(/\D/g, ''), invoiceNumber: String(x.invoiceNumber || ''), date: x.date || '', total: x.total != null ? +x.total : null, vat: x.vat != null ? +x.vat : null, category: EXP_CATS.includes(x.category) ? x.category : '', description: x.description || '' };
    } catch (e) { console.log('ai receipt failed, falling back:', e.message); }
  }
  let text = extraText || '', by = 'text';
  if (buf && mime === 'application/pdf') {
    try { text = await pdfTextServer(buf); by = 'pdf'; } catch (e) { text = ''; }
    if (text.replace(/\s/g, '').length < 20) {
      try { const img = await pdfScanImage(buf); if (img) { text = await ocrReceipt(img); by = 'ocr-pdf'; } } catch (e) { console.log('scanned pdf ocr failed:', e.message); }
      if (text.replace(/\s/g, '').length < 20) return { by: 'scanned' };
    }
  }
  else if (buf && /^image\//.test(mime)) { try { text = await ocrReceipt(buf); by = 'ocr'; } catch (e) { console.log('ocr failed:', e.message); return { by: 'failed' }; } }
  return Object.assign({ by, _text: text.slice(0, 4000) }, parseReceiptText(text));
}
async function autoExpense(o) {
  const existing = Object.values(await readCollection(EXP_COL));
  const r = await recognizeReceipt(o.buf, o.mime, o.text);
  const vatPct = 18, total = r.total > 0 ? Math.round(r.total * 100) / 100 : 0;
  const x = { id: 'xp' + crypto.randomBytes(6).toString('hex'), date: r.date || new Date().toISOString().slice(0, 10), vendor: r.vendor || '', vendorId: r.vendorId || '', invoiceNumber: r.invoiceNumber || '',
    total, vat: r.vat != null ? Math.round(r.vat * 100) / 100 : (total ? Math.round((total - total / (1 + vatPct / 100)) * 100) / 100 : 0), payment: 'card',
    notes: r.description || (o.subject ? 'מייל: ' + o.subject : o.source === 'whatsapp' ? 'נשלח בוואטסאפ' : ''), src: o.blobId ? '/_blob/' + o.blobId : '', mime: o.mime || '', fileName: o.fileName || '', source: o.source || 'upload',
    recognizedBy: r.by, created: Date.now(), updated: Date.now() };
  x.category = r.category || guessCategory(x.vendor, (r._text || '') + ' ' + (o.subject || '') + ' ' + (o.from || ''), existing);
  const missing = [!x.total && 'סכום', !r.date && 'תאריך', !x.vendor && 'ספק'].filter(Boolean);
  x.needsReview = missing.length > 0; if (missing.length) x.reviewReason = r.by === 'scanned' ? 'לא נמצא טקסט קריא בקובץ' : 'לא זוהו: ' + missing.join(', ');
  const dup = existing.find(y => (x.invoiceNumber && y.invoiceNumber === x.invoiceNumber && (y.vendorId && y.vendorId === x.vendorId || normV(y.vendor) === normV(x.vendor))) || (x.total && Math.abs((+y.total || 0) - x.total) < 0.01 && y.date === x.date && normV(y.vendor) === normV(x.vendor)));
  if (dup) return { duplicate: true, expense: dup };
  await writeDoc(EXP_COL + '/' + x.id, x, o.userId || null);
  return { expense: x };
}
app.post('/api/expauto', auth, csrf, express.raw({ type: () => true, limit: '20mb' }), async (req, res, next) => {
  try {
    if (!can(req, 'finance', 2)) return denied(res);
    if (!Buffer.isBuffer(req.body) || req.body.length < 100) return bad(res, 'הקובץ ריק');
    const mime = sniffMime(req.body); if (!EXP_TYPES[mime]) return bad(res, 'אפשר להעלות PDF או תמונה (jpg, png, webp)');
    const blobId = await storeExpenseFile(req.body, mime, req.user.id);
    res.json(await autoExpense({ buf: req.body, mime, blobId, fileName: str(req.query.name, 160), source: 'upload', userId: req.user.id }));
  } catch (e) { next(e); }
});

/* ---------- WhatsApp Cloud API: receipts sent to the system's number are recorded and answered ---------- */
const waGraph = w => (process.env.WA_GRAPH_URL || 'https://graph.facebook.com') + '/' + ((w && w.version) || 'v21.0');
const waDigits = s => String(s || '').replace(/\D/g, '').replace(/^0/, '972');
const waPub = w => w ? { configured: !!(w.phoneNumberId && w.token), phoneNumberId: w.phoneNumberId || '', allowed: w.allowed || [], verifyToken: w.verifyToken || '', hasSecret: !!w.appSecret, version: w.version || 'v21.0', lastIn: w.lastIn || null, lastResult: w.lastResult || '' } : { configured: false };
async function waConfig() { let w = await getSecret('wa'); if (!w) w = {}; if (!w.verifyToken) { w.verifyToken = crypto.randomBytes(16).toString('hex'); await setSecret('wa', w); } return w; }
async function waSend(w, to, payload) {
  const r = await fetchT(waGraph(w) + '/' + encodeURIComponent(w.phoneNumberId) + '/messages', 20000, { method: 'POST', headers: { Authorization: 'Bearer ' + w.token, 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ messaging_product: 'whatsapp', to }, payload)) });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error((j.error && j.error.message) || ('WhatsApp ' + r.status)); return j;
}
const waText = (w, to, body) => waSend(w, to, { type: 'text', text: { body: String(body).slice(0, 4000) } }).catch(e => console.log('whatsapp reply failed:', e.message));
app.get('/api/wa/status', auth, async (req, res, next) => { try { res.json(waPub(await waConfig())); } catch (e) { next(e); } });
app.put('/api/wa/settings', auth, csrf, express.json({ limit: '8kb' }), async (req, res, next) => {
  try { const b = req.body || {}, w = await waConfig();
    Object.assign(w, { phoneNumberId: str(b.phoneNumberId, 40).replace(/\D/g, ''), version: /^v\d{1,2}\.\d$/.test(b.version || '') ? b.version : (w.version || 'v21.0'),
      allowed: String(b.allowed || '').split(/[,;\n]+/).map(waDigits).filter(x => x.length >= 9).slice(0, 10) });
    if (b.token) w.token = String(b.token).trim().slice(0, 600); if (b.appSecret) w.appSecret = String(b.appSecret).trim().slice(0, 100);
    await setSecret('wa', w); res.json(waPub(w));
  } catch (e) { next(e); }
});
app.post('/api/wa/test', auth, csrf, async (req, res, next) => {
  try { const w = await waConfig(); if (!w.token || !w.phoneNumberId || !(w.allowed || [])[0]) return bad(res, 'חסרים מזהה מספר, טוקן או מספר מורשה');
    await waSend(w, w.allowed[0], { type: 'template', template: { name: 'hello_world', language: { code: 'en_US' } } }); res.json({ ok: true, to: w.allowed[0] });
  } catch (e) { next(new SumitError('השליחה נכשלה: ' + e.message)); }
});
app.get('/api/wa/webhook', async (req, res) => {
  const w = await getSecret('wa');
  if (req.query['hub.mode'] === 'subscribe' && w && w.verifyToken && req.query['hub.verify_token'] === w.verifyToken) return res.type('text').send(String(req.query['hub.challenge'] || ''));
  res.status(403).send('forbidden');
});
const waSeen = new Map();
app.post('/api/wa/webhook', express.raw({ type: () => true, limit: '2mb' }), async (req, res) => {
  const w = await getSecret('wa');
  if (!w || !w.token) return res.sendStatus(200);
  if (w.appSecret) {
    const sig = String(req.get('x-hub-signature-256') || ''), mac = 'sha256=' + crypto.createHmac('sha256', w.appSecret).update(req.body || Buffer.alloc(0)).digest('hex');
    if (sig.length !== mac.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(mac))) return res.sendStatus(401);
  }
  res.sendStatus(200);
  let j; try { j = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '{}'); } catch (e) { return; }
  const msgs = []; (j.entry || []).forEach(e => (e.changes || []).forEach(c => ((c.value || {}).messages || []).forEach(m => msgs.push(m))));
  for (const m of msgs) {
    try {
      if (!m.id || waSeen.has(m.id)) continue; waSeen.set(m.id, Date.now()); if (waSeen.size > 500) waSeen.delete(waSeen.keys().next().value);
      const from = waDigits(m.from);
      if ((w.allowed || []).length && !w.allowed.includes(from)) { console.log('whatsapp: ignored message from', from); continue; }
      const media = m.image || m.document;
      if (!media) { await waText(w, from, 'שלום! שלח לכאן צילום או PDF של קבלה או חשבונית, והיא תירשם אוטומטית בהוצאות.'); continue; }
      const meta = await (await fetchT(waGraph(w) + '/' + encodeURIComponent(media.id), 20000, { headers: { Authorization: 'Bearer ' + w.token } })).json();
      if (!meta.url) throw new Error('media not found');
      const buf = Buffer.from(await (await fetchT(meta.url, 60000, { headers: { Authorization: 'Bearer ' + w.token, 'User-Agent': 'Mozilla/5.0 (Toranit CRM)' } })).arrayBuffer());
      const mime = sniffMime(buf);
      if (!EXP_TYPES[mime]) { await waText(w, from, 'הקובץ לא נתמך. אפשר לשלוח תמונה (JPG/PNG) או PDF.'); continue; }
      const blobId = await storeExpenseFile(buf, mime, null);
      const r = await autoExpense({ buf, mime, blobId, fileName: (media.filename || ('whatsapp-' + new Date().toISOString().slice(0, 10) + '.' + EXP_TYPES[mime])).slice(0, 160), from: '+' + from, subject: str(media.caption, 200), source: 'whatsapp' });
      const x = r.expense, money = v => '₪' + (Math.round((+v || 0) * 100) / 100).toLocaleString('en-US');
      await waText(w, from, r.duplicate ? 'הקבלה הזו כבר רשומה: ' + (x.vendor || '') + ' · ' + money(x.total) + ' · ' + x.date
        : '✓ נרשמה הוצאה: ' + (x.vendor || 'ספק לא זוהה') + ' · ' + money(x.total) + ' · ' + x.category + (x.date ? ' · ' + x.date.split('-').reverse().join('/') : '') + (x.needsReview ? '\n⚠ לבדיקה: ' + x.reviewReason : ''));
      w.lastIn = Date.now(); w.lastResult = r.duplicate ? 'כפולה' : (x.vendor || '') + ' ' + money(x.total); await setSecret('wa', Object.assign(await getSecret('wa') || {}, { lastIn: w.lastIn, lastResult: w.lastResult }));
    } catch (e) { console.log('whatsapp receipt failed:', e.message); try { await waText(w, waDigits(m.from), 'לא הצלחתי לקלוט את הקובץ. נסה שוב, או העלה אותו במסך ההוצאות.'); } catch (_) {} }
  }
});

app.post('/api/ai/receipt', auth, csrf, express.json({ limit: '4kb' }), async (req, res, next) => {
  try {
    const a = await getSecret('ai'); if (!a || !a.apiKey) return bad(res, 'לא הוגדר מפתח API');
    const blobId = String((req.body || {}).blobId || ''); if (!/^[a-f0-9]{32}$/.test(blobId)) return bad(res, 'bad file');
    const u = (await pool.query('SELECT mime FROM uploads WHERE id = $1', [blobId])).rows[0]; if (!u) return bad(res, 'הקובץ לא נמצא');
    const buf = await fs.promises.readFile(path.join(UPLOAD_DIR, blobId)); if (buf.length > 9e6) return bad(res, 'הקובץ גדול מדי לזיהוי');
    res.json(await aiRecognize(a, buf, u.mime));
  } catch (e) { next(e); }
});

/* ---------- product images: Icecat lookup by brand + manufacturer part number, or an image link ---------- */
const PIMG_COL = 'data/users/team/root/pimages';
const pimgId = key => sha256('pimg:' + String(key).toUpperCase()).slice(0, 24);
async function fetchT(url, ms, opt) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), ms);
  try { return await fetch(url, Object.assign({ signal: ctl.signal, redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (Toranit CRM)' } }, opt || {})); } finally { clearTimeout(t); }
}
async function saveImageFrom(url, userId) {
  const u = await checkPublicUrl(url);
  const r = await fetchT(u.toString(), 30000);
  if (!r.ok) throw new SumitError('התמונה לא ירדה (' + r.status + ')');
  if (r.url && r.url !== u.toString()) await checkPublicUrl(r.url);
  const mime = String(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!IMG_TYPES.includes(mime)) throw new SumitError('הקישור לא מוביל לתמונה (jpg, png או webp)');
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < 200 || buf.length > 8e6) throw new SumitError('גודל התמונה לא תקין');
  const blobId = crypto.randomBytes(16).toString('hex');
  await fs.promises.writeFile(path.join(UPLOAD_DIR, blobId), buf, { flag: 'wx' });
  await pool.query('INSERT INTO uploads (id, mime, size, created_by) VALUES ($1, $2, $3, $4)', [blobId, mime, buf.length, userId || null]);
  return blobId;
}
async function putPimg(key, data, userId) {
  const id = pimgId(key), p = PIMG_COL + '/' + id, full = Object.assign({ id, key: String(key).toUpperCase(), at: Date.now() }, data);
  await pool.query(`INSERT INTO docs (path, collection, data, updated_at, updated_by) VALUES ($1, $2, $3::jsonb, now(), $4)
    ON CONFLICT (path) DO UPDATE SET data = EXCLUDED.data, updated_at = now(), updated_by = EXCLUDED.updated_by`, [p, PIMG_COL, JSON.stringify(full), userId || null]);
  return full;
}
app.post('/api/productimage', auth, csrf, express.json({ limit: '8kb' }), async (req, res, next) => {
  try {
    const b = req.body || {}, key = str(b.key, 80);
    if (!key) return bad(res, 'חסר מזהה מוצר');
    if (b.url) { const blobId = await saveImageFrom(b.url, req.user.id); return res.json(await putPimg(key, { status: 'ok', src: '/_blob/' + blobId, source: 'url' }, req.user.id)); }
    const user = str(b.icecatUser, 60) || 'openIcecat-live', mpn = str(b.mpn, 60), brand = str(b.brand, 40);
    if (!mpn || !brand) return res.json(await putPimg(key, { status: 'notfound', reason: !brand ? 'לא זוהה יצרן' : 'אין מק"ט יצרן' }, req.user.id));
    const q = (process.env.ICECAT_URL || 'https://live.icecat.biz/api') + '?lang=EN&shopname=' + encodeURIComponent(user) + '&ProductCode=' + encodeURIComponent(mpn) + '&Brand=' + encodeURIComponent(brand) + '&content=';
    let j = null; try { const r = await fetchT(q, 20000, { headers: { 'User-Agent': 'Mozilla/5.0 (Toranit CRM)', Accept: 'application/json' } }); j = await r.json(); } catch (e) {}
    const d = j && j.data;
    const im = (d && d.Image) || {}, gal = (d && Array.isArray(d.Gallery) && d.Gallery[0]) || {};
    const imgUrl = im.Pic500x500 || im.HighPic || im.LowPic || gal.Pic500x500 || gal.Pic || gal.LowPic || '';
    const gi = (d && d.GeneralInfo) || {};
    const title = gi.Title || (gi.TitleInfo && gi.TitleInfo.GeneratedLocalTitle && gi.TitleInfo.GeneratedLocalTitle.Value) || '';
    if (!imgUrl) return res.json(await putPimg(key, { status: 'notfound', reason: (j && (j.Message || j.msg)) ? String(j.Message || j.msg).slice(0, 120) : 'לא נמצא ב-Icecat' }, req.user.id));
    const blobId = await saveImageFrom(imgUrl, req.user.id);
    res.json(await putPimg(key, { status: 'ok', src: '/_blob/' + blobId, source: 'icecat', title: String(title).slice(0, 200), icecatId: (gi.IcecatId || '') + '' }, req.user.id));
  } catch (e) { next(e); }
});

/* ---------- product page lookup (one page, on request, approved shops only) ---------- */
const FETCH_HOSTS = ['gamers-outlet.net'].concat(String(process.env.FETCH_HOSTS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean));
const htmlDecode = s => String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n)).replace(/\s+/g, ' ').trim();
function parseProductPage(html) {
  let name = '', price = null, currency = '';
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const walk = o => { if (!o || typeof o !== 'object') return; if (Array.isArray(o)) return o.forEach(walk);
        if (/product/i.test(String(o['@type'] || ''))) { name = name || o.name || ''; const of = Array.isArray(o.offers) ? o.offers[0] : o.offers; if (of) { price = price ?? (of.price ?? of.lowPrice); currency = currency || of.priceCurrency || ''; } }
        Object.values(o).forEach(walk); };
      walk(JSON.parse(m[1]));
    } catch (e) {}
  }
  const meta = p => { const r = new RegExp('<meta[^>]+(?:property|name|itemprop)=["\']' + p + '["\'][^>]*content=["\']([^"\']*)', 'i').exec(html) || new RegExp('<meta[^>]+content=["\']([^"\']*)["\'][^>]*(?:property|name|itemprop)=["\']' + p + '["\']', 'i').exec(html); return r ? htmlDecode(r[1]) : ''; };
  name = name || meta('og:title') || htmlDecode((/<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html) || [])[1]).replace(/<[^>]+>/g, '') || htmlDecode((/<title>([\s\S]*?)<\/title>/i.exec(html) || [])[1]);
  if (price == null) { const v = meta('product:price:amount') || meta('price') || meta('og:price:amount'); if (v) price = v; currency = currency || meta('product:price:currency') || meta('priceCurrency') || meta('og:price:currency'); }
  if (price == null) { const m = /itemprop=["']price["'][^>]*content=["']([\d.,]+)/i.exec(html); if (m) price = m[1]; }
  if (price == null) { const m = /(€|\$|₪)\s*([\d]+(?:[.,]\d{1,2})?)/.exec(html.replace(/<[^>]+>/g, ' ')); if (m) { price = m[2]; currency = currency || { '€': 'EUR', '$': 'USD', '₪': 'ILS' }[m[1]]; } }
  const num = price == null ? null : Number(String(price).replace(/,(\d{1,2})$/, '.$1').replace(/[^\d.]/g, ''));
  return { name: String(name || '').slice(0, 200), price: Number.isFinite(num) ? num : null, currency: String(currency || '').toUpperCase().slice(0, 3) || (/€/.test(html) ? 'EUR' : '') };
}
app.post('/api/fetchproduct', auth, csrf, express.json({ limit: '4kb' }), async (req, res, next) => {
  try {
    let u; try { u = new URL(String(req.body && req.body.url || '')); } catch (e) { return bad(res, 'קישור לא תקין'); }
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (u.protocol !== 'https:' || !FETCH_HOSTS.some(h => host === h || host.endsWith('.' + h))) return bad(res, 'אפשר למשוך רק מאתרים מאושרים: ' + FETCH_HOSTS.join(', '));
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 15000);
    let r; try { r = await fetch(u.toString(), { signal: ctl.signal, redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (Toranit CRM product lookup)', 'Accept': 'text/html' } }); } finally { clearTimeout(t); }
    if (!r.ok) return bad(res, 'האתר החזיר שגיאה ' + r.status);
    const html = (await r.text()).slice(0, 3e6);
    const p = parseProductPage(html);
    if (!p.name) return bad(res, 'לא נמצא שם מוצר בעמוד');
    res.json(Object.assign(p, { site: host, url: u.toString() }));
  } catch (e) { if (e && e.name === 'AbortError') return bad(res, 'האתר לא ענה בזמן'); next(e); }
});

/* ---------- SUMIT (accounting) ---------- */
const SUMIT_BASE = (process.env.SUMIT_API_URL || 'https://api.sumit.co.il').replace(/\/+$/, '');
class SumitError extends Error { constructor(msg) { super(msg); this.sumit = true; } }
async function getSumitCreds() {
  const r = await pool.query("SELECT value FROM secrets WHERE key = 'sumit'");
  if (!r.rows[0]) return null;
  try { return JSON.parse(r.rows[0].value); } catch (e) { return null; }
}
async function sumitLog(userId, endpoint, ok, message, ref) {
  try { await pool.query('INSERT INTO sumit_log (user_id, endpoint, ok, message, ref) VALUES ($1, $2, $3, $4, $5)', [userId || null, endpoint, ok, (message || '').slice(0, 1000), (ref || '').slice(0, 200)]); } catch (e) {}
}
async function sumitCall(endpoint, body, user, ref) {
  const creds = await getSumitCreds();
  if (!creds) throw new SumitError('לא הוגדר חיבור לסאמיט. הגדר אותו במסך מחירון.');
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 45000);
  let r;
  try {
    r = await fetch(SUMIT_BASE + endpoint, {
      method: 'POST', signal: ctl.signal,
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'Content-Language': 'he' },
      body: JSON.stringify(Object.assign({}, body, { Credentials: { CompanyID: Number(creds.companyId), APIKey: creds.apiKey } }))
    });
  } catch (e) { await sumitLog(user && user.id, endpoint, false, 'network: ' + e.message, ref); throw new SumitError('אין תקשורת עם סאמיט. נסה שוב בעוד רגע.'); }
  finally { clearTimeout(timer); }
  let j;
  try { j = await r.json(); } catch (e) { await sumitLog(user && user.id, endpoint, false, 'bad json http ' + r.status, ref); throw new SumitError('תשובה לא תקינה מסאמיט (HTTP ' + r.status + ').'); }
  const st = j.Status, statusOk = st === 0 || st === '0' || (typeof st === 'string' && /^success/i.test(st)) || (st === undefined && r.ok);
  if (!statusOk || j.UserErrorMessage) {
    const msg = j.UserErrorMessage || j.TechnicalErrorDetails || ('סאמיט החזירה שגיאה (' + String(j.Status) + ').');
    await sumitLog(user && user.id, endpoint, false, msg + (j.TechnicalErrorDetails && j.TechnicalErrorDetails !== msg ? ' | ' + j.TechnicalErrorDetails : ''), ref);
    throw new SumitError(msg);
  }
  const data = j.Data || {};
  await sumitLog(user && user.id, endpoint, true, data.DocumentNumber != null ? 'doc ' + data.DocumentNumber : '', ref);
  return data;
}
const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const r2 = v => Math.round(Number(v) * 100) / 100;
function numIn(v, min, max) { const n = Number(v); return Number.isFinite(n) && n >= min && n <= max ? n : null; }
function sumitCustomer(c) {
  return {
    ID: c.sumitId != null && c.sumitId !== '' ? (Number.isFinite(Number(c.sumitId)) ? Number(c.sumitId) : c.sumitId) : null,
    ExternalIdentifier: str(c.id, 100) || null,
    Name: str(c.name, 200), Phone: str(c.phone, 50) || null, EmailAddress: str(c.email, 200) || null,
    City: str(c.city, 100) || null, Address: str(c.address, 300) || null, ZipCode: str(c.zip, 20) || null,
    CompanyNumber: str(c.companyNumber, 30) || null, NoVAT: null, SearchMode: null, Folder: null, Properties: null
  };
}
const PAY_DETAILS = { cash: 1, transfer: 1, cheque: 1, credit: 1, other: 1 };
function sumitPayment(p) {
  const ref = str(p.ref, 60) || null;
  if (p.method === 'cash') return { Amount: r2(p.amount), Type: 2, Details_Cash: {} };
  if (p.method === 'transfer') return { Amount: r2(p.amount), Type: 3, Details_BankTransfer: { Reference: ref } };
  if (p.method === 'cheque') return { Amount: r2(p.amount), Type: 4, Details_Cheque: { ChequeNumber: ref } };
  if (p.method === 'credit') return { Amount: r2(p.amount), Type: 5, Details_CreditCard: { Last4Digits: /^\d{4}$/.test(String(p.last4 || '')) ? String(p.last4) : null, Payments: numIn(p.installments, 1, 36) || 1 } };
  return { Amount: r2(p.amount), Type: 6, Details_Digital: { Type: 'Other', Description: ref || 'תשלום דיגיטלי' } };
}
const KINDS = ['quote', 'payreq', 'receipt', 'invrec', 'invoice'];
const SUMIT_TYPE_NUM = { Invoice: 0, InvoiceAndReceipt: 1, Receipt: 2, ProformaInvoice: 3, DonationReceipt: 4, CreditInvoice: 5, CreditInvoiceAndReceipt: 6, CreditReceipt: 7, Order: 8, DeliveryNote: 9, GoodsReturnNote: 10, PurchasingOrder: 11, PriceQuotation: 12, PaymentRequest: 13 };
const TYPE_KIND = { 0: 'invoice', 1: 'invrec', 2: 'receipt', 12: 'quote', 13: 'payreq' };
function enumNum(v, names) {
  if (typeof v === 'number') return v;
  const s = String(v == null ? '' : v).trim();
  const m = /\((-?\d+)\)\s*$/.exec(s); if (m) return +m[1];
  if (/^-?\d+$/.test(s)) return +s;
  if (names && names[s] != null) return names[s];
  return null;
}

app.get('/api/sumit/status', auth, async (req, res, next) => {
  try {
    const c = await getSumitCreds();
    res.json({ configured: !!c, companyId: c ? c.companyId : null, keyHint: c ? '…' + String(c.apiKey).slice(-4) : null });
  } catch (e) { next(e); }
});
app.put('/api/sumit/credentials', auth, csrf, express.json({ limit: '10kb' }), async (req, res, next) => {
  try {
    const companyId = str(req.body && req.body.companyId, 20), apiKey = str(req.body && req.body.apiKey, 500);
    if (!companyId && !apiKey) { await pool.query("DELETE FROM secrets WHERE key = 'sumit'"); return res.json({ ok: true, configured: false }); }
    if (!/^\d{3,12}$/.test(companyId)) return bad(res, 'מספר החברה צריך להכיל ספרות בלבד.');
    let key = apiKey;
    if (!key) { const cur = await getSumitCreds(); if (!cur) return bad(res, 'חסר מפתח API.'); key = cur.apiKey; }
    if (key.length < 10) return bad(res, 'מפתח ה־API קצר מדי.');
    await pool.query(`INSERT INTO secrets (key, value, updated_at) VALUES ('sumit', $1, now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [JSON.stringify({ companyId, apiKey: key })]);
    res.json({ ok: true, configured: true });
  } catch (e) { next(e); }
});
app.post('/api/sumit/test', auth, csrf, async (req, res, next) => {
  try {
    const d = await sumitCall('/accounting/general/getvatrate/', { Date: new Date().toISOString() }, req.user, 'test');
    const vat = d.VATRate != null ? d.VATRate : d.Rate != null ? d.Rate : d.VAT != null ? d.VAT : null;
    res.json({ ok: true, vat });
  } catch (e) { next(e); }
});
let docTypesCache = null;
app.get('/api/sumit/doctypes', auth, async (req, res, next) => {
  try {
    if (docTypesCache && Date.now() - docTypesCache.t < 12 * 3600e3) return res.json(docTypesCache.v);
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 45000);
    let sw;
    try { const r = await fetch(SUMIT_BASE + '/swagger/v1/swagger.json', { signal: ctl.signal }); sw = await r.json(); }
    catch (e) { throw new SumitError('לא הצלחתי לקרוא את הגדרות ה־API של סאמיט.'); }
    finally { clearTimeout(timer); }
    const S = (sw.components && sw.components.schemas) || {};
    const deref = s => { for (let g = 0; s && g < 12; g++) {
      if (s.$ref) s = S[s.$ref.split('/').pop()];
      else if (s.allOf && s.allOf.length) s = s.allOf.find(x => x.$ref) || s.allOf[0];
      else if (s.oneOf && s.oneOf.length) s = s.oneOf.find(x => x.$ref) || s.oneOf[0];
      else if (s.anyOf && s.anyOf.length) s = s.anyOf.find(x => x.$ref) || s.anyOf[0];
      else break; } return s || {}; };
    const reqS = deref(S.Accounting_Documents_Create_Request || {});
    const det = deref((reqS.properties || {}).Details);
    const typeProp = (det.properties || {}).Type || {};
    const t = deref(typeProp);
    const vals = Array.isArray(t.enum) ? t.enum : [];
    const names = t['x-enumNames'] || t['x-enum-varnames'] || (t['x-ms-enum'] && t['x-ms-enum'].values && t['x-ms-enum'].values.map(v => v.name)) || [];
    const descs = t['x-enumDescriptions'] || t['x-enum-descriptions'] || [];
    const fromDesc = {};
    String(t.description || typeProp.description || '').split(/\n|<br\s*\/?>|<li>|;/).forEach(line => {
      const m = /(-?\d+)\s*(?:=|-|:|–)\s*([^\n<]+)/.exec(line.replace(/<[^>]+>/g, ' '));
      if (m) fromDesc[m[1]] = m[2].trim();
    });
    const types = vals.map((v, i) => {
      const m = typeof v === 'string' ? /^(.*?)\s*\((-?\d+)\)\s*$/.exec(v) : null;
      if (m) return { value: +m[2], name: m[1] };
      return { value: v, name: names[i] || descs[i] || fromDesc[String(v)] || (typeof v === 'string' ? v : '') };
    });
    const v = { types, rawDescription: String(t.description || typeProp.description || '').slice(0, 4000) };
    docTypesCache = { t: Date.now(), v };
    res.json(v);
  } catch (e) { next(e); }
});
app.post('/api/sumit/customer', auth, csrf, express.json({ limit: '50kb' }), async (req, res, next) => {
  try {
    const c = (req.body && req.body.customer) || {};
    if (!str(c.name, 200)) return bad(res, 'חסר שם לקוח.');
    const upd = c.sumitId != null && c.sumitId !== '';
    const d = await sumitCall(upd ? '/accounting/customers/update/' : '/accounting/customers/create/', { Details: sumitCustomer(c) }, req.user, 'customer ' + str(c.name, 80));
    const id = d.CustomerID != null ? d.CustomerID : d.ID != null ? d.ID : d.EntityID != null ? d.EntityID : (upd ? c.sumitId : null);
    res.json({ sumitId: id });
  } catch (e) { next(e); }
});
app.post('/api/sumit/document', auth, csrf, express.json({ limit: '300kb' }), async (req, res, next) => {
  try {
    const b = req.body || {};
    if (!KINDS.includes(b.kind)) return bad(res, 'סוג מסמך לא מוכר.');
    if (b.type === null || b.type === undefined || b.type === '' || (typeof b.type !== 'number' && typeof b.type !== 'string')) return bad(res, 'לא הוגדר סוג המסמך בסאמיט.');
    const typeNum = enumNum(b.type, SUMIT_TYPE_NUM);
    if (typeNum === null) return bad(res, 'סוג המסמך לא מוכר בסאמיט. טען מחדש את סוגי המסמכים במסך מחירון.');
    const cu = b.customer || {};
    if (!str(cu.name, 200)) return bad(res, 'חסר שם לקוח.');
    const items = Array.isArray(b.items) ? b.items.slice(0, 200) : [];
    const pays = Array.isArray(b.payments) ? b.payments.slice(0, 30) : [];
    for (const i of items) if (!str(i.name, 300) || numIn(i.qty, 0.0001, 1e7) === null || numIn(i.price, -1e9, 1e9) === null) return bad(res, 'יש שורה לא תקינה במסמך.');
    for (const p of pays) if (numIn(p.amount, 0.01, 1e9) === null || !PAY_DETAILS[p.method]) return bad(res, 'יש תשלום לא תקין במסמך.');
    if ((b.kind === 'receipt' || b.kind === 'invrec') && !pays.length) return bad(res, 'חסרים פרטי תשלום.');
    if (b.kind !== 'receipt' && !items.length) return bad(res, 'חסרות שורות במסמך.');
    const email = str(b.email, 200);
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return bad(res, 'כתובת אימייל לא תקינה.');
    const refs = pays.map(p => str(p.ref, 60)).filter(Boolean);
    const Details = {
      IsDraft: !!b.draft, Date: null, Customer: sumitCustomer(cu), Type: typeNum, Language: null, Currency: null,
      Description: str(b.description, 500) || null, ExternalReference: str(b.externalRef, 100) || null,
      SendByEmail: email ? { EmailAddress: email, Original: true, SendAsPaymentRequest: b.kind === 'payreq' } : null,
      DueDate: (b.kind === 'payreq' || b.kind === 'invoice') && /^\d{4}-\d{2}-\d{2}$/.test(b.dueDate || '') ? b.dueDate + 'T00:00:00' : null,
      ClosingText: refs.length ? 'אסמכתא: ' + refs.join(', ') : null
    };
    const body = {
      Details,
      Items: items.map(i => ({ Quantity: Number(i.qty), UnitPrice: r2(i.price), TotalPrice: r2(Number(i.qty) * Number(i.price)), Item: { Name: str(i.name, 300), SearchMode: 0 }, Description: null })),
      Payments: pays.map(sumitPayment),
      VATIncluded: false
    };
    const d = await sumitCall('/accounting/documents/create/', body, req.user, b.kind + ' ' + str(cu.name, 80));
    res.json({
      id: d.DocumentID != null ? d.DocumentID : d.EntityID != null ? d.EntityID : null,
      number: d.DocumentNumber != null ? d.DocumentNumber : null,
      url: d.DocumentDownloadURL || d.DownloadURL || null,
      customerId: d.CustomerID != null ? d.CustomerID : null
    });
  } catch (e) { next(e); }
});

/* ---------- SUMIT -> app sync (documents, payment status, customers) ---------- */
const ROOT = 'data/users/team/root';
const SYNC_DOC = 'data/users/team/sumitsync';
let syncRunning = null;
async function readCollection(col) {
  const r = await pool.query('SELECT path, data FROM docs WHERE collection = $1', [col]);
  const out = {}; r.rows.forEach(x => { out[x.path.split('/').pop()] = x.data; }); return out;
}
async function writeDoc(path, data, userId) {
  const i = path.lastIndexOf('/');
  await pool.query(`INSERT INTO docs (path, collection, data, updated_at, updated_by) VALUES ($1, $2, $3::jsonb, now(), $4)
    ON CONFLICT (path) DO UPDATE SET data = EXCLUDED.data, updated_at = now(), updated_by = EXCLUDED.updated_by`, [path, path.slice(0, i), JSON.stringify(data), userId || null]);
}
const isoDay = d => new Date(d).toISOString().slice(0, 10) + 'T00:00:00';
const normName = s => String(s || '').replace(/["'״׳`]/g, '').replace(/בע"?מ|בעמ|ltd\.?/gi, '').replace(/\s+/g, ' ').trim().toLowerCase();
async function syncFromSumit(user, days) {
  if (syncRunning) return syncRunning;
  syncRunning = (async () => {
    const started = Date.now();
    const from = isoDay(Date.now() - Math.max(7, Math.min(3650, days || 365)) * 864e5), to = isoDay(Date.now() + 864e5);
    const list = [];
    for (let page = 0, start = 0, more = true; more && page < 200; page++) {
      const d = await sumitCall('/accounting/documents/list/', { DocumentTypes: [0, 1, 2, 12, 13], DateFrom: from, DateTo: to, IncludeDrafts: false, Paging: { StartIndex: start, PageSize: 100 } }, user, 'sync list ' + start);
      const got = d.Documents || [];
      got.forEach(x => list.push(x));
      start += got.length;
      more = !!d.HasNextPage && got.length > 0;
    }
    const customers = await readCollection(ROOT + '/customers');
    const documents = await readCollection(ROOT + '/documents');
    const bySumitCust = {}, byName = {};
    Object.values(customers).forEach(c => { if (c.sumitId != null && c.sumitId !== '') bySumitCust[String(c.sumitId)] = c; const n = normName(c.name); if (n && !byName[n]) byName[n] = c; });
    const bySumitDoc = {}, byId = {};
    Object.values(documents).forEach(d => { if (d.sumitId != null) bySumitDoc[String(d.sumitId)] = d; byId[d.id] = d; });
    const stats = { found: list.length, newDocs: 0, updatedDocs: 0, closed: 0, newCustomers: 0, linkedCustomers: 0 };
    for (const x of list) {
      const t = enumNum(x.Type, SUMIT_TYPE_NUM), kind = TYPE_KIND[t];
      if (!kind || x.IsDraft) continue;
      const cid = x.CustomerID != null ? String(x.CustomerID) : '';
      let cust = cid ? bySumitCust[cid] : null;
      if (!cust && x.CustomerName) {
        const hit = byName[normName(x.CustomerName)];
        if (hit && (hit.sumitId == null || hit.sumitId === '')) { cust = hit; cust.sumitId = x.CustomerID; cust.updated = Date.now(); bySumitCust[cid] = cust; await writeDoc(ROOT + '/customers/' + cust.id, cust, user && user.id); stats.linkedCustomers++; }
      }
      if (!cust && (cid || x.CustomerName)) {
        cust = { id: 'c' + crypto.randomBytes(6).toString('hex'), name: String(x.CustomerName || ('לקוח ' + cid)).slice(0, 200), companyNumber: '', contact: '', phone: '', email: '', city: '', address: '', zip: '', notes: '',
          sumitId: x.CustomerID != null ? x.CustomerID : null, source: 'sumit', created: Date.now(), updated: Date.now() };
        if (cid) bySumitCust[cid] = cust; byName[normName(cust.name)] = cust;
        await writeDoc(ROOT + '/customers/' + cust.id, cust, user && user.id); stats.newCustomers++;
      }
      const total = Math.round(Number(x.DocumentValue || 0) * 100) / 100;
      const created = x.Date ? Date.parse(x.Date) || Date.now() : Date.now();
      const due = x.DueDate ? String(x.DueDate).slice(0, 10) : '';
      let d = bySumitDoc[String(x.DocumentID)] || (x.ExternalReference && byId[x.ExternalReference]) || null;
      const isNew = !d;
      if (!d) d = { id: 'sd' + x.DocumentID, kind, customerId: cust ? cust.id : null, projectId: null, projectName: String(x.Description || '').slice(0, 120), items: [], payments: [], paid: 0, payLog: [], source: 'sumit', created, emailed: false };
      const snap = o => JSON.stringify(Object.assign({}, o, { sumitSynced: 0 }));
      const before = snap(d);
      Object.assign(d, { kind, sumitId: x.DocumentID, number: x.DocumentNumber != null ? x.DocumentNumber : d.number, url: x.DocumentDownloadURL || d.url || '', payUrl: x.DocumentPaymentURL || d.payUrl || '',
        total: total || d.total || 0, draft: false, dueDate: due || d.dueDate || '', customerId: d.customerId || (cust ? cust.id : null), sumitClosed: !!x.IsClosed, sumitSynced: Date.now() });
      if (!d.created) d.created = created;
      if ((kind === 'payreq' || kind === 'invoice')) {
        if (x.IsClosed) { if ((+d.paid || 0) < d.total - 0.05) { d.payLog = d.payLog || []; d.payLog.push({ amount: Math.round((d.total - (+d.paid || 0)) * 100) / 100, at: Date.now(), method: '', ref: 'נסגר בסאמיט', sumit: true }); d.paid = d.total; stats.closed++; } d.status = 'paid'; }
        else d.status = (+d.paid || 0) > 0.05 ? 'partial' : 'open';
      }
      if (isNew || snap(d) !== before) { await writeDoc(ROOT + '/documents/' + d.id, d, user && user.id); if (isNew) stats.newDocs++; else stats.updatedDocs++; bySumitDoc[String(x.DocumentID)] = d; }
    }
    const result = { at: Date.now(), ms: Date.now() - started, days: days || 365, ok: true, stats };
    await writeDoc(SYNC_DOC, result, user && user.id);
    return result;
  })().catch(async e => {
    const result = { at: Date.now(), ok: false, error: (e && e.message) || 'sync failed' };
    try { await writeDoc(SYNC_DOC, result, user && user.id); } catch (_) {}
    throw e;
  }).finally(() => { syncRunning = null; });
  return syncRunning;
}
/* ---------- SUMIT customers (CRM folder) -> app customers ---------- */
const SYNC_CUST_DOC = 'data/users/team/sumitsynccust';
let custSyncRunning = null;
const firstVal = v => {
  if (v == null) return '';
  if (Array.isArray(v)) { for (const x of v) { const y = firstVal(x); if (y !== '') return y; } return ''; }
  if (typeof v === 'object') return firstVal(v.Name ?? v.Value ?? v.Title ?? v.Text ?? v.ID ?? Object.values(v)[0]);
  return String(v).trim();
};
const PROP_MAP = [
  ['name', /(^|_)(full)?name$|fullname|customername|^שם|title$/i],
  ['companyNumber', /companynumber|company_number|idnumber|taxid|vatid|ח\.?פ|ע\.?מ|תעודת זהות|identifier$/i],
  ['email', /e-?mail/i], ['phone', /phone|mobile|טלפון|נייד/i], ['city', /city|עיר|ישוב/i],
  ['address', /address|street|כתובת|רחוב/i], ['zip', /zip|postal|מיקוד/i], ['contact', /contact|איש קשר/i], ['company', /company(?!.*number)|business|organization|חברה|שם עסק|עסק/i]];
function mapCustomerProps(props) {
  const out = {}; const keys = Object.keys(props || {});
  for (const [field, re] of PROP_MAP) {
    const k = keys.find(k => re.test(k) && !(field === 'name' && /(contact|city|folder|user|owner|file|status|company)/i.test(k)) && !(field === 'address' && /mail/i.test(k)) && !(field === 'phone' && /fax/i.test(k)) && !(field === 'company' && /number|id$/i.test(k)));
    if (k) { const v = firstVal(props[k]); if (v) out[field] = v.slice(0, 200); }
  }
  return out;
}
const digits = s => String(s || '').replace(/\D/g, '');
const CUST_CFG_DOC = 'data/users/team/sumitcustcfg';
async function syncCustomersFromSumit(user, folderHint, folderIds) {
  if (custSyncRunning) return custSyncRunning;
  custSyncRunning = (async () => {
    const started = Date.now();
    const fl = await sumitCall('/crm/schema/listfolders/', { NameFilter: null }, user, 'cust folders');
    const folders = (fl.Folders || []).map(f => ({ id: f.ID, name: String(f.Name || '') }));
    if (Array.isArray(folderIds)) await writeDoc(CUST_CFG_DOC, { folders: folderIds.map(String).slice(0, 20), at: Date.now() }, user && user.id);
    const cfg = (await pool.query('SELECT data FROM docs WHERE path = $1', [CUST_CFG_DOC])).rows[0];
    const chosen = cfg && Array.isArray(cfg.data.folders) && cfg.data.folders.length ? folders.filter(f => cfg.data.folders.includes(String(f.id))) : [];
    const hint = String(folderHint || '').trim();
    const auto = (hint && folders.find(f => String(f.id) === hint || f.name === hint))
      || folders.find(f => /^לקוחות$/.test(f.name.trim())) || folders.find(f => /^customers?$/i.test(f.name.trim()))
      || folders.find(f => /לקוח|customer|client/i.test(f.name));
    const use = chosen.length ? chosen : auto ? [auto] : [];
    if (!use.length) throw new SumitError('לא נמצאה תיקיית לקוחות בסאמיט. בחר תיקיות במסך הלקוחות. התיקיות שנמצאו: ' + (folders.map(f => f.name).join(', ') || 'אין'));
    const folder = { id: use.map(f => f.id).join(','), name: use.map(f => f.name).join(', ') };
    // only pull the chosen folder itself, not its inherited sub-folders (Sumit confirmed IncludeInheritedFolders=true
    // also returns sub-folder contacts, inflating both the customer count and the API usage). Opt in via config.
    const inherit = !!(cfg && cfg.data && cfg.data.includeInherited);
    const fetchAll = async folderParam => {
      const ents = [];
      for (let page = 0, start = 0, more = true; more && page < 300; page++) {
        const d = await sumitCall('/crm/data/listentities/', { Folder: folderParam, IncludeInheritedFolders: inherit, Filters: [], Order: null, Paging: { StartIndex: start, PageSize: 500 }, LoadProperties: true }, user, 'cust list ' + start);
        const got = d.Entities || []; got.forEach(x => ents.push(x)); start += got.length; more = !!d.HasNextPage && got.length > 0;
      }
      return ents;
    };
    const perFolder = [], seenIds = new Set(), ents = [];
    for (const f of use) {
      let list; try { list = await fetchAll(String(f.id)); } catch (e) { list = await fetchAll(f.name); }
      perFolder.push({ id: f.id, name: f.name, count: list.length });
      list.forEach(x => { const k = String(x.ID); if (!seenIds.has(k)) { seenIds.add(k); ents.push(x); } });
    }
    const customers = await readCollection(ROOT + '/customers');
    const idx = { sumit: {}, cn: {}, email: {}, phone: {}, name: {} };
    const index = c => {
      if (c.sumitId != null && c.sumitId !== '') idx.sumit[String(c.sumitId)] = c;
      if (digits(c.companyNumber).length >= 5) idx.cn[digits(c.companyNumber)] = c;
      if (c.email) idx.email[String(c.email).toLowerCase().trim()] = c;
      if (digits(c.phone).length >= 9) idx.phone[digits(c.phone).slice(-9)] = c;
      const n = normName(c.name); if (n) idx.name[n] = c;
    };
    Object.values(customers).forEach(index);
    const stats = { found: ents.length, newCustomers: 0, updated: 0, linked: 0, unchanged: 0, folder: folder.name, perFolder, sampleKeys: [], fallbackNames: [] };
    if (ents[0]) stats.sampleKeys = Object.keys(ents[0].Properties || {}).slice(0, 40);
    let mappedNames = 0;
    for (const en of ents) {
      const m = mapCustomerProps(en.Properties);
      if (m.name) mappedNames++;
      else {
        m.name = m.company || m.contact || m.email || m.phone || ('לקוח ' + en.ID);
        if (stats.fallbackNames.length < 30) stats.fallbackNames.push({ id: en.ID, name: m.name, keys: Object.keys(en.Properties || {}).slice(0, 25).map(k => k + '=' + firstVal(en.Properties[k]).slice(0, 40)) });
      }
      const sid = en.ID != null ? String(en.ID) : '';
      let c = (sid && idx.sumit[sid]) || (digits(m.companyNumber).length >= 5 && idx.cn[digits(m.companyNumber)]) || (m.email && idx.email[m.email.toLowerCase()]) || (digits(m.phone).length >= 9 && idx.phone[digits(m.phone).slice(-9)]) || (m.name && idx.name[normName(m.name)]) || null;
      if (c && c.sumitId != null && c.sumitId !== '' && sid && String(c.sumitId) !== sid) c = null;
      if (!c) {
        c = { id: 'c' + crypto.randomBytes(6).toString('hex'), name: m.name, companyNumber: m.companyNumber || '', contact: m.contact || '', phone: m.phone || '', email: m.email || '', city: m.city || '', address: m.address || '', zip: m.zip || '', notes: '', sumitId: en.ID, source: 'sumit', created: Date.now(), updated: Date.now() };
        await writeDoc(ROOT + '/customers/' + c.id, c, user && user.id); index(c); stats.newCustomers++; continue;
      }
      const before = JSON.stringify(c);
      const wasLinked = c.sumitId != null && c.sumitId !== '';
      if (!wasLinked && sid) c.sumitId = en.ID;
      for (const f of ['name', 'companyNumber', 'phone', 'email', 'city', 'address', 'zip', 'contact']) if (m[f] && m[f] !== c[f] && !(f === 'name' && !mapCustomerProps(en.Properties).name)) c[f] = m[f];
      if (JSON.stringify(c) !== before) { c.updated = Date.now(); await writeDoc(ROOT + '/customers/' + c.id, c, user && user.id); index(c); if (!wasLinked) stats.linked++; else stats.updated++; }
      else stats.unchanged++;
    }
    stats.mappedNames = mappedNames;
    const result = { at: Date.now(), ms: Date.now() - started, ok: true, stats, folders };
    await writeDoc(SYNC_CUST_DOC, result, user && user.id);
    return result;
  })().catch(async e => {
    try { await writeDoc(SYNC_CUST_DOC, { at: Date.now(), ok: false, error: (e && e.message) || 'sync failed' }, user && user.id); } catch (_) {}
    throw e;
  }).finally(() => { custSyncRunning = null; });
  return custSyncRunning;
}
app.post('/api/sumit/synccustomers', auth, csrf, express.json({ limit: '10kb' }), async (req, res, next) => {
  try { const b = req.body || {}; res.json(await syncCustomersFromSumit(req.user, b.folder, Array.isArray(b.folders) ? b.folders : undefined)); } catch (e) { next(e); }
});
app.get('/api/sumit/custfolders', auth, async (req, res, next) => {
  try {
    const fl = await sumitCall('/crm/schema/listfolders/', { NameFilter: null }, req.user, 'cust folders');
    const cfg = (await pool.query('SELECT data FROM docs WHERE path = $1', [CUST_CFG_DOC])).rows[0];
    res.json({ folders: (fl.Folders || []).map(f => ({ id: f.ID, name: String(f.Name || '') })), selected: cfg ? cfg.data.folders || [] : [] });
  } catch (e) { next(e); }
});
app.get('/api/sumit/synccuststatus', auth, async (req, res, next) => {
  try { const r = await pool.query('SELECT data FROM docs WHERE path = $1', [SYNC_CUST_DOC]); res.json(r.rows[0] ? r.rows[0].data : null); } catch (e) { next(e); }
});
app.post('/api/sumit/sync', auth, csrf, express.json({ limit: '10kb' }), async (req, res, next) => {
  try { const days = numIn(req.body && req.body.days, 7, 3650) || 365; res.json(await syncFromSumit(req.user, days)); } catch (e) { next(e); }
});
app.get('/api/sumit/syncstatus', auth, async (req, res, next) => {
  try { const r = await pool.query('SELECT data FROM docs WHERE path = $1', [SYNC_DOC]); res.json(r.rows[0] ? r.rows[0].data : null); } catch (e) { next(e); }
});

/* ---------- static app ---------- */
const noCache = res => res.setHeader('Cache-Control', 'no-cache');
/* ======================= RMM: manage computers you are authorized to manage =======================
   An openly-installed agent (a named Windows scheduled task) enrolls with a key, reports status, and
   runs commands queued by an admin. Every command is logged on the server (who, when, what, output). */

let AGENT_PS1 = '# agent template missing on server';
let AGENT_VER = '0';
try { AGENT_PS1 = fs.readFileSync(path.join(__dirname, 'agent', 'toranit-agent.ps1'), 'utf8'); const mv = AGENT_PS1.match(/\$Ver\s*=\s*'([^']+)'/); if (mv) AGENT_VER = mv[1]; } catch (e) {}
let SETUP_EXE = null;
try { SETUP_EXE = fs.readFileSync(path.join(__dirname, 'agent', 'installer', 'ToranitAgentSetup.exe')); } catch (e) {}
const SETUP_KEY_PH = Buffer.from('ek_0000000000000000000000000000000000000000', 'utf16le'); // placeholder patched per enroll key
const ENROLL_COL = 'data/users/team/enrollkeys';
const DEV_COL = 'data/users/team/devices';
const devCmdCol = id => 'data/users/team/devcmds/' + id;
const HEX = n => crypto.randomBytes(n).toString('hex');
const DEV_OFFLINE_MS = 150e3;            // no heartbeat for 2.5 min => offline
const CMD_MAX_OUT = 60 * 1024;           // keep command output bounded
const devOnline = d => Date.now() - (d.lastSeen || 0) < DEV_OFFLINE_MS;
const pubDevice = d => ({ id: d.id, name: d.name || d.hostname || d.id, hostname: d.hostname || '', os: d.os || '', customerId: d.customerId || null,
  created: d.created, lastSeen: d.lastSeen || null, online: devOnline(d), agentVer: d.agentVer || '', ip: d.ip || '', note: d.note || '',
  metrics: d.metrics || null, software: d.software ? d.software.length : 0, updates: d.updates || null,
  vncReady: !!d.vncReady, vncLog: d.vncLog || '', consent: d.consent || null });

/* enrollment keys (one per customer/site, reusable to enroll many machines) */
app.get('/api/enrollkeys', auth, async (req, res, next) => {
  try { const r = await pool.query('SELECT data FROM docs WHERE collection = $1', [ENROLL_COL]);
    res.json(r.rows.map(x => ({ id: x.data.id, label: x.data.label, key: x.data.key || null, customerId: x.data.customerId || null, created: x.data.created, devices: x.data.devices || 0 }))); } catch (e) { next(e); }
});
app.post('/api/enrollkeys', auth, csrf, express.json({ limit: '4kb' }), async (req, res, next) => {
  try {
    const id = HEX(8), key = 'ek_' + HEX(20);
    const data = { id, hash: sha256(key), key, label: str(req.body && req.body.label, 60) || 'אתר חדש', customerId: str(req.body && req.body.customerId, 40) || null, created: Date.now(), by: req.user.id, devices: 0 };
    await writeDoc(ENROLL_COL + '/' + id, data, req.user.id);
    res.json({ id, key, label: data.label });
  } catch (e) { next(e); }
});
/* a ready-to-run installer file, served as a download (admin only) */
app.get('/api/enrollkeys/:id/install.cmd', auth, async (req, res, next) => {
  try {
    if (!can(req, 'devices', 2)) return denied(res);
    if (!/^[a-f0-9]{16}$/.test(req.params.id)) return bad(res, 'bad id');
    const row = (await pool.query('SELECT data FROM docs WHERE path = $1', [ENROLL_COL + '/' + req.params.id])).rows[0];
    if (!row || !row.data.key) return res.status(404).json({ code: 'not_found', message: 'המפתח לא נמצא' });
    const base = (req.get('X-Forwarded-Proto') || req.protocol) + '://' + req.get('host');
    const url = base + '/api/agent/install.ps1?key=' + row.data.key;
    const safe = (row.data.label || 'site').replace(/[^\w\u0590-\u05FF .-]/g, '').slice(0, 40) || 'site';
    const cmd = [
      '@echo off', 'chcp 65001>nul', 'title Toranit Agent',
      'net session >nul 2>&1 || (powershell -NoProfile -Command "Start-Process \'%~f0\' -Verb RunAs" & exit /b)',
      'echo Installing Toranit Agent...',
      'powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; iwr \'' + url + '\' -OutFile ($env:TEMP+\'\\toranit-agent.ps1\'); & ($env:TEMP+\'\\toranit-agent.ps1\')"',
      'echo.', 'echo Done. You can close this window.', 'pause'
    ].join('\r\n');
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', 'attachment; filename="Toranit-Agent.cmd"; filename*=UTF-8\'\'' + encodeURIComponent('התקנת-סוכן-' + safe + '.cmd'));
    res.send(cmd);
  } catch (e) { next(e); }
});

/* a real Windows installer (.exe) with a setup wizard; the enroll key is patched into the template per download */
app.get('/api/enrollkeys/:id/setup.exe', auth, async (req, res, next) => {
  try {
    if (!can(req, 'devices', 2)) return denied(res);
    if (!/^[a-f0-9]{16}$/.test(req.params.id)) return bad(res, 'bad id');
    const row = (await pool.query('SELECT data FROM docs WHERE path = $1', [ENROLL_COL + '/' + req.params.id])).rows[0];
    if (!row || !row.data.key) return res.status(404).json({ code: 'not_found', message: 'המפתח לא נמצא' });
    if (!SETUP_EXE) return res.status(503).json({ code: 'unavailable', message: 'קובץ ההתקנה אינו זמין בשרת (העלה גרסה חדשה)' });
    const rk = Buffer.from(row.data.key, 'utf16le');
    if (rk.length !== SETUP_KEY_PH.length) return res.status(500).json({ code: 'error', message: 'bad key length' });
    const buf = Buffer.from(SETUP_EXE); // clone the cached template
    const idx = buf.indexOf(SETUP_KEY_PH);
    if (idx < 0) return res.status(500).json({ code: 'error', message: 'installer template has no key slot' });
    rk.copy(buf, idx);
    const safe = (row.data.label || 'site').replace(/[^\w֐-׿ .-]/g, '').slice(0, 40) || 'site';
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', 'attachment; filename="Toranit-Setup.exe"; filename*=UTF-8\'\'' + encodeURIComponent('התקנה-' + safe + '.exe'));
    res.send(buf);
  } catch (e) { next(e); }
});
app.delete('/api/enrollkeys/:id', auth, csrf, async (req, res, next) => {
  try { if (!/^[a-f0-9]{16}$/.test(req.params.id)) return bad(res, 'bad id'); await pool.query('DELETE FROM docs WHERE path = $1', [ENROLL_COL + '/' + req.params.id]); res.json({ ok: true }); } catch (e) { next(e); }
});

/* agent authentication: Bearer ag_<hex>, resolves to a device */
const agentHits = new Map();
function agentRate(req, res) {
  const ip = req.ip || 'x', now = Date.now(), h = (agentHits.get(ip) || []).filter(t => now - t < 60e3); h.push(now); agentHits.set(ip, h);
  if (h.length > 120) { res.status(429).json({ code: 'rate_limited', message: 'too many requests' }); return false; }
  return true;
}
async function agentAuth(req, res, next) {
  if (!agentRate(req, res)) return;
  const m = /^Bearer\s+(ag_[a-f0-9]{48})$/.exec(String(req.get('Authorization') || ''));
  if (!m) return res.status(401).json({ code: 'unauthenticated', message: 'agent token missing' });
  try {
    const r = await pool.query("SELECT path, data FROM docs WHERE collection = $1 AND data->>'tokenHash' = $2", [DEV_COL, sha256(m[1])]);
    if (!r.rows[0]) return res.status(401).json({ code: 'unauthenticated', message: 'unknown agent' });
    req.device = r.rows[0].data; next();
  } catch (e) { next(e); }
}
const clientIp = req => String(req.ip || '').replace(/^::ffff:/, '').slice(0, 45);

/* enroll a machine with a site key -> returns a per-device token (shown only once) */
app.post('/api/agent/enroll', express.json({ limit: '8kb' }), async (req, res, next) => {
  if (!agentRate(req, res)) return;
  try {
    const b = req.body || {}, m = /^(ek_[a-f0-9]{40})$/.exec(String(b.key || ''));
    if (!m) return res.status(401).json({ code: 'unauthenticated', message: 'bad enroll key' });
    const ek = (await pool.query("SELECT data FROM docs WHERE collection = $1 AND data->>'hash' = $2", [ENROLL_COL, sha256(m[1])])).rows[0];
    if (!ek) return res.status(401).json({ code: 'unauthenticated', message: 'enroll key revoked' });
    const machineId = str(b.machineId, 80), hostname = str(b.hostname, 80);
    let dev = machineId ? (await pool.query("SELECT data FROM docs WHERE collection = $1 AND data->>'enrollId' = $2 AND data->>'machineId' = $3", [DEV_COL, ek.data.id, machineId])).rows[0] : null;
    const token = 'ag_' + HEX(24);
    if (dev) { dev = dev.data; dev.tokenHash = sha256(token); dev.hostname = hostname || dev.hostname; dev.os = str(b.os, 120) || dev.os; dev.agentVer = str(b.agentVer, 20); dev.ip = clientIp(req); dev.lastSeen = Date.now(); }
    else {
      dev = { id: HEX(10), enrollId: ek.data.id, customerId: ek.data.customerId || null, machineId, tokenHash: sha256(token),
        name: hostname, hostname, os: str(b.os, 120), agentVer: str(b.agentVer, 20), ip: clientIp(req), created: Date.now(), lastSeen: Date.now(), metrics: null };
      const d = ek.data; d.devices = (d.devices || 0) + 1; await writeDoc(ENROLL_COL + '/' + d.id, d, null);
    }
    if (b.consent && typeof b.consent === 'object' && !dev.consent) {
      dev.consent = { accepted: !!b.consent.accepted, at: str(b.consent.at, 40), user: str(b.consent.user, 120), host: str(b.consent.host, 80), via: str(b.consent.via, 40) };
    }
    await writeDoc(DEV_COL + '/' + dev.id, dev, null);
    res.json({ deviceId: dev.id, token, interval: 30 });
  } catch (e) { next(e); }
});

/* heartbeat: report metrics, receive any queued commands */
app.post('/api/agent/beat', agentAuth, express.json({ limit: '256kb' }), async (req, res, next) => {
  try {
    const b = req.body || {}, dev = req.device;
    dev.lastSeen = Date.now(); dev.ip = clientIp(req); if (b.agentVer) dev.agentVer = str(b.agentVer, 20);
    if (b.metrics && typeof b.metrics === 'object') dev.metrics = Object.assign({}, b.metrics, { at: Date.now() });
    if (Array.isArray(b.software)) dev.software = b.software.slice(0, 1000).map(x => ({ n: str(x && x.n, 120), v: str(x && x.v, 40), p: str(x && x.p, 80) })).filter(x => x.n);
    if (b.updates && typeof b.updates === 'object') dev.updates = { count: +b.updates.count || 0, titles: Array.isArray(b.updates.titles) ? b.updates.titles.slice(0, 50).map(t => str(t, 160)) : [], at: Date.now() };
    if (b.vncPass) dev.vncPass = str(b.vncPass, 32);
    if (b.vncReady != null) dev.vncReady = !!b.vncReady;
    if (b.vncLog != null) dev.vncLog = str(b.vncLog, 2000);
    await writeDoc(DEV_COL + '/' + dev.id, dev, null);
    // long-poll: hold the request briefly and return as soon as a command is queued, so the console feels instant
    const grab = async () => {
      const q = await pool.query("SELECT path, data FROM docs WHERE collection = $1 AND data->>'status' = 'queued' ORDER BY path LIMIT 20", [devCmdCol(dev.id)]);
      const out = [];
      for (const row of q.rows) { const c = row.data; c.status = 'sent'; c.sentAt = Date.now(); await writeDoc(row.path, c, null); out.push({ id: c.id, cmd: c.cmd, shell: c.shell || 'powershell', timeout: c.timeout || 120 }); }
      return out;
    };
    let aborted = false; res.on('close', () => { aborted = true; });
    const vncWanted = () => { const s = remoteSess.get(dev.id); return !!(s && s.vnc && Date.now() < s.until); };
    let cmds = await grab();
    const deadline = Date.now() + 25000;
    while (!cmds.length && !vncWanted() && Date.now() < deadline && !aborted) {
      await new Promise(r => setTimeout(r, 1200));
      cmds = await grab();
    }
    if (aborted || res.writableEnded) return;
    res.json({ commands: cmds, interval: 1, vnc: vncWanted(), agentVer: AGENT_VER });
  } catch (e) { next(e); }
});

/* agent posts a command result */
app.post('/api/agent/result', agentAuth, express.json({ limit: '256kb' }), async (req, res, next) => {
  try {
    const b = req.body || {}, dev = req.device, id = str(b.id, 40);
    if (!/^[a-f0-9]{1,40}$/.test(id)) return bad(res, 'bad id');
    const row = (await pool.query('SELECT path, data FROM docs WHERE path = $1', [devCmdCol(dev.id) + '/' + id])).rows[0];
    if (!row) return res.json({ ok: true });
    const c = row.data; c.status = b.exit === 0 || b.status === 'done' ? 'done' : 'error';
    c.exit = Number.isFinite(+b.exit) ? +b.exit : null;
    let ob = b.output, os = typeof ob === 'string' ? ob : (ob == null ? '' : (() => { try { return JSON.stringify(ob, null, 2); } catch (e) { return String(ob); } })());
    c.output = os.slice(0, CMD_MAX_OUT); c.finished = Date.now();
    await writeDoc(row.path, c, null);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* ---- admin: devices & commands (permission module "devices", enforced by ROUTE_RULES) ---- */
app.get('/api/devices', auth, async (req, res, next) => {
  try { const r = await pool.query('SELECT data FROM docs WHERE collection = $1', [DEV_COL]);
    res.json({ devices: r.rows.map(x => pubDevice(x.data)).sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0)) }); } catch (e) { next(e); }
});
const devId = id => /^[a-f0-9]{20}$/.test(id);
app.get('/api/devices/:id', auth, async (req, res, next) => {
  try { if (!devId(req.params.id)) return bad(res, 'bad id');
    const d = (await pool.query('SELECT data FROM docs WHERE path = $1', [DEV_COL + '/' + req.params.id])).rows[0];
    if (!d) return res.status(404).json({ code: 'not_found', message: 'המחשב לא נמצא' });
    const cmds = (await pool.query('SELECT data FROM docs WHERE collection = $1 ORDER BY path DESC LIMIT 100', [devCmdCol(req.params.id)])).rows.map(x => x.data).sort((a, b) => (b.at || 0) - (a.at || 0));
    res.json({ device: Object.assign(pubDevice(d.data), { software: d.data.software || [] }), commands: cmds });
  } catch (e) { next(e); }
});
app.put('/api/devices/:id', auth, csrf, express.json({ limit: '4kb' }), async (req, res, next) => {
  try { if (!devId(req.params.id)) return bad(res, 'bad id');
    const row = (await pool.query('SELECT data FROM docs WHERE path = $1', [DEV_COL + '/' + req.params.id])).rows[0];
    if (!row) return res.status(404).json({ code: 'not_found', message: 'המחשב לא נמצא' });
    const d = row.data, b = req.body || {};
    if (b.name != null) d.name = str(b.name, 80); if (b.note != null) d.note = str(b.note, 300); if (b.customerId !== undefined) d.customerId = str(b.customerId, 40) || null;
    await writeDoc(DEV_COL + '/' + d.id, d, req.user.id); res.json({ ok: true });
  } catch (e) { next(e); }
});
app.delete('/api/devices/:id', auth, csrf, async (req, res, next) => {
  try { if (!devId(req.params.id)) return bad(res, 'bad id');
    await pool.query('DELETE FROM docs WHERE path = $1', [DEV_COL + '/' + req.params.id]);
    await pool.query('DELETE FROM docs WHERE collection = $1', [devCmdCol(req.params.id)]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.get('/api/devices/:id/cmds', auth, async (req, res, next) => {
  try { if (!devId(req.params.id)) return bad(res, 'bad id');
    const r = await pool.query('SELECT data FROM docs WHERE collection = $1 ORDER BY path DESC LIMIT 100', [devCmdCol(req.params.id)]);
    res.json({ commands: r.rows.map(x => x.data).sort((a, b) => (b.at || 0) - (a.at || 0)) });
  } catch (e) { next(e); }
});
const CMD_SHELLS = { powershell: 1, cmd: 1, software: 1, updates: 1, sysinfo: 1 };
app.post('/api/devices/:id/cmd', auth, csrf, express.json({ limit: '32kb' }), async (req, res, next) => {
  try { if (!devId(req.params.id)) return bad(res, 'bad id');
    const d = (await pool.query('SELECT data FROM docs WHERE path = $1', [DEV_COL + '/' + req.params.id])).rows[0];
    if (!d) return res.status(404).json({ code: 'not_found', message: 'המחשב לא נמצא' });
    const b = req.body || {}, shell = CMD_SHELLS[b.shell] ? b.shell : 'powershell';
    const cmd = ['software', 'updates', 'sysinfo'].includes(shell) ? shell : str(b.cmd, 8000);
    if (!cmd) return bad(res, 'הפקודה ריקה');
    const id = HEX(10), rec = { id, deviceId: d.data.id, cmd, shell, status: 'queued', by: req.user.id, byName: req.user.name || req.user.email, at: Date.now(), timeout: Math.min(900, Math.max(5, +b.timeout || 120)) };
    await writeDoc(devCmdCol(d.data.id) + '/' + id, rec, req.user.id);
    res.json({ ok: true, id });
  } catch (e) { next(e); }
});

/* serve the agent installer, keyed. The key must be valid; rate-limited. Inspect it before running. */
app.get('/api/agent/install.ps1', async (req, res, next) => {
  if (!agentRate(req, res)) return;
  try {
    const m = /^(ek_[a-f0-9]{40})$/.exec(String(req.query.key || ''));
    const ok = m && (await pool.query("SELECT 1 FROM docs WHERE collection = $1 AND data->>'hash' = $2", [ENROLL_COL, sha256(m[1])])).rows[0];
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    if (!ok) return res.status(401).send('# enroll key is missing or was revoked. Create a new one in the app under Computers (RMM).');
    const base = (req.get('X-Forwarded-Proto') || req.protocol) + '://' + req.get('host');
    res.send('﻿' + AGENT_PS1.replace('@@SERVER@@', base).replace('@@KEY@@', m[1]));
  } catch (e) { next(e); }
});

/* self-update: an enrolled agent fetches the latest script using its own device token (no enroll key needed) */
app.get('/api/agent/self.ps1', agentAuth, async (req, res, next) => {
  try {
    const base = (req.get('X-Forwarded-Proto') || req.protocol) + '://' + req.get('host');
    let key = '';
    try { const ek = (await pool.query('SELECT data FROM docs WHERE path = $1', [ENROLL_COL + '/' + req.device.enrollId])).rows[0]; if (ek && ek.data && ek.data.key) key = ek.data.key; } catch (e) {}
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send('﻿' + AGENT_PS1.replace('@@SERVER@@', base).replace('@@KEY@@', key));
  } catch (e) { next(e); }
});

/* ---- host the VNC installer (MSI) on this server; the agent downloads it from here ---- */
const vncMsiPath = arch => path.join(UPLOAD_DIR, 'vncmsi-' + (arch === '32' ? '32' : '64') + '.msi');
app.get('/api/agent/vncmsi', (req, res) => {
  if (!agentRate(req, res)) return;
  const p = vncMsiPath(req.query.arch === '32' ? '32' : '64');
  if (!fs.existsSync(p)) return res.status(404).end();
  res.setHeader('Content-Type', 'application/octet-stream'); res.sendFile(p);
});
app.get('/api/vncmsi/status', auth, (req, res) => {
  if (!can(req, 'devices', 2)) return denied(res);
  const stat = p => { try { return fs.statSync(p).size; } catch (e) { return 0; } };
  res.json({ msi64: stat(vncMsiPath('64')), msi32: stat(vncMsiPath('32')) });
});
app.post('/api/vncmsi', auth, csrf, express.raw({ type: () => true, limit: '30mb' }), (req, res, next) => {
  try {
    if (!can(req, 'devices', 2)) return denied(res);
    const arch = req.query.arch === '32' ? '32' : '64';
    if (!Buffer.isBuffer(req.body) || req.body.length < 100000) return bad(res, 'הקובץ ריק או קטן מדי');
    if (!(req.body[0] === 0xD0 && req.body[1] === 0xCF && req.body[2] === 0x11)) return bad(res, 'זה לא נראה כמו קובץ MSI תקין (צריך קובץ .msi של TightVNC)');
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    fs.writeFileSync(vncMsiPath(arch), req.body);
    res.json({ ok: true, size: req.body.length, arch });
  } catch (e) { next(e); }
});

/* ---- RMM part 2: scripts library, bulk run, smart alerts ---- */
const SCRIPT_COL = 'data/users/team/scripts';
app.get('/api/scripts', auth, async (req, res, next) => {
  try { const r = await pool.query('SELECT data FROM docs WHERE collection = $1', [SCRIPT_COL]);
    res.json({ scripts: r.rows.map(x => x.data).sort((a, b) => String(a.name).localeCompare(String(b.name), 'he')) }); } catch (e) { next(e); }
});
app.post('/api/scripts', auth, csrf, express.json({ limit: '32kb' }), async (req, res, next) => {
  try {
    const b = req.body || {}, id = /^[a-f0-9]{10}$/.test(String(b.id || '')) ? b.id : HEX(5);
    const shell = ['powershell', 'cmd'].includes(b.shell) ? b.shell : 'powershell';
    const cmd = str(b.cmd, 8000), name = str(b.name, 80);
    if (!name || !cmd) return bad(res, 'חסר שם או תוכן לסקריפט');
    const rec = { id, name, shell, cmd, note: str(b.note, 200), updated: Date.now(), by: req.user.id };
    await writeDoc(SCRIPT_COL + '/' + id, rec, req.user.id); res.json({ ok: true, id });
  } catch (e) { next(e); }
});
app.delete('/api/scripts/:id', auth, csrf, async (req, res, next) => {
  try { if (!/^[a-f0-9]{10}$/.test(req.params.id)) return bad(res, 'bad id'); await pool.query('DELETE FROM docs WHERE path = $1', [SCRIPT_COL + '/' + req.params.id]); res.json({ ok: true }); } catch (e) { next(e); }
});

/* run a command on many devices at once */
app.post('/api/devices/cmd-bulk', auth, csrf, express.json({ limit: '32kb' }), async (req, res, next) => {
  try {
    const b = req.body || {}, ids = Array.isArray(b.ids) ? b.ids.filter(devId).slice(0, 500) : [];
    if (!ids.length) return bad(res, 'לא נבחרו מחשבים');
    const shell = CMD_SHELLS[b.shell] ? b.shell : 'powershell';
    const cmd = ['software', 'updates', 'sysinfo'].includes(shell) ? shell : str(b.cmd, 8000);
    if (!cmd) return bad(res, 'הפקודה ריקה');
    const timeout = Math.min(900, Math.max(5, +b.timeout || 120));
    let n = 0;
    for (const id of ids) {
      const d = (await pool.query('SELECT 1 FROM docs WHERE path = $1', [DEV_COL + '/' + id])).rows[0]; if (!d) continue;
      const cid = HEX(10);
      await writeDoc(devCmdCol(id) + '/' + cid, { id: cid, deviceId: id, cmd, shell, status: 'queued', by: req.user.id, byName: req.user.name || req.user.email, at: Date.now(), timeout, bulk: true }, req.user.id);
      n++;
    }
    res.json({ ok: true, queued: n });
  } catch (e) { next(e); }
});

/* smart alerts: thresholds evaluated on the server, with email/WhatsApp notification */
const ALERT_DEFAULTS = { enabled: false, offlineMin: 15, diskPct: 10, updatesMin: 0, email: '', wa: '', channels: { email: true, wa: false } };
async function mailRaw(to, subject, text) {
  const m = await getSecret('mail'); if (!m || !m.pass) throw new Error('mail not configured');
  await smtpOf(m).sendMail({ from: (m.fromName ? '"' + m.fromName.replace(/"/g, '') + '" ' : '') + '<' + (m.fromEmail || m.user) + '>', to, subject, text, replyTo: m.fromEmail || m.user });
}
app.get('/api/rmm/alerts', auth, async (req, res, next) => {
  try { const a = (await getSecret('rmmalerts')) || {}; const { state, ...pub } = a; res.json(Object.assign({}, ALERT_DEFAULTS, pub)); } catch (e) { next(e); }
});
app.put('/api/rmm/alerts', auth, csrf, express.json({ limit: '8kb' }), async (req, res, next) => {
  try {
    const b = req.body || {}, cur = (await getSecret('rmmalerts')) || {};
    const a = Object.assign({}, ALERT_DEFAULTS, cur, {
      enabled: !!b.enabled,
      offlineMin: Math.min(1440, Math.max(2, +b.offlineMin || 15)),
      diskPct: Math.min(50, Math.max(0, +b.diskPct || 0)),
      updatesMin: Math.min(999, Math.max(0, +b.updatesMin || 0)),
      email: str(b.email, 200), wa: waDigits(b.wa),
      channels: { email: !!(b.channels && b.channels.email), wa: !!(b.channels && b.channels.wa) }
    });
    a.state = cur.state || {};
    await setSecret('rmmalerts', a); const { state, ...pub } = a; res.json(pub);
  } catch (e) { next(e); }
});
async function notifyAlert(a, title, body) {
  const full = 'Toranit RMM: ' + title + '\n' + body;
  if (a.channels.email && a.email) { try { await mailRaw(a.email, 'Toranit RMM: ' + title, body); } catch (e) { console.log('alert mail failed:', e.message); } }
  if (a.channels.wa && a.wa) { try { const w = await getSecret('wa'); if (w && w.token && w.phoneNumberId) await waSend(w, a.wa, { type: 'text', text: { body: full.slice(0, 1000) } }); } catch (e) { console.log('alert wa failed:', e.message); } }
}
let alertRunning = false;
async function checkAlerts() {
  if (alertRunning) return; alertRunning = true;
  try {
    const a = await getSecret('rmmalerts'); if (!a || !a.enabled) return;
    a.state = a.state || {}; const now = Date.now(); let changed = false;
    const rows = (await pool.query('SELECT data FROM docs WHERE collection = $1', [DEV_COL])).rows.map(x => x.data);
    const live = new Set();
    for (const d of rows) {
      live.add(d.id); const st = a.state[d.id] || (a.state[d.id] = {});
      const name = d.name || d.hostname || d.id;
      // offline
      const offline = now - (d.lastSeen || 0) > a.offlineMin * 60e3;
      if (offline && !st.offline) { st.offline = true; changed = true; await notifyAlert(a, 'מחשב מנותק', name + ' לא דיווח יותר מ-' + a.offlineMin + ' דקות.'); }
      else if (!offline && st.offline) { st.offline = false; changed = true; }
      // disk low (check all disks)
      if (a.diskPct > 0 && d.metrics) {
        const disks = d.metrics.disks || (d.metrics.diskTotal ? [{ drive: 'C:', free: d.metrics.diskFree, total: d.metrics.diskTotal }] : []);
        const low = disks.filter(x => x.total && (x.free / x.total) * 100 < a.diskPct);
        if (low.length && !st.disk) { st.disk = true; changed = true; await notifyAlert(a, 'דיסק כמעט מלא', name + ': ' + low.map(x => x.drive + ' ' + Math.round(x.free / x.total * 100) + '% פנוי').join(', ')); }
        else if (!low.length && st.disk) { st.disk = false; changed = true; }
      }
      // pending updates
      if (a.updatesMin > 0 && d.updates && d.updates.count >= a.updatesMin) {
        if (!st.updates) { st.updates = true; changed = true; await notifyAlert(a, 'עדכונים ממתינים', name + ': ' + d.updates.count + ' עדכוני Windows ממתינים.'); }
      } else if (st.updates) { st.updates = false; changed = true; }
    }
    for (const id of Object.keys(a.state)) if (!live.has(id)) { delete a.state[id]; changed = true; }
    if (changed) await setSecret('rmmalerts', a);
  } catch (e) { console.log('checkAlerts error:', e.message); }
  finally { alertRunning = false; }
}
setTimeout(checkAlerts, 60e3).unref(); setInterval(checkAlerts, 5 * 60e3).unref();

/* ---- RMM remote screen view + control ----
   The SYSTEM agent runs commands. A separate user-session helper captures the screen and injects
   mouse/keyboard. Frames and input live in memory only (transient). Control requires devices:2. */
const screens = new Map();      // deviceId -> { buf, at }
const remoteSess = new Map();   // deviceId -> { until, inputs: [] }
const REMOTE_TTL = 30000;       // a session stays active this long after the last admin activity
const FRAME_TTL = 60000;        // drop stale frames
setInterval(() => { const now = Date.now();
  for (const [k, v] of screens) if (now - v.at > FRAME_TTL) screens.delete(k);
  for (const [k, v] of remoteSess) if (now > v.until) remoteSess.delete(k);
}, 30000).unref();
const sessActive = id => { const s = remoteSess.get(id); return !!(s && Date.now() < s.until); };

/* helper uploads a screen frame (JPEG) */
app.post('/api/agent/screen', agentAuth, express.raw({ type: () => true, limit: '4mb' }), (req, res) => {
  if (Buffer.isBuffer(req.body) && req.body.length > 100) screens.set(req.device.id, { buf: req.body, at: Date.now() });
  res.json({ active: sessActive(req.device.id) });
});
/* helper long-polls for control state + pending input events */
app.post('/api/agent/remote', agentAuth, express.json({ limit: '8kb' }), async (req, res) => {
  const id = req.device.id;
  let aborted = false; res.on('close', () => { aborted = true; });
  const take = () => { const s = remoteSess.get(id); if (s && Date.now() < s.until) { const ev = s.inputs; s.inputs = []; return { active: true, inputs: ev }; } return { active: false, inputs: [] }; };
  let r = take();
  const deadline = Date.now() + 25000;
  while (!r.active && !r.inputs.length && Date.now() < deadline && !aborted) { await new Promise(x => setTimeout(x, 400)); r = take(); }
  if (aborted || res.writableEnded) return;
  res.json(Object.assign(r, { interval: r.active ? 120 : 1, agentVer: AGENT_VER }));
});

/* admin: view the latest frame (control permission) */
app.get('/api/devices/:id/screen', auth, (req, res) => {
  if (!can(req, 'devices', 2)) return denied(res);
  if (!devId(req.params.id)) return bad(res, 'bad id');
  const f = screens.get(req.params.id);
  if (!f) return res.status(404).json({ code: 'not_found', message: 'no frame' });
  const s = remoteSess.get(req.params.id); if (s) s.until = Date.now() + REMOTE_TTL; // viewing keeps the session alive
  res.setHeader('Content-Type', 'image/jpeg'); res.setHeader('Cache-Control', 'no-store'); res.send(f.buf);
});
/* admin: the per-machine VNC password, for the browser to pass to noVNC automatically */
app.get('/api/devices/:id/vncpass', auth, async (req, res, next) => {
  try {
    if (!can(req, 'devices', 2)) return denied(res);
    if (!devId(req.params.id)) return bad(res, 'bad id');
    const d = (await pool.query('SELECT data FROM docs WHERE path = $1', [DEV_COL + '/' + req.params.id])).rows[0];
    if (!d) return res.status(404).json({ code: 'not_found', message: 'המחשב לא נמצא' });
    res.json({ pass: d.data.vncPass || '', ready: !!d.data.vncReady });
  } catch (e) { next(e); }
});
/* admin: start/stop a session and push input events */
const INPUT_TYPES = { move: 1, click: 1, down: 1, up: 1, dbl: 1, scroll: 1, key: 1, text: 1 };
app.post('/api/devices/:id/remote', auth, csrf, express.json({ limit: '32kb' }), async (req, res, next) => {
  try {
    if (!can(req, 'devices', 2)) return denied(res);
    if (!devId(req.params.id)) return bad(res, 'bad id');
    const id = req.params.id, b = req.body || {}, action = b.action;
    if (action === 'stop') { remoteSess.delete(id); return res.json({ ok: true, active: false }); }
    let s = remoteSess.get(id); if (!s) { s = { until: 0, inputs: [] }; remoteSess.set(id, s); }
    s.until = Date.now() + REMOTE_TTL;
    if (Array.isArray(b.events)) {
      for (const e of b.events.slice(0, 100)) {
        if (!e || !INPUT_TYPES[e.t]) continue;
        const ev = { t: e.t };
        if (e.x != null) ev.x = Math.max(0, Math.min(1, +e.x)); if (e.y != null) ev.y = Math.max(0, Math.min(1, +e.y));
        if (e.btn) ev.btn = e.btn === 'right' ? 'right' : 'left';
        if (e.d != null) ev.d = Math.max(-10, Math.min(10, Math.round(+e.d)));
        if (e.key != null) ev.key = String(e.key).slice(0, 40);
        if (e.text != null) ev.text = String(e.text).slice(0, 500);
        s.inputs.push(ev);
      }
      if (s.inputs.length > 400) s.inputs = s.inputs.slice(-400);
    }
    const f = screens.get(id);
    res.json({ ok: true, active: true, hasFrame: !!f, frameAge: f ? Date.now() - f.at : null });
  } catch (e) { next(e); }
});

/* in-app update: the app drops a request file, the host (systemd path unit, see install.sh) runs cameras-update */
const CONTROL_DIR = process.env.CONTROL_DIR || '/data/control';
const ctlFile = f => path.join(CONTROL_DIR, f);
const ctlRead = f => { try { return fs.readFileSync(ctlFile(f), 'utf8'); } catch (e) { return ''; } };
app.get('/api/update/status', auth, (req, res) => {
  if (!can(req, 'users', 2)) return denied(res);
  let st = {}; try { st = JSON.parse(ctlRead('status.json') || '{}'); } catch (e) {}
  res.json(Object.assign({ state: 'idle' }, st, { enabled: fs.existsSync(ctlFile('enabled')), pending: fs.existsSync(ctlFile('request')), log: ctlRead('update.log').slice(-8000) }));
});
app.post('/api/update/:action', auth, csrf, (req, res, next) => {
  if (!can(req, 'users', 2)) return denied(res);
  const action = { check: 'check', run: 'update' }[req.params.action];
  if (!action) return bad(res, 'פעולה לא מוכרת');
  if (!fs.existsSync(ctlFile('enabled'))) return bad(res, 'העדכון מהאפליקציה עוד לא הופעל בשרת. הרץ פעם אחת בשרת: cameras-update');
  try { fs.writeFileSync(ctlFile('request'), action + '\n'); res.json({ ok: true }); } catch (e) { next(e); }
});

app.get(['/', '/index.html'], (req, res) => { noCache(res); res.sendFile(path.join(PUBLIC_DIR, 'index.html')); });
app.get('/sw.js', (req, res) => { noCache(res); res.setHeader('Service-Worker-Allowed', '/'); res.sendFile(path.join(PUBLIC_DIR, 'sw.js')); });
app.get('/shim.js', (req, res) => { noCache(res); res.type('application/javascript'); res.sendFile(path.join(PUBLIC_DIR, 'shim.js')); });
app.use(express.static(PUBLIC_DIR, { index: false, maxAge: '1h' }));
app.use('/api', (req, res) => res.status(404).json({ code: 'invalid_argument', message: 'not found' }));

app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') return res.status(413).json({ code: 'invalid_argument', message: 'too large' });
  if (err && err.type === 'entity.parse.failed') return bad(res, 'bad json');
  if (err && err.sumit) return res.status(400).json({ code: 'sumit', message: err.message });
  console.error(err);
  res.status(500).json({ code: 'unavailable', message: 'server error' });
});

/* ---------- CLI & startup ---------- */
function readStdin() {
  return new Promise((resolve, reject) => {
    let d = ''; process.stdin.setEncoding('utf8');
    process.stdin.on('data', x => { d += x; }); process.stdin.on('end', () => resolve(d.replace(/\r?\n$/, ''))); process.stdin.on('error', reject);
  });
}
async function cli(args) {
  const [cmd, a, b0, c] = args;
  const b = b0 === '-' ? await readStdin() : b0;  /* '-' = read the password from stdin */
  await migrate();
  if (cmd === 'adduser') {
    if (!a || !b) throw new Error('usage: adduser <email> <password> [name]');
    if (b.length < 8) throw new Error('password must be at least 8 characters');
    await pool.query("INSERT INTO users (email, pass_hash, name, role) VALUES ($1, $2, $3, 'admin')", [a.trim().toLowerCase(), hashPw(b), c || '']);
    console.log('user added:', a);
  } else if (cmd === 'passwd') {
    if (!a || !b) throw new Error('usage: passwd <email> <new-password>');
    if (b.length < 8) throw new Error('password must be at least 8 characters');
    const r = await pool.query('UPDATE users SET pass_hash = $2 WHERE email = $1', [a.trim().toLowerCase(), hashPw(b)]);
    console.log(r.rowCount ? 'password changed' : 'no such user');
  } else if (cmd === 'deluser') {
    const r = await pool.query('DELETE FROM users WHERE email = $1', [String(a || '').trim().toLowerCase()]);
    console.log(r.rowCount ? 'user deleted' : 'no such user');
  } else if (cmd === 'users') {
    const r = await pool.query('SELECT email, name, created_at FROM users ORDER BY id');
    r.rows.forEach(u => console.log(u.email, u.name ? '(' + u.name + ')' : '', u.created_at.toISOString().slice(0, 10)));
  } else {
    throw new Error('unknown command: ' + cmd);
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length) {
    try { await cli(args); } catch (e) { console.error(e.message); process.exitCode = 1; }
    await pool.end();
    return;
  }
  if (SECRET.length < 32) { console.error('SESSION_SECRET must be set and at least 32 characters long'); process.exit(1); }
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  for (let i = 1; ; i++) {
    try { await migrate(); break; }
    catch (e) { if (i >= 20) throw e; console.log('waiting for database...'); await new Promise(r => setTimeout(r, 2000)); }
  }
  const n = (await pool.query('SELECT count(*)::int AS n FROM users')).rows[0].n;
  if (!n && process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
    await pool.query('INSERT INTO users (email, pass_hash, name) VALUES ($1, $2, $3)',
      [process.env.ADMIN_EMAIL.trim().toLowerCase(), hashPw(process.env.ADMIN_PASSWORD), 'admin']);
    console.log('created first user:', process.env.ADMIN_EMAIL);
  } else if (!n) {
    console.log('no users yet: run  docker compose exec app node server.js adduser <email> <password>');
  }
  const server = app.listen(PORT, () => console.log('listening on', PORT));
  // ---- VNC bridge: browser noVNC <-(ws)-> server <-(ws)-> agent reverse tunnel <-> localhost VNC ----
  const vncBridges = new Map(); // deviceId -> { browser, agent }
  const wssVnc = new WebSocket.Server({ noServer: true });
  function linkBridge(id) {
    const b = vncBridges.get(id); if (!b || !b.browser || !b.agent) { console.log('[vnc]', id, 'link waiting: browser=' + !!(b && b.browser) + ' agent=' + !!(b && b.agent)); return; }
    console.log('[vnc]', id, 'LINKED browser<->agent');
    const { browser, agent } = b; b.linked = true;
    const pipe = (from, to) => from.on('message', (data, isBinary) => { if (to.readyState === 1) to.send(data, { binary: isBinary }); });
    pipe(browser, agent); pipe(agent, browser);
    const closeBoth = () => { try { browser.close(); } catch (e) {} try { agent.close(); } catch (e) {} vncBridges.delete(id); const s = remoteSess.get(id); if (s) s.vnc = false; };
    browser.on('close', closeBoth); agent.on('close', closeBoth); browser.on('error', closeBoth); agent.on('error', closeBoth);
  }
  server.on('upgrade', (req, socket, head) => {
    let url; try { url = new URL(req.url, 'http://x'); } catch (e) { return socket.destroy(); }
    const mb = url.pathname.match(/^\/api\/devices\/([a-f0-9]{20})\/vnc$/);
    if (mb) {
      (async () => {
        try {
          const s = verify(readCookies(req)[COOKIE]); if (!s) return socket.destroy();
          const u = (await pool.query('SELECT role, perms, disabled FROM users WHERE id = $1', [s.uid])).rows[0];
          if (!u || u.disabled || (effPerms({ role: u.role, perms: u.perms }).devices || 0) < 2) return socket.destroy();
          const id = mb[1];
          wssVnc.handleUpgrade(req, socket, head, ws => {
            console.log('[vnc]', id, 'browser WS connected');
            const b = vncBridges.get(id) || {}; if (b.browser) { try { b.browser.close(); } catch (e) {} } b.browser = ws; vncBridges.set(id, b);
            let sess = remoteSess.get(id); if (!sess) { sess = { until: 0, inputs: [] }; remoteSess.set(id, sess); } sess.vnc = true; sess.until = Date.now() + REMOTE_TTL;
            ws.on('close', () => { const bb = vncBridges.get(id); if (bb) { bb.browser = null; if (!bb.agent) vncBridges.delete(id); } const sx = remoteSess.get(id); if (sx) sx.vnc = false; });
            linkBridge(id);
          });
        } catch (e) { try { socket.destroy(); } catch (_) {} }
      })();
      return;
    }
    if (url.pathname === '/api/agent/vnc') {
      (async () => {
        try {
          const m2 = /^(ag_[a-f0-9]{48})$/.exec(url.searchParams.get('token') || ''); if (!m2) return socket.destroy();
          const dev = (await pool.query("SELECT data FROM docs WHERE collection = $1 AND data->>'tokenHash' = $2", [DEV_COL, sha256(m2[1])])).rows[0];
          if (!dev) return socket.destroy();
          const id = dev.data.id;
          wssVnc.handleUpgrade(req, socket, head, ws => {
            console.log('[vnc]', id, 'agent WS connected');
            const b = vncBridges.get(id) || {}; if (b.agent) { try { b.agent.close(); } catch (e) {} } b.agent = ws; vncBridges.set(id, b);
            ws.on('close', () => { const bb = vncBridges.get(id); if (bb) { bb.agent = null; if (!bb.browser) vncBridges.delete(id); } });
            linkBridge(id);
          });
        } catch (e) { try { socket.destroy(); } catch (_) {} }
      })();
      return;
    }
    socket.destroy();
  });
  const SYNC_STATE_DOC = 'data/users/team/root/sumitsyncstate';
  const lastAutoSync = async () => { try { const r = await pool.query('SELECT data FROM docs WHERE path = $1', [SYNC_STATE_DOC]); return r.rows[0] ? (+r.rows[0].data.lastAuto || 0) : 0; } catch (e) { return 0; } };
  const autoSync = async (force) => {
    try {
      if (!(await getSumitCreds())) return;
      // skip on frequent restarts: only the scheduled nightly run (force) ignores this guard
      if (!force && Date.now() - (await lastAutoSync()) < 18 * 60 * 60e3) { console.log('sumit auto-sync skipped (synced recently)'); return; }
      try { await writeDoc(SYNC_STATE_DOC, { lastAuto: Date.now() }, null); } catch (e) {}
      try { const c = await syncCustomersFromSumit(null); console.log('sumit customers sync:', JSON.stringify(Object.assign({}, c.stats, { sampleKeys: undefined }))); } catch (e) { console.log('sumit customers sync failed:', e.message); }
      const r = await syncFromSumit(null, 120); console.log('sumit sync:', JSON.stringify(r.stats));
    } catch (e) { console.log('sumit sync failed:', e.message); }
  };
  if (process.env.SUMIT_AUTO_SYNC !== 'false') {
    const msUntil = h => { const n = new Date(), t = new Date(n); t.setHours(h, 0, 0, 0); if (t <= n) t.setDate(t.getDate() + 1); return t - n; };
    setTimeout(() => autoSync(false), 120e3).unref();                                   // once shortly after start (guarded)
    setTimeout(() => { autoSync(true); setInterval(() => autoSync(true), 24 * 60 * 60e3).unref(); }, msUntil(3)).unref(); // then daily ~03:00
  }
  const srcTick = () => runDueSources().catch(e => console.log('price list sources failed:', e.message));
  const mailTick = () => pollExpenseMail().then(r => { if (r && r.mails) console.log('expense mail:', JSON.stringify(r)); }).catch(e => console.log('expense mail failed:', e.message));
  setTimeout(mailTick, 2 * 60e3).unref(); setInterval(mailTick, 10 * 60e3).unref();
  setTimeout(srcTick, 60e3).unref(); setInterval(srcTick, 15 * 60e3).unref();
  const stop = () => { server.close(() => pool.end().then(() => process.exit(0))); setTimeout(() => process.exit(0), 5000).unref(); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
main().catch(e => { console.error(e); process.exit(1); });
