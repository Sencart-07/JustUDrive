'use strict';
// Just U Drive – full-stack server. Zero npm dependencies. Needs Node 22.13+.
const http = require('node:http'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

try { for (const l of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) {
  const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/); if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, ''); } } catch {}
const E = process.env, PORT = +E.PORT || 3000;
const DATA = path.resolve(E.DATA_DIR || path.join(__dirname, 'data')), UP = path.join(DATA, 'uploads');
const PUB = path.join(__dirname, 'public');
fs.mkdirSync(UP, { recursive: true });
if ((E.JWT_SECRET || '').length < 16 || (E.ADMIN_PASSWORD || '').length < 8) {
  console.error('Set JWT_SECRET (16+ chars) and ADMIN_PASSWORD (8+ chars) in .env'); process.exit(1); }

const CARS = JSON.parse(fs.readFileSync(path.join(__dirname, 'cars.json'), 'utf8'));
const db = new DatabaseSync(path.join(DATA, 'app.db'));
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS bookings(ref TEXT PRIMARY KEY,name,phone,car,car_id,service,pickup,drop_loc,from_d,to_d,days INT,total INT,deposit INT,notes,status TEXT DEFAULT 'Pending',paid INT DEFAULT 0,order_id,created INT);
CREATE TABLE IF NOT EXISTS enquiries(id INTEGER PRIMARY KEY AUTOINCREMENT,name,topic,message,status TEXT DEFAULT 'new',created INT);
CREATE TABLE IF NOT EXISTS fleet(id TEXT PRIMARY KEY,data TEXT);
CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY,v TEXT);`);
try { db.exec('ALTER TABLE bookings ADD COLUMN updated INT'); } catch {}
try { db.exec('ALTER TABLE bookings ADD COLUMN user_id INT'); } catch {}
db.exec('CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY AUTOINCREMENT,name,phone,email,salt,hash,created INT)');
for (const c of ['address', 'dl_enc', 'dl_exp', 'id_type', 'id_enc', 'addrs']) try { db.exec('ALTER TABLE users ADD COLUMN ' + c + ' TEXT'); } catch {}
CARS.forEach((c, i) => db.prepare('INSERT OR IGNORE INTO fleet VALUES(?,?)').run(String(i), JSON.stringify({ price: c.price, perKm: c.perKm, avail: true })));

const all = (s, ...a) => db.prepare(s).all(...a), one = (s, ...a) => db.prepare(s).get(...a), run = (s, ...a) => db.prepare(s).run(...a);
const err = (code, msg) => Object.assign(new Error(msg), { code });
const str = (s, n) => String(s == null ? '' : s).trim().slice(0, n);
const IST = () => new Date(Date.now() + 19800000).toISOString().slice(0, 10);

// ---- auth (HS256 JWT) + rate limit ----
const b64 = x => Buffer.from(x).toString('base64url');
const hmac = s => crypto.createHmac('sha256', E.JWT_SECRET).update(s).digest('base64url');
const sign = p => { const h = b64('{"alg":"HS256","typ":"JWT"}'), d = b64(JSON.stringify(p)); return `${h}.${d}.${hmac(h + '.' + d)}`; };
const same = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());
const payloadOf = req => { try { const [h, d, s] = (req.headers.authorization || '').replace('Bearer ', '').split('.');
  if (!same(s, hmac(h + '.' + d))) return null; const p = JSON.parse(Buffer.from(d, 'base64url')); return p.exp > Date.now() / 1e3 ? p : null; } catch { return null; } };
const authed = req => { const p = payloadOf(req); return !!p && p.role === 'admin'; };
const hits = new Map(); setInterval(() => hits.clear(), 36e5).unref();
const limited = (req, key, max, ms) => { const k = key + (req.socket.remoteAddress || ''), n = Date.now(), a = (hits.get(k) || []).filter(t => n - t < ms); a.push(n); hits.set(k, a); return a.length > max; };

// ---- data helpers ----
const getCar = id => { const r = one('SELECT data FROM fleet WHERE id=?', String(id)); if (!r) return null;
  const x = JSON.parse(r.data); return x.custom ? x : { ...CARS[+id], ...x }; };
const fleetAll = () => all('SELECT id,data FROM fleet').map(r => ({ id: r.id, ...JSON.parse(r.data) }));
const settings = () => { const o = { wa: E.WHATSAPP || '916394412300', phone: '+91 63944 12300', email: 'justudrivee@gmail.com', addr: 'Jai Nagar, near Takrohi Police Chowki, Indira Nagar, Lucknow 226028', upi: '', pn: 'Just U Drive', drate: '500' };
  all('SELECT k,v FROM settings').forEach(r => o[r.k] = r.v); return o; };
const notify = text => { if (E.TELEGRAM_BOT_TOKEN && E.TELEGRAM_CHAT_ID)
  fetch(`https://api.telegram.org/bot${E.TELEGRAM_BOT_TOKEN}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: E.TELEGRAM_CHAT_ID, text }) }).catch(() => {}); };

function newBooking(b, uid) {
  const name = str(b.name, 60), phone = str(b.phone, 15), from = str(b.from, 10), to = str(b.to, 10), service = b.service;
  if (!name || !/^[0-9+\s-]{10,15}$/.test(phone)) throw err(400, 'Enter your name and a valid phone number');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || to < from || from < IST()) throw err(400, 'Choose valid pick-up and return dates');
  if (service === 'Rent a driver') {
    const pickup = str(b.pickup, 100); if (!pickup) throw err(400, 'Tell us where the driver should report');
    const rate = Math.max(1, Math.round(Number(settings().drate)) || 500);
    const days = Math.max(1, Math.round((Date.parse(to) - Date.parse(from)) / 864e5)), total = days * rate;
    const ref = 'JU' + crypto.randomBytes(3).toString('hex').toUpperCase();
    run('INSERT INTO bookings(ref,name,phone,car,car_id,service,pickup,drop_loc,from_d,to_d,days,total,deposit,notes,created,user_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      ref, name, phone, 'Driver (own car)', 'driver', service, pickup, '', from, to, days, total, 0, str(b.notes, 200), Date.now(), uid || null);
    notify(`New DRIVER request ${ref}\n${name} ${phone}\n${from} to ${to}, ${days} day(s) at Rs ${rate}/day\nTotal Rs ${total}\nDriver to report at: ${pickup}`);
    return { ref, total, deposit: 0 };
  }
  if (!['Self-drive', 'Chauffeur-driven'].includes(service)) throw err(400, 'Choose self-drive or chauffeur-driven');
  const c = getCar(b.carId); if (!c || c.avail === false || c.removed) throw err(400, 'This car is not available');
  const days = Math.max(1, Math.round((Date.parse(to) - Date.parse(from)) / 864e5));
  if (one(`SELECT 1 FROM bookings WHERE car_id=? AND status IN ('Pending','Confirmed') AND ?<to_d AND ?>from_d`, String(b.carId), from, to))
    throw err(409, 'This car is already booked for these dates. Choose other dates or another car.');
  const total = days * c.price + (service === 'Chauffeur-driven' ? days * 500 : 0);
  const deposit = c.cat === 'Budget' ? 5000 : c.cat === 'Sedan' ? 10000 : c.price >= 4500 ? 25000 : 15000;
  const ref = 'JU' + crypto.randomBytes(3).toString('hex').toUpperCase();
  run('INSERT INTO bookings(ref,name,phone,car,car_id,service,pickup,drop_loc,from_d,to_d,days,total,deposit,notes,created,user_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    ref, name, phone, c.name, String(b.carId), service, str(b.pickup, 100), str(b.drop, 100), from, to, days, total, deposit, str(b.notes, 200), Date.now(), uid || null);
  const gmap = x => { if (!x) return 'not given'; const m = x.match(/\((-?\d+\.\d+), (-?\d+\.\d+)\)/);
    return x + ' https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(m ? m[1] + ',' + m[2] : /airport/i.test(x) ? 'Chaudhary Charan Singh International Airport, Lucknow' : x + ', Lucknow'); };
  notify(`New booking ${ref}\n${name} ${phone}\n${c.name} (${service})\n${from} to ${to}, ${days} day(s)\nTotal Rs ${total}\nPick-up: ${gmap(str(b.pickup, 100))}\nDrop: ${gmap(str(b.drop, 100))}`);
  return { ref, total, deposit };
}

async function rzp(method, p, body) {
  const r = await fetch('https://api.razorpay.com/v1' + p, { method, headers: { 'Content-Type': 'application/json',
    Authorization: 'Basic ' + Buffer.from(E.RAZORPAY_KEY_ID + ':' + E.RAZORPAY_KEY_SECRET).toString('base64') }, body: JSON.stringify(body) });
  const j = await r.json(); if (!r.ok) throw err(502, 'Payment provider error'); return j; }
const digits = s => String(s).replace(/\D/g, '').slice(-10);

const pwHash = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
// Licence / ID numbers are stored encrypted (AES-256-GCM, key derived from JWT_SECRET). Do not change JWT_SECRET after launch or saved numbers become unreadable.
const ENCK = crypto.scryptSync(E.JWT_SECRET, 'jud-pii', 32);
const enc = t => { if (!t) return ''; const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', ENCK, iv), d = Buffer.concat([c.update(t, 'utf8'), c.final()]); return [iv, c.getAuthTag(), d].map(x => x.toString('base64')).join('.'); };
const dec = t => { try { if (!t) return ''; const [iv, tag, d] = t.split('.').map(x => Buffer.from(x, 'base64')), k = crypto.createDecipheriv('aes-256-gcm', ENCK, iv); k.setAuthTag(tag); return Buffer.concat([k.update(d), k.final()]).toString('utf8'); } catch { return ''; } };
const parseAddrs = t => { try { const a = JSON.parse(t || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };
const userJson = u => ({ id: u.id, name: u.name, phone: u.phone, email: u.email, address: u.address || '', dl: dec(u.dl_enc), dlExp: u.dl_exp || '', idType: u.id_type || '', idNo: dec(u.id_enc), addrs: parseAddrs(u.addrs) });
const userToken = u => sign({ role: 'user', uid: u.id, exp: Math.floor(Date.now() / 1e3) + 2592000 });
function tellCustomer(ref, status) {
  const r = one('SELECT * FROM bookings WHERE ref=?', ref); if (!r || status === 'Pending') return;
  const words = { Confirmed: 'is CONFIRMED. We look forward to serving you.', Completed: 'is COMPLETED. Thank you for choosing Just U Drive!', Cancelled: 'has been CANCELLED. Please contact us if you need help.' }[status];
  const message = `Hello ${r.name}, your booking ${r.ref} for ${r.car} (${r.from_d} to ${r.to_d}) ${words} Just U Drive`;
  if (E.NOTIFY_WEBHOOK_URL) fetch(E.NOTIFY_WEBHOOK_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ to: '91' + digits(r.phone), name: r.name, ref: r.ref, status, message }) }).catch(() => {});
}
// ---- http helpers ----
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.mp4': 'video/mp4', '.webm': 'video/webm' };
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
const readBody = (req, max) => new Promise((ok, no) => { const a = []; let n = 0;
  req.on('data', d => { n += d.length; if (n > max) { no(err(413, 'Too large')); req.destroy(); } else a.push(d); });
  req.on('end', () => ok(Buffer.concat(a))); req.on('error', no); });
const json = async req => { const b = await readBody(req, 50e3); try { return JSON.parse(b.toString() || '{}'); } catch { throw err(400, 'Bad request'); } };
const isImg = b => (b[0] === 0xFF && b[1] === 0xD8) ? '.jpg' : (b[0] === 0x89 && b[1] === 0x50) ? '.png' : (b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP') ? '.webp' : null;

async function api(req, res, u) {
  const m = req.method, p = u.pathname;
  if (m === 'GET' && p === '/api/public') return send(res, 200, { fleet: fleetAll(), settings: (({ wa, phone, email, addr, upi, pn, drate }) => ({ wa, phone, email, addr, upi, pn, drate }))(settings()),
    booked: all(`SELECT car_id c,from_d f,to_d t FROM bookings WHERE status IN ('Pending','Confirmed') AND car_id<>'driver' AND to_d>=?`, IST()), rzp: E.RAZORPAY_KEY_ID || null });
  if (m === 'POST' && p === '/api/bookings') { if (limited(req, 'bk', 10, 36e5)) throw err(429, 'Too many requests. Try again later.'); const pl = payloadOf(req); return send(res, 200, newBooking(await json(req), pl && pl.role === 'user' ? pl.uid : null)); }
  if (m === 'POST' && p === '/api/enquiries') { if (limited(req, 'eq', 10, 36e5)) throw err(429, 'Too many requests. Try again later.');
    const b = await json(req), name = str(b.name, 60), msg = str(b.message, 500); if (!name || !(msg || b.topic)) throw err(400, 'Add your name and a message');
    run('INSERT INTO enquiries(name,topic,message,created) VALUES(?,?,?,?)', name, str(b.topic, 100), msg, Date.now());
    notify(`New enquiry from ${name}: ${str(b.topic, 100)} ${msg}`); return send(res, 200, { ok: 1 }); }
  if (m === 'POST' && p === '/api/pay/order') { if (!E.RAZORPAY_KEY_ID || !E.RAZORPAY_KEY_SECRET) throw err(503, 'Online payment is not enabled');
    const b = await json(req), r = one('SELECT * FROM bookings WHERE ref=?', str(b.ref, 20));
    if (!r || digits(r.phone) !== digits(b.phone)) throw err(404, 'Booking not found'); if (r.paid) throw err(400, 'Already paid');
    const amount = Math.round(r.total * .25) * 100, o = await rzp('POST', '/orders', { amount, currency: 'INR', receipt: r.ref });
    run('UPDATE bookings SET order_id=? WHERE ref=?', o.id, r.ref); return send(res, 200, { order_id: o.id, amount, key: E.RAZORPAY_KEY_ID }); }
  if (m === 'POST' && p === '/api/pay/verify') { const b = await json(req), r = one('SELECT * FROM bookings WHERE ref=?', str(b.ref, 20));
    if (!r || !r.order_id || r.order_id !== b.razorpay_order_id) throw err(400, 'Invalid payment');
    const exp = crypto.createHmac('sha256', E.RAZORPAY_KEY_SECRET).update(r.order_id + '|' + b.razorpay_payment_id).digest('hex');
    if (!same(exp, b.razorpay_signature)) throw err(400, 'Invalid payment signature');
    run('UPDATE bookings SET paid=1 WHERE ref=?', r.ref); notify(`Advance paid for ${r.ref} (${r.name})`); return send(res, 200, { ok: 1 }); }
  if (m === 'GET' && p === '/api/track') { if (limited(req, 'tr', 40, 36e5)) throw err(429, 'Too many checks. Try again later.');
    const r = one('SELECT * FROM bookings WHERE ref=?', str(u.searchParams.get('ref'), 20).toUpperCase());
    if (!r || digits(r.phone) !== digits(u.searchParams.get('phone') || '')) throw err(404, 'Booking not found. Check the reference and phone number.');
    return send(res, 200, { ref: r.ref, car: r.car, service: r.service, from: r.from_d, to: r.to_d, pickup: r.pickup, drop: r.drop_loc, days: r.days, total: r.total, status: r.status, paid: r.paid, updated: r.updated }); }
  if (m === 'POST' && p === '/api/auth/register') { if (limited(req, 'rg', 10, 36e5)) throw err(429, 'Too many attempts. Try again later.');
    const b = await json(req), name = str(b.name, 60), phone = digits(b.phone || ''), email = str(b.email, 100), pw = String(b.password || '');
    if (!name || phone.length !== 10) throw err(400, 'Enter your name and a valid 10-digit phone number');
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw err(400, 'Enter a valid email or leave it empty');
    if (pw.length < 6 || pw.length > 100) throw err(400, 'Password must be at least 6 characters');
    if (one('SELECT 1 FROM users WHERE phone=?', phone)) throw err(409, 'This phone number already has an account. Please login.');
    const salt = crypto.randomBytes(16).toString('hex'), r = run('INSERT INTO users(name,phone,email,salt,hash,created) VALUES(?,?,?,?,?,?)', name, phone, email, salt, pwHash(pw, salt), Date.now());
    const u = one('SELECT * FROM users WHERE id=?', Number(r.lastInsertRowid)); return send(res, 200, { token: userToken(u), user: userJson(u) }); }
  if (m === 'POST' && p === '/api/auth/login') { if (limited(req, 'ul', 15, 9e5)) throw err(429, 'Too many attempts. Wait 15 minutes.');
    const b = await json(req), u = one('SELECT * FROM users WHERE phone=?', digits(b.phone || ''));
    if (!u || !same(pwHash(String(b.password || ''), u.salt), u.hash)) throw err(401, 'Wrong phone number or password');
    return send(res, 200, { token: userToken(u), user: userJson(u) }); }
  if (m === 'GET' && p === '/api/me') { const pl = payloadOf(req); if (!pl || pl.role !== 'user') throw err(401, 'Please login');
    const u = one('SELECT * FROM users WHERE id=?', pl.uid); if (!u) throw err(401, 'Please login');
    const rows = all('SELECT * FROM bookings ORDER BY created DESC LIMIT 300').filter(r => r.user_id === u.id || digits(r.phone) === u.phone);
    return send(res, 200, { user: userJson(u), bookings: rows.map(r => ({ ref: r.ref, car: r.car, service: r.service, from: r.from_d, to: r.to_d, pickup: r.pickup, drop: r.drop_loc, days: r.days, total: r.total, status: r.status, paid: r.paid })) }); }
  if (m === 'PUT' && p === '/api/me') { const pl = payloadOf(req); if (!pl || pl.role !== 'user') throw err(401, 'Please login');
    if (limited(req, 'pf', 40, 36e5)) throw err(429, 'Too many changes. Try again later.');
    const u = one('SELECT * FROM users WHERE id=?', pl.uid); if (!u) throw err(401, 'Please login'); const b = await json(req), set = {};
    if (b.name !== undefined) { const n = str(b.name, 60); if (!n) throw err(400, 'Enter your name'); set.name = n; }
    if (b.email !== undefined) { const e = str(b.email, 100); if (e && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) throw err(400, 'Enter a valid email or leave it empty'); set.email = e; }
    if (b.address !== undefined) set.address = str(b.address, 200);
    if (b.dl !== undefined) { const d = str(b.dl, 30).toUpperCase(); if (!/^[A-Z0-9 -]*$/.test(d)) throw err(400, 'Licence number can have letters, numbers, space and dash only'); set.dl_enc = enc(d); }
    if (b.dlExp !== undefined) { const d = str(b.dlExp, 10); if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw err(400, 'Choose a valid licence expiry date'); set.dl_exp = d; }
    if (b.idType !== undefined) { if (!['', 'Aadhaar', 'Voter ID', 'Passport', 'PAN', 'Other'].includes(b.idType)) throw err(400, 'Choose a valid ID type'); set.id_type = b.idType; }
    if (b.idNo !== undefined) { const d = str(b.idNo, 30).toUpperCase(); if (!/^[A-Z0-9 -]*$/.test(d)) throw err(400, 'ID number can have letters, numbers, space and dash only'); set.id_enc = enc(d); }
    if (b.addrs !== undefined) { if (!Array.isArray(b.addrs) || b.addrs.length > 5) throw err(400, 'You can save up to 5 addresses'); set.addrs = JSON.stringify(b.addrs.map(a => ({ label: str(a && a.label, 30), addr: str(a && a.addr, 150) })).filter(a => a.addr)); }
    const ks = Object.keys(set); if (ks.length) run('UPDATE users SET ' + ks.map(k => k + '=?').join(',') + ' WHERE id=?', ...ks.map(k => set[k]), u.id);
    return send(res, 200, { user: userJson(one('SELECT * FROM users WHERE id=?', u.id)) }); }
  if (m === 'POST' && p === '/api/admin/login') { if (limited(req, 'lg', 8, 9e5)) throw err(429, 'Too many attempts. Wait 15 minutes.');
    const b = await json(req); if (!same(b.password || '', E.ADMIN_PASSWORD)) throw err(401, 'Wrong password');
    return send(res, 200, { token: sign({ role: 'admin', exp: Math.floor(Date.now() / 1e3) + 43200 }) }); }
  if (!p.startsWith('/api/admin/')) throw err(404, 'Not found');
  if (!authed(req)) throw err(401, 'Please log in again');
  let x;
  if (m === 'GET' && p === '/api/admin/bookings') return send(res, 200, all('SELECT * FROM bookings ORDER BY created DESC').map(r => ({ ref: r.ref, name: r.name, phone: r.phone, car: r.car, service: r.service, pickup: r.pickup, drop: r.drop_loc, from: r.from_d, to: r.to_d, days: r.days, total: r.total, deposit: r.deposit, notes: r.notes, status: r.status, paid: r.paid, created: r.created })));
  if ((x = p.match(/^\/api\/admin\/bookings\/(\w+)$/))) {
    if (m === 'PUT') { const s = (await json(req)).status; if (!['Pending', 'Confirmed', 'Completed', 'Cancelled'].includes(s)) throw err(400, 'Bad status'); run('UPDATE bookings SET status=?,updated=? WHERE ref=?', s, Date.now(), x[1]); tellCustomer(x[1], s); return send(res, 200, { ok: 1 }); }
    if (m === 'DELETE') { run('DELETE FROM bookings WHERE ref=?', x[1]); return send(res, 200, { ok: 1 }); } }
  if (m === 'GET' && p === '/api/admin/enquiries') return send(res, 200, all('SELECT * FROM enquiries ORDER BY created DESC'));
  if ((x = p.match(/^\/api\/admin\/enquiries\/(\d+)$/))) {
    if (m === 'PUT') { run('UPDATE enquiries SET status=? WHERE id=?', 'done', +x[1]); return send(res, 200, { ok: 1 }); }
    if (m === 'DELETE') { run('DELETE FROM enquiries WHERE id=?', +x[1]); return send(res, 200, { ok: 1 }); } }
  if (m === 'POST' && p === '/api/admin/fleet') { const b = await json(req), price = +b.price; if (!str(b.name, 60) || !(price > 0)) throw err(400, 'Add a name and price');
    const id = 'c' + crypto.randomBytes(4).toString('hex');
    run('INSERT INTO fleet VALUES(?,?)', id, JSON.stringify({ custom: 1, name: str(b.name, 60), cat: ['Budget', 'Sedan', 'Premium'].includes(b.cat) ? b.cat : 'Premium', seats: +b.seats || 5, price, perKm: +b.perKm || 12, auto: b.auto ? 1 : 0, avail: true }));
    return send(res, 200, { id }); }
  if ((x = p.match(/^\/api\/admin\/fleet\/(\w+)$/))) { const r = one('SELECT data FROM fleet WHERE id=?', x[1]); if (!r) throw err(404, 'Not found'); const d = JSON.parse(r.data);
    if (m === 'PUT') { const b = await json(req); if (b.price != null) { if (!(+b.price > 0)) throw err(400, 'Bad price'); d.price = +b.price; } if (b.perKm != null) d.perKm = +b.perKm || 0;
      if (b.avail != null) d.avail = !!b.avail; if (b.img != null) d.img = /^\/uploads\/[\w.]+$/.test(b.img) ? b.img : d.img; run('UPDATE fleet SET data=? WHERE id=?', JSON.stringify(d), x[1]); return send(res, 200, { ok: 1 }); }
    if (m === 'DELETE') { if (d.custom) run('DELETE FROM fleet WHERE id=?', x[1]); else { d.removed = true; run('UPDATE fleet SET data=? WHERE id=?', JSON.stringify(d), x[1]); } return send(res, 200, { ok: 1 }); } }
  if (m === 'PUT' && p === '/api/admin/settings') { const b = await json(req);
    if (b.drate != null) { const n = Math.round(Number(b.drate)); if (!(n >= 1 && n <= 100000)) throw err(400, 'Enter a valid driver rate in rupees per day'); run('INSERT OR REPLACE INTO settings VALUES(?,?)', 'drate', String(n)); }
    for (const k of ['wa', 'phone', 'email', 'addr', 'upi', 'pn']) if (b[k] != null) run('INSERT OR REPLACE INTO settings VALUES(?,?)', k, str(b[k], 200)); return send(res, 200, { ok: 1 }); }
  if (m === 'POST' && p === '/api/admin/upload') { const b = await readBody(req, 5e6), ext = isImg(b); if (!ext) throw err(400, 'Upload a JPG, PNG or WebP image');
    const name = crypto.randomBytes(8).toString('hex') + ext; fs.writeFileSync(path.join(UP, name), b); return send(res, 200, { url: '/uploads/' + name }); }
  throw err(404, 'Not found');
}

function serve(req, res, u) {
  let rel = decodeURIComponent(u.pathname); if (rel === '/') rel = '/index.html';
  const base = rel.startsWith('/uploads/') ? UP : PUB, file = path.resolve(base, '.' + (rel.startsWith('/uploads/') ? rel.slice(8) : rel));
  if (!file.startsWith(base + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end('Not found'); }
  const size = fs.statSync(file).size, type = MIME[path.extname(file)] || 'application/octet-stream', cache = rel.startsWith('/uploads/') || /\.(mp4|webm)$/.test(file) ? 'public, max-age=86400' : 'no-cache';
  const rg = (req.headers.range || '').match(/^bytes=(\d*)-(\d*)$/);
  if (rg && (rg[1] || rg[2])) { let a = rg[1] ? +rg[1] : size - +rg[2], z = rg[1] && rg[2] ? +rg[2] : size - 1; z = Math.min(z, size - 1);
    if (a > z || a >= size) { res.writeHead(416, { 'Content-Range': 'bytes */' + size }); return res.end(); }
    res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${a}-${z}/${size}`, 'Accept-Ranges': 'bytes', 'Content-Length': z - a + 1, 'Cache-Control': cache });
    return fs.createReadStream(file, { start: a, end: z }).pipe(res); }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': size, 'Accept-Ranges': 'bytes', 'Cache-Control': cache });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res); }

http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  try { const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/api/')) await api(req, res, u); else if (req.method === 'GET' || req.method === 'HEAD') serve(req, res, u); else throw err(405, 'Method not allowed');
  } catch (e) { if (!res.headersSent) send(res, e.code >= 400 && e.code < 600 ? e.code : 500, { error: e.code ? e.message : 'Server error' }); if (!e.code) console.error(e); }
}).listen(PORT, () => console.log('Just U Drive running on http://localhost:' + PORT));
