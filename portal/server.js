// Toranit Support Portal
// Customer enters a one-time code at /, technician creates codes at /admin.
// Codes map to MeshCentral invite links generated with meshctrl.

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const {
  MESH_URL, MESH_USER, MESH_PASS,
  GROUP_QUICK, GROUP_PERSIST, ADMIN_PASS,
} = process.env;
const CODE_TTL_MIN = parseInt(process.env.CODE_TTL_MIN || '30', 10);
const DB_FILE = path.join(__dirname, 'data', 'codes.json');
const MESHCTRL = require.resolve('meshcentral/meshctrl.js');

// ---------- storage ----------
function loadDb() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch { return { codes: {} }; }
}
function saveDb(db) {
  fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db, null, 2));
  fs.renameSync(DB_FILE + '.tmp', DB_FILE);
}
function purgeExpired(db) {
  const now = Date.now();
  for (const [c, v] of Object.entries(db.codes)) {
    if (v.expires < now - 7 * 24 * 3600 * 1000) delete db.codes[c]; // keep 7 days of history
  }
}

// ---------- meshctrl ----------
// flags: 1 = run without install (interactive only), 2 = install as service (background only)
function generateInvite(group, hours, flags) {
  return new Promise((resolve, reject) => {
    const args = [
      MESHCTRL, 'generateinvitelink',
      '--url', MESH_URL,
      '--loginuser', MESH_USER,
      '--loginpass', MESH_PASS,
      '--group', group,
      '--hours', String(hours),
      '--flags', String(flags),
    ];
    execFile('node', args, { timeout: 30000 }, (err, stdout, stderr) => {
      const out = (stdout || '') + (stderr || '');
      const m = out.match(/https?:\/\/\S+/);
      if (m) return resolve(m[0]);
      reject(new Error(err ? err.message + ' ' + out : out || 'no link returned'));
    });
  });
}

// ---------- rate limiting (customer code guessing) ----------
const attempts = new Map(); // ip -> {count, until}
function tooMany(ip) {
  const a = attempts.get(ip);
  return a && a.count >= 10 && a.until > Date.now();
}
function failed(ip) {
  const a = attempts.get(ip) || { count: 0, until: 0 };
  if (a.until < Date.now()) { a.count = 0; }
  a.count += 1;
  a.until = Date.now() + 15 * 60 * 1000;
  attempts.set(ip, a);
}

// ---------- admin auth (basic auth) ----------
function adminAuth(req, res, next) {
  const hdr = req.headers.authorization || '';
  const [type, b64] = hdr.split(' ');
  if (type === 'Basic' && b64) {
    const [, pass] = Buffer.from(b64, 'base64').toString().split(':');
    if (pass && ADMIN_PASS &&
        pass.length === ADMIN_PASS.length &&
        crypto.timingSafeEqual(Buffer.from(pass), Buffer.from(ADMIN_PASS))) return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="Toranit Admin"').status(401).send('Unauthorized');
}

function newCode(db) {
  let c;
  do { c = String(crypto.randomInt(0, 1000000)).padStart(6, '0'); } while (db.codes[c]);
  return c;
}

// ---------- app ----------
const app = express();
app.set('trust proxy', true);
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

app.use('/', express.static(path.join(__dirname, 'public'), { index: 'index.html' }));

// customer: redeem code
app.post('/api/redeem', (req, res) => {
  const ip = req.ip;
  if (tooMany(ip)) return res.status(429).json({ error: 'יותר מדי ניסיונות. נסה שוב בעוד 15 דקות.' });
  const code = String(req.body.code || '').replace(/\D/g, '');
  const db = loadDb();
  const entry = db.codes[code];
  if (!entry || entry.used || entry.expires < Date.now()) {
    failed(ip);
    return res.status(404).json({ error: 'הקוד שגוי או שפג תוקפו. בקש קוד חדש מהטכנאי.' });
  }
  entry.used = true;
  entry.usedAt = Date.now();
  entry.usedIp = ip;
  saveDb(db);
  res.json({ url: entry.link });
});

// technician: create code
app.post('/api/admin/codes', adminAuth, async (req, res) => {
  const mode = req.body.mode === 'persist' ? 'persist' : 'quick';
  const customer = String(req.body.customer || '').slice(0, 100);
  const group = mode === 'persist' ? GROUP_PERSIST : GROUP_QUICK;
  const flags = mode === 'persist' ? 2 : 1;
  try {
    const hours = Math.max(1, Math.ceil(CODE_TTL_MIN / 60));
    const link = await generateInvite(group, hours, flags);
    const db = loadDb();
    purgeExpired(db);
    const code = newCode(db);
    db.codes[code] = {
      mode, customer, link,
      created: Date.now(),
      expires: Date.now() + CODE_TTL_MIN * 60 * 1000,
      used: false,
    };
    saveDb(db);
    res.json({ code, mode, customer, expires: db.codes[code].expires });
  } catch (e) {
    console.error('invite error:', e.message);
    res.status(500).json({ error: 'יצירת הקישור ב-MeshCentral נכשלה. בדוק לוגים.' });
  }
});

// technician: list recent codes
app.get('/api/admin/codes', adminAuth, (req, res) => {
  const db = loadDb();
  const list = Object.entries(db.codes)
    .map(([code, v]) => ({ code, mode: v.mode, customer: v.customer, created: v.created,
      expires: v.expires, used: v.used, usedAt: v.usedAt }))
    .sort((a, b) => b.created - a.created)
    .slice(0, 50);
  res.json(list);
});

app.get('/admin', adminAuth, (req, res) => res.sendFile(path.join(__dirname, 'admin.html')));

app.listen(3000, () => console.log('Toranit portal on :3000'));
