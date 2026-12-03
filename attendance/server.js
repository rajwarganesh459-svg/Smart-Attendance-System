// Classroom attendance system - zero dependencies. Run: node server.js
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = process.env.PORT || 3000, DBFILE = path.join(process.env.DATA_DIR || __dirname, 'data.json');
const FRESH_MS = 45000;           // a student's location report must be this recent
let db = { users: [], groups: [], rounds: [], attendance: [] };
try { db = JSON.parse(fs.readFileSync(DBFILE)); } catch {}
const save = () => fs.writeFile(DBFILE, JSON.stringify(db), () => {});
const uid = () => crypto.randomBytes(6).toString('hex');
const today = () => new Date().toLocaleDateString('en-CA');
const hash = (p, s) => crypto.scryptSync(p, s, 32).toString('hex');
const tokens = new Map(), beats = new Map(), clients = new Map();

const push = (userId, ev, data) => (clients.get(userId) || new Set()).forEach(r => r.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`));
const meters = (a, b) => { const R = 6371000, t = x => x * Math.PI / 180;
  const d = Math.sin(t(b.lat - a.lat) / 2) ** 2 + Math.cos(t(a.lat)) * Math.cos(t(b.lat)) * Math.sin(t(b.lng - a.lng) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(d)); };
const ipOf = req => (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim().replace('::ffff:', '');
const newCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');
const pub = u => ({ id: u.id, name: u.name, role: u.role });
class Err extends Error { constructor(c, m) { super(m); this.c = c; } }
const need = (ok, c, m) => { if (!ok) throw new Err(c, m); };

const routes = [];
const route = (m, p, fn) => routes.push([m, new RegExp('^' + p.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn]);
const myGroup = (ctx, role) => { const g = db.groups.find(g => g.id === ctx.p.id);
  need(g, 404, 'Group not found');
  need(role === 'teacher' ? g.teacherId === ctx.u.id : g.members.includes(ctx.u.id), 403, 'Not allowed');
  return g; };
const teacherOnly = c => need(c.u.role === 'teacher', 403, 'Teachers only');
const studentOnly = c => need(c.u.role === 'student', 403, 'Students only');

route('POST', '/api/register', c => {
  const { name, password, role } = c.b;
  need(name && password && password.length >= 4 && ['teacher', 'student'].includes(role), 400, 'Name, role and a 4+ character password are required');
  need(!db.users.find(u => u.name.toLowerCase() === name.toLowerCase()), 409, 'That name is taken');
  const salt = crypto.randomBytes(8).toString('hex');
  const u = { id: uid(), name: name.trim(), role, salt, pw: hash(password, salt) };
  db.users.push(u); save(); return login(u);
});
const login = u => { const t = crypto.randomBytes(24).toString('hex'); tokens.set(t, u.id); return { token: t, user: pub(u) }; };
route('POST', '/api/login', c => {
  const u = db.users.find(u => u.name.toLowerCase() === (c.b.name || '').toLowerCase());
  need(u && u.pw === hash(c.b.password || '', u.salt), 401, 'Wrong name or password');
  return login(u);
});
route('GET', '/api/me', c => pub(c.u));

route('POST', '/api/groups', c => { teacherOnly(c); need(c.b.name, 400, 'Group name required');
  const g = { id: uid(), name: c.b.name.trim(), joinCode: crypto.randomBytes(3).toString('hex').toUpperCase(), teacherId: c.u.id, members: [] };
  db.groups.push(g); save(); return g; });
route('POST', '/api/groups/join', c => { studentOnly(c);
  const g = db.groups.find(g => g.joinCode === (c.b.joinCode || '').trim().toUpperCase());
  need(g, 404, 'No group has that join code');
  if (!g.members.includes(c.u.id)) g.members.push(c.u.id); save(); return { id: g.id, name: g.name }; });
route('GET', '/api/groups', c => db.groups
  .filter(g => c.u.role === 'teacher' ? g.teacherId === c.u.id : g.members.includes(c.u.id))
  .map(g => ({ id: g.id, name: g.name, joinCode: c.u.role === 'teacher' ? g.joinCode : undefined, students: g.members.length })));

route('POST', '/api/heartbeat', c => { studentOnly(c);
  beats.set(c.u.id, { lat: +c.b.lat, lng: +c.b.lng, hasGps: Number.isFinite(+c.b.lat) && c.b.lat !== null, ip: ipOf(c.req), t: Date.now() });
  return { ok: true }; });

// Teacher clicks "Send code": only students physically in class receive one.
// Shared by the manual button and the automatic scheduler.
function sendRound(g, { mode, lat, lng, ip, radius, minutes }) {
  mode = mode === 'wifi' ? 'wifi' : 'gps'; radius = Math.min(Math.max(+radius || 100, 10), 1000); minutes = Math.min(Math.max(+minutes || 2, 1), 15);
  const here = { lat: +lat, lng: +lng };
  if (mode === 'gps') need(Number.isFinite(here.lat) && Number.isFinite(here.lng) && lat !== null, 400, 'Classroom location is missing. Allow location access, or use Wi-Fi mode');
  const round = { id: uid(), groupId: g.id, date: today(), createdAt: Date.now(), expiresAt: Date.now() + minutes * 60000, codes: {} };
  const sent = [], skipped = [];
  for (const sid of g.members) {
    const s = db.users.find(u => u.id === sid), b = beats.get(sid); let why = null;
    if (!b || Date.now() - b.t > FRESH_MS) why = 'Not online (app closed)';
    else if (mode === 'wifi' && b.ip !== ip) why = 'Not on the classroom Wi-Fi';
    else if (mode === 'gps' && (!b.hasGps || !Number.isFinite(b.lat))) why = 'Location not shared';
    else if (mode === 'gps' && meters(here, b) > radius) why = `Outside ${radius} m (${Math.round(meters(here, b))} m away)`;
    if (why) { skipped.push({ name: s.name, reason: why }); continue; }
    round.codes[sid] = newCode(); sent.push(s.name);
    push(sid, 'code', { groupId: g.id, groupName: g.name, code: round.codes[sid], expiresAt: round.expiresAt });
  }
  db.rounds.push(round); save(); return { sent, skipped, expiresAt: round.expiresAt };
}
route('POST', '/api/groups/:id/send-code', c => { teacherOnly(c); const g = myGroup(c, 'teacher');
  return sendRound(g, { ...c.b, ip: ipOf(c.req) }); });

// ---- Automatic sending: timetable saved once, server sends at class time ----
route('GET', '/api/groups/:id/schedule', c => { teacherOnly(c); return myGroup(c, 'teacher').schedule || null; });
route('POST', '/api/groups/:id/schedule', c => { teacherOnly(c); const g = myGroup(c, 'teacher'), b = c.b;
  need(/^([01]\d|2[0-3]):[0-5]\d$/.test(b.time || ''), 400, 'Enter a time like 09:00');
  need(Array.isArray(b.days) && b.days.every(d => d >= 0 && d <= 6), 400, 'Pick the class days');
  const mode = b.mode === 'wifi' ? 'wifi' : 'gps';
  if (mode === 'gps') need(Number.isFinite(+b.lat) && Number.isFinite(+b.lng) && b.lat !== null, 400, 'Allow location access so the classroom location can be saved');
  g.schedule = { enabled: !!b.enabled, days: b.days.map(Number), time: b.time, mode, radius: +b.radius || 100, minutes: +b.minutes || 2,
    lat: mode === 'gps' ? +b.lat : null, lng: mode === 'gps' ? +b.lng : null, ip: ipOf(c.req) };
  g.lastRun = null; save(); return g.schedule; });
setInterval(() => {                      // checks the clock every 15 seconds (server local time; set TZ env if needed)
  const d = new Date(), hm = d.toTimeString().slice(0, 5), key = today() + ' ' + hm;
  for (const g of db.groups) { const s = g.schedule;
    if (!s || !s.enabled || !s.days.includes(d.getDay()) || s.time !== hm || g.lastRun === key) continue;
    g.lastRun = key;
    try { const r = sendRound(g, s); console.log(`[auto] ${g.name} ${key}: sent ${r.sent.length}, skipped ${r.skipped.length}`); push(g.teacherId, 'attendance', { groupId: g.id }); }
    catch (e) { console.error('[auto] failed:', e.message); }
  }
  save();
}, 15000);

route('POST', '/api/groups/:id/mark', c => { studentOnly(c); const g = myGroup(c, 'student');
  const code = (c.b.code || '').trim(), now = Date.now();
  const r = db.rounds.filter(r => r.groupId === g.id && r.expiresAt > now).reverse().find(r => r.codes[c.u.id] === code);
  need(r, 400, 'That code is wrong or has expired');
  if (!db.attendance.find(a => a.groupId === g.id && a.date === r.date && a.studentId === c.u.id))
    db.attendance.push({ groupId: g.id, date: r.date, studentId: c.u.id, time: now, method: 'code' });
  save(); push(g.teacherId, 'attendance', { groupId: g.id, name: c.u.name }); return { ok: true }; });
route('GET', '/api/pending', c => { studentOnly(c); const now = Date.now(), out = [];
  for (const r of db.rounds) if (r.expiresAt > now && r.codes[c.u.id]) {
    const g = db.groups.find(g => g.id === r.groupId);
    if (!db.attendance.find(a => a.groupId === g.id && a.date === r.date && a.studentId === c.u.id))
      out.push({ groupId: g.id, groupName: g.name, code: r.codes[c.u.id], expiresAt: r.expiresAt }); }
  return out; });

route('GET', '/api/groups/:id/day', c => { teacherOnly(c); const g = myGroup(c, 'teacher'), date = c.q.get('date') || today();
  return { date, students: g.members.map(sid => { const s = db.users.find(u => u.id === sid);
    const a = db.attendance.find(a => a.groupId === g.id && a.date === date && a.studentId === sid);
    return { id: sid, name: s.name, present: !!a, time: a && a.time, method: a && a.method }; })
    .sort((x, y) => x.name.localeCompare(y.name)) }; });
route('POST', '/api/groups/:id/override', c => { teacherOnly(c); const g = myGroup(c, 'teacher'), date = c.b.date || today();
  need(g.members.includes(c.b.studentId), 400, 'Not a member');
  db.attendance = db.attendance.filter(a => !(a.groupId === g.id && a.date === date && a.studentId === c.b.studentId));
  if (c.b.present) db.attendance.push({ groupId: g.id, date, studentId: c.b.studentId, time: Date.now(), method: 'teacher' });
  save(); return { ok: true }; });

const open = ['/api/login', '/api/register'];
http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (url.pathname === '/healthz') { res.writeHead(200); return res.end('ok'); }
  if (!url.pathname.startsWith('/api/')) {
    const f = url.pathname === '/' ? 'index.html' : path.basename(url.pathname);
    return fs.readFile(path.join(__dirname, 'public', f), (e, d) => e ? (res.writeHead(404), res.end('Not found')) : (res.writeHead(200, { 'Content-Type': f.endsWith('.html') ? 'text/html' : 'text/plain' }), res.end(d)));
  }
  let raw = ''; req.on('data', d => raw += d); req.on('end', () => {
    try {
      const b = raw ? JSON.parse(raw) : {};
      const t = (req.headers.authorization || '').replace('Bearer ', '') || url.searchParams.get('token');
      const u = db.users.find(x => x.id === tokens.get(t));
      if (url.pathname === '/api/events') { need(u, 401, 'Log in first');
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' }); res.write(': ok\n\n');
        if (!clients.has(u.id)) clients.set(u.id, new Set()); clients.get(u.id).add(res);
        return req.on('close', () => clients.get(u.id).delete(res)); }
      for (const [m, rx, fn] of routes) { const mt = rx.exec(url.pathname);
        if (m === req.method && mt) { if (!open.includes(url.pathname)) need(u, 401, 'Log in first');
          return send(200, fn({ req, b, u, p: mt.groups || {}, q: url.searchParams })); } }
      send(404, { error: 'Unknown endpoint' });
    } catch (e) { send(e.c || 500, { error: e.c ? e.message : 'Server error' }); if (!e.c) console.error(e); }
  });
}).listen(PORT, () => console.log('Attendance system running on http://localhost:' + PORT));
