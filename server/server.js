// Q-Printer online server (Q-CUBIC)
// Many shops. Each shop: own UPI ID, prices, PC print software, phone payment-check app.
// Flow: customer opens /s/<shop> -> upload -> format -> confirm -> pays exact amount by UPI
//       -> shop phone sees "received" notification -> server marks paid -> shop PC prints.

const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { PDFDocument } = require('pdf-lib');
const QRCode = require('qrcode');

const PORT = parseInt(process.env.PORT || '3000', 10);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
let BASE_URL = (process.env.BASE_URL || '').replace(/\/$/, '');
function setBaseUrl(u) { BASE_URL = String(u || '').replace(/\/$/, ''); }
// When packed into an .exe, web pages are embedded here: { 'home.html': '...', ... }
const EMBED = global.QP_EMBED || null;
const MAX_FILE_MB = parseInt(process.env.MAX_FILE_MB || '25', 10);
const PAY_WINDOW_MIN = 10;        // customer has 10 minutes to pay
const MATCH_WINDOW_MIN = 60;      // a late payment is still matched within 60 minutes
const ONLINE_SEC = 90;            // PC / phone counted online if seen within 90 s

const FILE_DIR = path.join(DATA_DIR, 'files');
fs.mkdirSync(path.join(DATA_DIR, 'tmp'), { recursive: true });
fs.mkdirSync(FILE_DIR, { recursive: true });

// ---------------- database ----------------
const db = new DatabaseSync(path.join(DATA_DIR, 'qprinter.db'));
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS shops (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  pass_hash TEXT NOT NULL,
  upi_id TEXT DEFAULT '',
  payee_name TEXT DEFAULT '',
  price_bw_paise INTEGER DEFAULT 200,
  price_color_paise INTEGER DEFAULT 1000,
  max_copies INTEGER DEFAULT 20,
  pc_key TEXT UNIQUE NOT NULL,
  phone_key TEXT UNIQUE NOT NULL,
  pc_seen INTEGER DEFAULT 0,
  phone_seen INTEGER DEFAULT 0,
  created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY, shop_id INTEGER NOT NULL, created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  shop_id INTEGER NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  file TEXT,
  pages INTEGER NOT NULL,
  color INTEGER DEFAULT 0,
  copies INTEGER DEFAULT 1,
  amount_paise INTEGER DEFAULT 0,
  payable_paise INTEGER DEFAULT 0,
  status TEXT NOT NULL,
  error TEXT,
  created INTEGER NOT NULL,
  ordered INTEGER,
  expires INTEGER,
  paid INTEGER,
  printed INTEGER,
  payment_ref TEXT
);
CREATE INDEX IF NOT EXISTS jobs_shop ON jobs(shop_id, status);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER NOT NULL,
  amount_paise INTEGER,
  app TEXT,
  text TEXT,
  dedupe TEXT UNIQUE,
  job_id TEXT,
  created INTEGER NOT NULL
);
`);

try { db.exec('ALTER TABLE shops ADD COLUMN manual_confirm INTEGER DEFAULT 0'); } catch {}

const now = () => Date.now();
const rnd = (n) => crypto.randomBytes(n).toString('hex');
const q = {
  shopBySlug: db.prepare('SELECT * FROM shops WHERE slug = ?'),
  shopByEmail: db.prepare('SELECT * FROM shops WHERE email = ?'),
  shopById: db.prepare('SELECT * FROM shops WHERE id = ?'),
  shopByPcKey: db.prepare('SELECT * FROM shops WHERE pc_key = ?'),
  shopByPhoneKey: db.prepare('SELECT * FROM shops WHERE phone_key = ?'),
  job: db.prepare('SELECT * FROM jobs WHERE id = ?'),
  setStatus: db.prepare('UPDATE jobs SET status = ?, error = ? WHERE id = ?'),
};

// ---------------- helpers ----------------
function hashPass(p) {
  const salt = rnd(16);
  return salt + ':' + crypto.scryptSync(p, salt, 64).toString('hex');
}
function checkPass(p, stored) {
  const [salt, h] = stored.split(':');
  const a = Buffer.from(h, 'hex'), b = crypto.scryptSync(p, salt, 64);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function rupees(paise) { return (paise / 100).toFixed(2); }
function baseUrl(req) { return BASE_URL || `${req.protocol}://${req.get('host')}`; }
function online(ts) { return !!ts && now() - ts < ONLINE_SEC * 1000; }
function cookies(req) {
  const out = {};
  (req.get('cookie') || '').split(';').forEach(c => {
    const i = c.indexOf('='); if (i > 0) out[c.slice(0, i).trim()] = decodeURIComponent(c.slice(i + 1).trim());
  });
  return out;
}
function upiLink(shop, job) {
  const p = new URLSearchParams({
    pa: shop.upi_id, pn: shop.payee_name || shop.name, am: rupees(job.payable_paise), cu: 'INR', tn: 'Q-Printer ' + job.code
  });
  return 'upi://pay?' + p.toString();
}
function jobView(j) {
  return {
    id: j.id, code: j.code, name: j.name, pages: j.pages, color: !!j.color, copies: j.copies,
    amount: j.amount_paise ? rupees(j.amount_paise) : null, payable: j.payable_paise ? rupees(j.payable_paise) : null,
    status: j.status, error: j.error, created: j.created, expires: j.expires, paid: j.paid, printed: j.printed
  };
}
// Expire unpaid orders whose time is up
function expireOld() {
  db.prepare("UPDATE jobs SET status = 'expired' WHERE status = 'awaiting_payment' AND expires < ?").run(now());
}

// Pick an amount with unique paise so the phone notification can be matched to exactly one order.
function uniquePayable(shopId, amountPaise) {
  const since = now() - MATCH_WINDOW_MIN * 60000;
  const taken = new Set(db.prepare(
    "SELECT payable_paise FROM jobs WHERE shop_id = ? AND status IN ('awaiting_payment','expired') AND ordered > ?"
  ).all(shopId, since).map(r => r.payable_paise));
  for (let extraRupees = 0; extraRupees < 10; extraRupees++) {
    const choices = [];
    for (let p = 1; p <= 99; p++) {
      const v = amountPaise + extraRupees * 100 + p;
      if (!taken.has(v)) choices.push(v);
    }
    if (choices.length) return choices[crypto.randomInt(choices.length)];
  }
  return null;
}

// Read a UPI app notification and return amount in paise if it is a "money received" message.
function parseReceived(text) {
  const t = String(text || '').replace(/\s+/g, ' ');
  if (!/(received|credited|paid you|has paid|sent you|payment of .* successful|added to)/i.test(t)) return null;
  if (/(debited|you paid|paid to|sent to|request(ed)?|failed|declined|reversed|refund|cashback|reward|offer)/i.test(t)) return null;
  const m = t.match(/(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d{1,2})?)/i);
  if (!m) return null;
  const v = Math.round(parseFloat(m[1].replace(/,/g, '')) * 100);
  return v > 0 ? v : null;
}

async function imageToPdf(buf, ext) {
  const doc = await PDFDocument.create();
  const img = ext === '.png' ? await doc.embedPng(buf) : await doc.embedJpg(buf);
  const A4 = [595.28, 841.89];
  const [W, H] = img.width > img.height ? [A4[1], A4[0]] : A4;
  const s = Math.min((W - 40) / img.width, (H - 40) / img.height);
  const page = doc.addPage([W, H]);
  page.drawImage(img, { x: (W - img.width * s) / 2, y: (H - img.height * s) / 2, width: img.width * s, height: img.height * s });
  return Buffer.from(await doc.save());
}

// ---------------- app ----------------
const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '100kb' }));
function page(res, name) {
  if (EMBED) {
    const type = name.endsWith('.css') ? 'text/css' : 'text/html';
    return res.type(type).send(EMBED[name]);
  }
  res.sendFile(path.join(__dirname, 'public', name));
}
app.get('/style.css', (req, res) => page(res, 'style.css'));
const upload = multer({ dest: path.join(DATA_DIR, 'tmp'), limits: { fileSize: MAX_FILE_MB * 1024 * 1024 } });

app.get('/', (req, res) => page(res, 'home.html'));
app.get('/dashboard', (req, res) => page(res, 'dashboard.html'));
app.get('/s/:slug', (req, res) => page(res, 'shop.html'));

// ---------- shop owner accounts ----------
function auth(req, res, next) {
  const t = cookies(req).qp_session;
  const s = t && db.prepare('SELECT * FROM sessions WHERE token = ?').get(t);
  if (!s) return res.status(401).json({ error: 'Please log in.' });
  req.shop = q.shopById.get(s.shop_id);
  if (!req.shop) return res.status(401).json({ error: 'Please log in.' });
  next();
}
function startSession(req, res, shopId) {
  const token = rnd(24);
  db.prepare('INSERT INTO sessions (token, shop_id, created) VALUES (?, ?, ?)').run(token, shopId, now());
  res.cookie('qp_session', token, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: 30 * 86400000 });
}

app.post('/api/signup', (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 60);
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const slug = String(req.body.slug || '').trim().toLowerCase();
  if (!name) return res.status(400).json({ error: 'Enter shop name.' });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email.' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  if (!/^[a-z0-9-]{3,30}$/.test(slug)) return res.status(400).json({ error: 'Shop link: 3-30 small letters, numbers or -' });
  if (q.shopBySlug.get(slug)) return res.status(400).json({ error: 'This shop link is taken. Try another.' });
  if (q.shopByEmail.get(email)) return res.status(400).json({ error: 'This email already has an account. Log in.' });
  const r = db.prepare(`INSERT INTO shops (slug, name, email, pass_hash, payee_name, pc_key, phone_key, created)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(slug, name, email, hashPass(password), name, 'pc_' + rnd(16), 'ph_' + rnd(16), now());
  startSession(req, res, Number(r.lastInsertRowid));
  res.json({ ok: true });
});

app.post('/api/login', (req, res) => {
  const shop = q.shopByEmail.get(String(req.body.email || '').trim().toLowerCase());
  if (!shop || !checkPass(String(req.body.password || ''), shop.pass_hash)) return res.status(400).json({ error: 'Wrong email or password.' });
  startSession(req, res, shop.id);
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  const t = cookies(req).qp_session;
  if (t) db.prepare('DELETE FROM sessions WHERE token = ?').run(t);
  res.clearCookie('qp_session');
  res.json({ ok: true });
});

app.get('/api/me', auth, (req, res) => {
  expireOld();
  const s = req.shop;
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
  const today = db.prepare('SELECT COUNT(*) c, COALESCE(SUM(payable_paise),0) t FROM jobs WHERE shop_id = ? AND paid >= ?').get(s.id, dayStart.getTime());
  const jobs = db.prepare('SELECT * FROM jobs WHERE shop_id = ? AND status != ? ORDER BY created DESC LIMIT 100').all(s.id, 'uploaded').map(jobView);
  const unmatched = db.prepare('SELECT amount_paise, app, text, created FROM payments WHERE shop_id = ? AND job_id IS NULL AND amount_paise IS NOT NULL ORDER BY created DESC LIMIT 20').all(s.id)
    .map(p => ({ amount: p.amount_paise ? rupees(p.amount_paise) : null, app: p.app, text: p.text, created: p.created }));
  res.json({
    shop: {
      name: s.name, slug: s.slug, email: s.email, upiId: s.upi_id, payeeName: s.payee_name,
      priceBw: rupees(s.price_bw_paise), priceColor: rupees(s.price_color_paise), maxCopies: s.max_copies,
      pcKey: s.pc_key, phoneKey: s.phone_key, manualConfirm: !!s.manual_confirm, pcOnline: online(s.pc_seen), phoneOnline: online(s.phone_seen)
    },
    shopUrl: baseUrl(req) + '/s/' + s.slug,
    serverUrl: baseUrl(req),
    today: { count: today.c, total: rupees(today.t) },
    jobs, unmatched
  });
});

app.post('/api/me/settings', auth, (req, res) => {
  const b = req.body;
  const name = String(b.name || '').trim().slice(0, 60);
  const upi = String(b.upiId || '').trim();
  const payee = String(b.payeeName || '').trim().slice(0, 60);
  const bw = Math.round(parseFloat(b.priceBw) * 100);
  const cl = Math.round(parseFloat(b.priceColor) * 100);
  const maxCopies = parseInt(b.maxCopies, 10);
  if (!name) return res.status(400).json({ error: 'Enter shop name.' });
  if (upi && !/^[\w.\-]{2,256}@[a-zA-Z][a-zA-Z0-9.\-]{1,64}$/.test(upi)) return res.status(400).json({ error: 'UPI ID looks wrong (example: myshop@ybl).' });
  if (!(bw > 0) || !(cl > 0)) return res.status(400).json({ error: 'Enter prices per page.' });
  if (!(maxCopies >= 1 && maxCopies <= 500)) return res.status(400).json({ error: 'Max copies must be 1-500.' });
  db.prepare('UPDATE shops SET name=?, upi_id=?, payee_name=?, price_bw_paise=?, price_color_paise=?, max_copies=?, manual_confirm=? WHERE id=?')
    .run(name, upi, payee || name, bw, cl, maxCopies, b.manualConfirm ? 1 : 0, req.shop.id);
  res.json({ ok: true });
});

app.post('/api/me/new-key/:which', auth, (req, res) => {
  if (req.params.which === 'pc') db.prepare('UPDATE shops SET pc_key = ? WHERE id = ?').run('pc_' + rnd(16), req.shop.id);
  else if (req.params.which === 'phone') db.prepare('UPDATE shops SET phone_key = ? WHERE id = ?').run('ph_' + rnd(16), req.shop.id);
  else return res.status(400).json({ error: 'Unknown key.' });
  res.json({ ok: true });
});

// Owner confirms a payment by hand (e.g. phone was off). Then it prints.
app.post('/api/me/jobs/:id/mark-paid', auth, (req, res) => {
  const j = q.job.get(req.params.id);
  if (!j || j.shop_id !== req.shop.id) return res.status(404).json({ error: 'Not found.' });
  if (!['awaiting_payment', 'expired'].includes(j.status)) return res.status(400).json({ error: 'Not waiting for payment.' });
  db.prepare("UPDATE jobs SET status='paid', paid=?, payment_ref='manual' WHERE id=?").run(now(), j.id);
  res.json({ ok: true });
});
app.post('/api/me/jobs/:id/reprint', auth, (req, res) => {
  const j = q.job.get(req.params.id);
  if (!j || j.shop_id !== req.shop.id || !j.paid) return res.status(400).json({ error: 'Only paid jobs can be reprinted.' });
  if (!j.file || !fs.existsSync(path.join(FILE_DIR, j.file))) return res.status(400).json({ error: 'File already deleted.' });
  q.setStatus.run('paid', null, j.id);
  res.json({ ok: true });
});

app.get('/api/me/qr.png', auth, async (req, res) => {
  res.type('png').send(await QRCode.toBuffer(baseUrl(req) + '/s/' + req.shop.slug, { width: 800, margin: 2 }));
});

// ---------- customer ----------
app.get('/api/shop/:slug', (req, res) => {
  const s = q.shopBySlug.get(req.params.slug);
  if (!s) return res.status(404).json({ error: 'Shop not found.' });
  const ready = !!(s.upi_id && online(s.pc_seen) && (s.manual_confirm || online(s.phone_seen)));
  res.json({
    name: s.name, priceBw: rupees(s.price_bw_paise), priceColor: rupees(s.price_color_paise),
    maxCopies: s.max_copies, maxFileMB: MAX_FILE_MB, ready
  });
});

app.post('/api/shop/:slug/upload', upload.single('file'), async (req, res) => {
  const s = q.shopBySlug.get(req.params.slug);
  const cleanup = () => req.file && fs.unlink(req.file.path, () => {});
  if (!s) { cleanup(); return res.status(404).json({ error: 'Shop not found.' }); }
  if (!req.file) return res.status(400).json({ error: 'No file received.' });
  const ext = path.extname(req.file.originalname).toLowerCase();
  if (!['.pdf', '.jpg', '.jpeg', '.png'].includes(ext)) { cleanup(); return res.status(400).json({ error: 'Only PDF, JPG and PNG files are supported.' }); }
  try {
    const raw = fs.readFileSync(req.file.path);
    const pdfBuf = ext === '.pdf' ? raw : await imageToPdf(raw, ext);
    const pages = (await PDFDocument.load(pdfBuf)).getPageCount();
    const id = rnd(12);
    fs.writeFileSync(path.join(FILE_DIR, id + '.pdf'), pdfBuf);
    cleanup();
    db.prepare("INSERT INTO jobs (id, shop_id, code, name, file, pages, status, created) VALUES (?, ?, ?, ?, ?, ?, 'uploaded', ?)")
      .run(id, s.id, id.slice(0, 4).toUpperCase(), req.file.originalname.slice(0, 120), id + '.pdf', pages, now());
    res.json({ jobId: id, pages, name: req.file.originalname });
  } catch (e) {
    cleanup();
    res.status(400).json({ error: 'Could not read this file. If the PDF has a password, remove it and try again.' });
  }
});

// Confirm format -> get exact UPI amount
app.post('/api/jobs/:id/order', (req, res) => {
  expireOld();
  const j = q.job.get(req.params.id);
  if (!j) return res.status(404).json({ error: 'Order not found.' });
  if (!['uploaded', 'awaiting_payment', 'expired'].includes(j.status)) return res.status(400).json({ error: 'This order is already paid.' });
  const s = q.shopById.get(j.shop_id);
  if (!s.upi_id) return res.status(400).json({ error: 'This shop has not set up payments yet.' });
  if (!online(s.pc_seen) || (!s.manual_confirm && !online(s.phone_seen))) return res.status(400).json({ error: 'The shop printer is offline right now. Please try later or ask at the counter.' });
  const color = !!req.body.color;
  const copies = Math.max(1, Math.min(s.max_copies, parseInt(req.body.copies, 10) || 1));
  const amount = j.pages * copies * (color ? s.price_color_paise : s.price_bw_paise);
  const payable = uniquePayable(s.id, amount);
  if (!payable) return res.status(503).json({ error: 'Too many people paying right now. Please try again in a minute.' });
  const t = now();
  db.prepare("UPDATE jobs SET color=?, copies=?, amount_paise=?, payable_paise=?, status='awaiting_payment', ordered=?, expires=? WHERE id=?")
    .run(color ? 1 : 0, copies, amount, payable, t, t + PAY_WINDOW_MIN * 60000, j.id);
  const nj = q.job.get(j.id);
  res.json({ job: jobView(nj), upiLink: upiLink(s, nj), upiId: s.upi_id, payee: s.payee_name || s.name });
});

app.get('/api/jobs/:id', (req, res) => {
  expireOld();
  const j = q.job.get(req.params.id);
  if (!j) return res.status(404).json({ error: 'Order not found.' });
  res.json(jobView(j));
});

app.get('/api/jobs/:id/upi-qr.png', async (req, res) => {
  const j = q.job.get(req.params.id);
  if (!j || j.status !== 'awaiting_payment') return res.status(404).end();
  res.type('png').send(await QRCode.toBuffer(upiLink(q.shopById.get(j.shop_id), j), { width: 500, margin: 2 }));
});

// ---------- PC print software ----------
function pcAuth(req, res, next) {
  const key = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const s = key && q.shopByPcKey.get(key);
  if (!s) return res.status(401).json({ error: 'Wrong PC key.' });
  db.prepare('UPDATE shops SET pc_seen = ? WHERE id = ?').run(now(), s.id);
  req.shop = s; next();
}
app.get('/api/pc/jobs', pcAuth, (req, res) => {
  const jobs = db.prepare("SELECT * FROM jobs WHERE shop_id = ? AND status = 'paid' ORDER BY paid LIMIT 10").all(req.shop.id);
  res.json({ shop: req.shop.name, jobs: jobs.map(j => ({ id: j.id, code: j.code, name: j.name, pages: j.pages, color: !!j.color, copies: j.copies, paperSize: 'A4' })) });
});
app.post('/api/pc/jobs/:id/claim', pcAuth, (req, res) => {
  const r = db.prepare("UPDATE jobs SET status='printing' WHERE id=? AND shop_id=? AND status='paid'").run(req.params.id, req.shop.id);
  res.json({ ok: r.changes === 1 });
});
app.get('/api/pc/jobs/:id/file', pcAuth, (req, res) => {
  const j = q.job.get(req.params.id);
  if (!j || j.shop_id !== req.shop.id || !j.paid) return res.status(404).end();
  const f = path.join(FILE_DIR, j.file || '');
  if (!j.file || !fs.existsSync(f)) return res.status(410).json({ error: 'File deleted.' });
  res.sendFile(f);
});
app.post('/api/pc/jobs/:id/done', pcAuth, (req, res) => {
  const j = q.job.get(req.params.id);
  if (!j || j.shop_id !== req.shop.id) return res.status(404).end();
  if (req.body.ok) db.prepare("UPDATE jobs SET status='printed', printed=?, error=NULL WHERE id=?").run(now(), j.id);
  else q.setStatus.run('print_failed', String(req.body.error || 'Print failed').slice(0, 300), j.id);
  res.json({ ok: true });
});

// ---------- phone payment-check app ----------
function phoneAuth(req, res, next) {
  const key = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const s = key && q.shopByPhoneKey.get(key);
  if (!s) return res.status(401).json({ error: 'Wrong phone key.' });
  db.prepare('UPDATE shops SET phone_seen = ? WHERE id = ?').run(now(), s.id);
  req.shop = s; next();
}
app.post('/api/phone/heartbeat', phoneAuth, (req, res) => res.json({ ok: true, shop: req.shop.name }));

app.post('/api/phone/payment', phoneAuth, (req, res) => {
  const text = String(req.body.text || '').slice(0, 500);
  const appName = String(req.body.app || '').slice(0, 100);
  const dedupe = req.shop.id + ':' + String(req.body.id || crypto.createHash('sha1').update(text).digest('hex')).slice(0, 200);
  const amount = parseReceived(text);
  try {
    db.prepare('INSERT INTO payments (shop_id, amount_paise, app, text, dedupe, created) VALUES (?, ?, ?, ?, ?, ?)')
      .run(req.shop.id, amount, appName, text, dedupe, now());
  } catch { return res.json({ ok: true, duplicate: true }); }
  if (!amount) return res.json({ ok: true, matched: false, reason: 'not a received-payment message' });
  const since = now() - MATCH_WINDOW_MIN * 60000;
  const j = db.prepare("SELECT * FROM jobs WHERE shop_id = ? AND payable_paise = ? AND status IN ('awaiting_payment','expired') AND ordered > ? ORDER BY ordered DESC LIMIT 1")
    .get(req.shop.id, amount, since);
  if (!j) return res.json({ ok: true, matched: false, amount: rupees(amount) });
  db.prepare("UPDATE jobs SET status='paid', paid=?, payment_ref=? WHERE id=? AND status IN ('awaiting_payment','expired')").run(now(), appName, j.id);
  db.prepare('UPDATE payments SET job_id = ? WHERE dedupe = ?').run(j.id, dedupe);
  res.json({ ok: true, matched: true, code: j.code, amount: rupees(amount) });
});

// ---------- housekeeping: delete customer files ----------
const cleaner = setInterval(() => {
  const t = now();
  const old = db.prepare(`SELECT id, file FROM jobs WHERE file IS NOT NULL AND (
      (status = 'printed' AND printed < ?) OR created < ? OR (status IN ('uploaded','expired') AND created < ?))`)
    .all(t - 2 * 3600000, t - 24 * 3600000, t - 3 * 3600000);
  for (const j of old) {
    fs.unlink(path.join(FILE_DIR, j.file), () => {});
    db.prepare('UPDATE jobs SET file = NULL WHERE id = ?').run(j.id);
  }
  db.prepare('DELETE FROM sessions WHERE created < ?').run(t - 30 * 86400000);
}, 10 * 60000);
cleaner.unref();

app.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: `File too large. Max ${MAX_FILE_MB} MB.` });
  console.error(err);
  res.status(500).json({ error: 'Something went wrong.' });
});

function start(port = PORT) {
  return new Promise((resolve, reject) => {
    const srv = app.listen(port, () => resolve(srv));
    srv.on('error', reject);
  });
}
if (require.main === module) {
  start().then(() => console.log(`Q-Printer server running on port ${PORT}`));
}
module.exports = { app, start, setBaseUrl, parseReceived };
