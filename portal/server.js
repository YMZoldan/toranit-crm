// Toranit Support Portal v2
// Technician: /admin  -> create code, see live status, open remote desktop, end session (one page).
// Customer:   /       -> enter 6-digit code -> download branded agent.
// Every code gets its own temporary MeshCentral device group. Ending a session (or expiry)
// closes the agent on the customer PC, deletes the downloaded file, uninstalls a persistent
// agent, and removes the group - so a leftover file can never reconnect.

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const {
  MESH_URL, MESH_USER, MESH_PASS, MESH_ADMIN_USER = 'admin', ADMIN_PASS,
} = process.env;
const CODE_TTL_MIN = parseInt(process.env.CODE_TTL_MIN || '30', 10);
const SESSION_MAX_HOURS = parseInt(process.env.SESSION_MAX_HOURS || '12', 10);
const MESH_WEB = (MESH_URL || '').replace(/^wss:/, 'https:');
const DB_FILE = path.join(__dirname, 'data', 'sessions.json');
const MESHCTRL = require.resolve('meshcentral/meshctrl.js');

// ---------- storage ----------
function loadDb() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch { return { sessions: {} }; }
}
function saveDb(db) {
  fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db, null, 2));
  fs.renameSync(DB_FILE + '.tmp', DB_FILE);
}

// ---------- meshctrl ----------
function meshctrl(args, timeout = 30000) {
  return new Promise((resolve, reject) => {
    const full = [MESHCTRL, ...args, '--url', MESH_URL, '--loginuser', MESH_USER, '--loginpass', MESH_PASS];
    execFile('node', full, { timeout, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      const out = (stdout || '') + (stderr || '');
      if (err && !out) return reject(err);
      resolve(out.trim());
    });
  });
}

async function createGroup(name, persistent) {
  const args = ['adddevicegroup', '--name', name, '--desc', 'Toranit temporary session', '--consent', '120'];
  if (!persistent) args.push('--features', '1'); // auto-remove device on disconnect
  const out = await meshctrl(args);
  const m = out.match(/mesh\/\/[A-Za-z0-9@$]+/);
  if (!m) throw new Error('adddevicegroup: ' + out);
  const meshid = m[0];
  await meshctrl(['addusertodevicegroup', '--id', meshid, '--userid', MESH_ADMIN_USER, '--fullrights']);
  return meshid;
}

async function inviteLink(meshid, persistent) {
  const hours = Math.max(1, Math.ceil(CODE_TTL_MIN / 60));
  const out = await meshctrl(['generateinvitelink', '--id', meshid, '--hours', String(hours), '--flags', persistent ? '2' : '1']);
  const m = out.match(/https?:\/\/\S+/);
  if (!m) throw new Error('generateinvitelink: ' + out);
  return m[0];
}

async function listNodes() {
  const out = await meshctrl(['listdevices', '--json']);
  const start = out.indexOf('[');
  if (start < 0) return [];
  try { return JSON.parse(out.slice(start)); } catch { return []; }
}

// PowerShell (single line) run by the agent: closes the agent, uninstalls a service agent,
// deletes downloaded ToranitSupport*.exe files. Runs detached so it survives the agent exit.
const CLEANUP_PS = [
  "$ErrorActionPreference='SilentlyContinue'",
  "$q=[char]34",
  "$procs=@(Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'ToranitSupport*' })",
  "$files=@(Get-ChildItem ($env:SystemDrive + '\\Users\\*\\Downloads\\ToranitSupport*.exe') -Force | ForEach-Object { $_.FullName })",
  "$files+=@($procs | ForEach-Object { $_.ExecutablePath })",
  "$svc=Get-CimInstance Win32_Service -Filter \"Name='ToranitSupport'\"",
  "$c='timeout /t 3 /nobreak >nul'",
  "if($svc){ $exe=($svc.PathName -replace '^\"?([^\"]+?\\.exe)\"?.*$','$1'); $c+=' & '+$q+$exe+$q+' -fulluninstall & timeout /t 6 /nobreak >nul' }",
  "foreach($p in $procs){ $c+=' & taskkill /F /PID '+$p.ProcessId }",
  "$c+=' & timeout /t 2 /nobreak >nul'",
  "foreach($f in ($files | Where-Object { $_ } | Select-Object -Unique)){ $c+=' & del /f /q '+$q+$f+$q }",
  "Start-Process cmd.exe -ArgumentList '/c',$c -WindowStyle Hidden",
].join('; ');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function endSession(code, reason) {
  const db = loadDb();
  const s = db.sessions[code];
  if (!s || s.ended) return;
  s.ending = true; saveDb(db);
  try {
    if (s.nodeId && s.online) {
      await meshctrl(['runcommand', '--id', s.nodeId, '--run', CLEANUP_PS, '--powershell']).catch(() => {});
      await sleep(4000);
    }
    if (s.nodeId) await meshctrl(['removedevice', '--id', s.nodeId]).catch(() => {});
    if (s.meshid) await meshctrl(['removedevicegroup', '--id', s.meshid]).catch(() => {});
  } finally {
    const db2 = loadDb();
    const s2 = db2.sessions[code];
    if (s2) { s2.ended = Date.now(); s2.endReason = reason; s2.ending = false; s2.online = false; saveDb(db2); }
  }
}

// ---------- status loop ----------
let polling = false;
async function poll() {
  if (polling) return;
  polling = true;
  try {
    const db = loadDb();
    const active = Object.entries(db.sessions).filter(([, s]) => !s.ended && !s.ending);
    const now = Date.now();
    // expiry
    for (const [code, s] of active) {
      if (!s.used && s.expires < now) endSession(code, 'expired');
      else if (s.created + SESSION_MAX_HOURS * 3600e3 < now) endSession(code, 'timeout');
    }
    // purge history older than 7 days
    for (const [code, s] of Object.entries(db.sessions)) {
      if (s.ended && s.ended < now - 7 * 864e5) delete db.sessions[code];
    }
    if (active.some(([, s]) => s.used)) {
      const nodes = await listNodes();
      const fresh = loadDb();
      for (const [code, s] of Object.entries(fresh.sessions)) {
        if (s.ended || s.ending || !s.used) continue;
        const n = nodes.find((x) => x.meshid === s.meshid);
        if (n) {
          s.nodeId = n._id; s.pcName = n.name; s.online = !!(n.conn & 1);
          if (s.online && !s.firstSeen) s.firstSeen = now;
        } else { s.online = false; }
      }
      saveDb(fresh);
    } else { saveDb(db); }
  } catch (e) { console.error('poll:', e.message); }
  polling = false;
}
setInterval(poll, 8000);

// ---------- rate limiting (customer code guessing) ----------
const attempts = new Map();
function tooMany(ip) { const a = attempts.get(ip); return a && a.count >= 10 && a.until > Date.now(); }
function failed(ip) {
  const a = attempts.get(ip) || { count: 0, until: 0 };
  if (a.until < Date.now()) a.count = 0;
  a.count += 1; a.until = Date.now() + 15 * 60 * 1000; attempts.set(ip, a);
}

// ---------- admin auth (basic auth, any username) ----------
function adminAuth(req, res, next) {
  const [type, b64] = (req.headers.authorization || '').split(' ');
  if (type === 'Basic' && b64) {
    const pass = Buffer.from(b64, 'base64').toString().split(':').slice(1).join(':');
    if (pass && ADMIN_PASS && pass.length === ADMIN_PASS.length &&
        crypto.timingSafeEqual(Buffer.from(pass), Buffer.from(ADMIN_PASS))) return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="Toranit Admin"').status(401).send('Unauthorized');
}

function newCode(db) {
  let c;
  do { c = String(crypto.randomInt(0, 1000000)).padStart(6, '0'); } while (db.sessions[c]);
  return c;
}

// ---------- app ----------
const app = express();
app.set('trust proxy', true);
app.use(express.json());
app.use('/', express.static(path.join(__dirname, 'public'), { index: 'index.html' }));

// customer: redeem code
app.post('/api/redeem', (req, res) => {
  const ip = req.ip;
  if (tooMany(ip)) return res.status(429).json({ error: 'יותר מדי ניסיונות. נסה שוב בעוד 15 דקות.' });
  const code = String(req.body.code || '').replace(/\D/g, '');
  const db = loadDb();
  const s = db.sessions[code];
  if (!s || s.used || s.ended || s.expires < Date.now()) {
    failed(ip);
    return res.status(404).json({ error: 'הקוד שגוי או שפג תוקפו. בקש קוד חדש מהטכנאי.' });
  }
  s.used = Date.now(); s.usedIp = ip; saveDb(db);
  res.json({ url: s.link });
});

// technician: create session
app.post('/api/admin/sessions', adminAuth, async (req, res) => {
  const persistent = req.body.mode === 'persist';
  const customer = String(req.body.customer || '').replace(/[^\p{L}\p{N} .\-_]/gu, '').slice(0, 60);
  try {
    const db = loadDb();
    const code = newCode(db);
    const meshid = await createGroup(`T${code} ${customer}`.trim(), persistent);
    const link = await inviteLink(meshid, persistent);
    const fresh = loadDb();
    fresh.sessions[code] = {
      mode: persistent ? 'persist' : 'quick', customer, meshid, link,
      created: Date.now(), expires: Date.now() + CODE_TTL_MIN * 60e3,
    };
    saveDb(fresh);
    res.json({ code });
  } catch (e) {
    console.error('create:', e.message);
    res.status(500).json({ error: 'יצירת החיבור ב-MeshCentral נכשלה. בדוק לוגים.' });
  }
});

// technician: list sessions
app.get('/api/admin/sessions', adminAuth, (req, res) => {
  const db = loadDb();
  const list = Object.entries(db.sessions).map(([code, s]) => {
    let status = 'waiting';
    if (s.ended) status = 'ended';
    else if (s.ending) status = 'ending';
    else if (s.online) status = 'online';
    else if (s.firstSeen) status = 'offline';
    else if (s.used) status = 'redeemed';
    return {
      code, status, mode: s.mode, customer: s.customer, pcName: s.pcName || '',
      created: s.created, expires: s.expires, ended: s.ended, endReason: s.endReason,
      desktopUrl: s.nodeId ? `${MESH_WEB}/?gotonode=${encodeURIComponent(s.nodeId.split('/').pop())}&viewmode=11` : null,
    };
  }).sort((a, b) => b.created - a.created).slice(0, 50);
  res.json(list);
});

// technician: end session
app.post('/api/admin/sessions/:code/end', adminAuth, async (req, res) => {
  const db = loadDb();
  if (!db.sessions[req.params.code]) return res.status(404).json({ error: 'not found' });
  await endSession(req.params.code, 'technician');
  res.json({ ok: true });
});

app.get('/admin', adminAuth, (req, res) => res.sendFile(path.join(__dirname, 'admin.html')));

app.listen(3000, () => console.log('Toranit portal v2 on :3000'));
