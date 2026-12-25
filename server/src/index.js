const path = require('path');
const fs = require('fs');
// load server/.env (settings)
const ENV_FILE = path.join(__dirname, '..', '.env');
if (fs.existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const express = require('express');
const http = require('http');
const crypto = require('crypto');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const { Server } = require('socket.io');

const store = require('./store');
const { KEYS, enc, dec, encryptBuffer, decryptBuffer, hmac } = require('./crypto');

const PORT = Number(process.env.PORT || 3000);
// DEV_OTP=true -> OTP is returned in the API response (no SMS gateway on a local setup).
const DEV_OTP = (process.env.DEV_OTP ?? 'true') === 'true';
// Disappearing messages: every message (and its shared file) is deleted this many hours after it was sent.
const MESSAGE_TTL_HOURS = Number(process.env.MESSAGE_TTL_HOURS ?? 24);
const MESSAGE_TTL_MS = MESSAGE_TTL_HOURS > 0 ? MESSAGE_TTL_HOURS * 3600 * 1000 : 0;
// Files are kept in server memory, so cap the total.
const MAX_FILES_MB = Number(process.env.MAX_FILES_MB ?? 500);
const MAX_FILE_MB = 25;

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE_MB * 1024 * 1024 } });

// ---------- helpers ----------
const now = () => Date.now();

function normalizePhone(raw) {
  let p = String(raw || '').replace(/\D/g, '');
  if (p.length === 10) p = '91' + p; // default country code India
  if (p.length < 11 || p.length > 15) return null;
  return p;
}

function publicUser(u, online = false, savedName = '') {
  if (!u) return null;
  return {
    id: u.id,
    phone: '+' + dec(u.phoneEnc),
    name: u.registered ? dec(u.nameEnc) || '' : '',
    about: u.registered ? dec(u.aboutEnc) || '' : '',
    lastSeen: u.registered ? u.lastSeen : null,
    online: u.registered && online,
    registered: u.registered,
    savedName: savedName || '',
  };
}

const savedNameFor = (ownerId, contactId) => dec(store.getContact(ownerId, contactId)?.nameEnc) || '';

function publicMessage(m) {
  const f = m.fileId ? store.getFile(m.fileId) : null;
  return {
    id: m.id,
    conversationId: m.conversationId,
    senderId: m.senderId,
    text: dec(m.bodyEnc),
    file: f ? { id: f.id, name: dec(f.nameEnc), mime: dec(f.mimeEnc), size: f.size } : null,
    createdAt: m.createdAt,
    deliveredAt: m.deliveredAt,
    readAt: m.readAt,
  };
}

/** Find a user by phone, or create a not-yet-registered placeholder so chats/contacts can point at it */
function findOrCreateByPhone(phone) {
  const ph = hmac(phone);
  return store.getUserByPhone(ph) || store.createUser({ phoneHash: ph, phoneEnc: enc(phone), registered: false, t: now() });
}

function getConversationFor(convId, userId) {
  const c = store.getConversation(convId);
  if (!c || (c.userA !== userId && c.userB !== userId)) return null;
  return c;
}
const otherId = (c, me) => (c.userA === me ? c.userB : c.userA);

// online users: userId -> number of open sockets
const onlineCount = new Map();
const isOnline = (id) => (onlineCount.get(id) || 0) > 0;

function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  try {
    const { uid } = jwt.verify(token, KEYS.jwtSecret);
    const user = store.getUser(uid);
    if (!user || !user.registered) throw new Error('no user'); // e.g. server restarted -> log in again
    req.user = user;
    next();
  } catch {
    res.status(401).json({ error: 'Your session has ended. Please log in again' });
  }
}

// ---------- auth (mobile number + OTP) ----------
app.post('/api/auth/request-otp', (req, res) => {
  const phone = normalizePhone(req.body.phone);
  if (!phone) return res.status(400).json({ error: 'Please enter a valid mobile number' });
  const code = String(crypto.randomInt(100000, 1000000));
  store.setOtp(hmac(phone), { codeHash: hmac('otp:' + code), expiresAt: now() + 5 * 60 * 1000, attempts: 0 });
  console.log(`[OTP] +${phone} -> ${code}`);
  res.json({ ok: true, phone: '+' + phone, ...(DEV_OTP ? { devOtp: code } : {}) });
});

app.post('/api/auth/verify-otp', (req, res) => {
  const phone = normalizePhone(req.body.phone);
  if (!phone) return res.status(400).json({ error: 'Please enter a valid mobile number' });
  const ph = hmac(phone);
  const otp = store.getOtp(ph);
  if (!otp || otp.expiresAt < now()) return res.status(400).json({ error: 'OTP has expired. Please request a new one' });
  if (otp.attempts >= 5) return res.status(429).json({ error: 'Too many wrong attempts. Please request a new OTP' });
  if (otp.codeHash !== hmac('otp:' + String(req.body.code || '').trim())) {
    otp.attempts++;
    return res.status(400).json({ error: 'Incorrect OTP' });
  }
  store.deleteOtp(ph);

  let user = store.getUserByPhone(ph);
  let isNew = false;
  if (!user) {
    user = store.createUser({ phoneHash: ph, phoneEnc: enc(phone), aboutEnc: enc('Hey there! I am using LocalChat.'), registered: true, t: now() });
    isNew = true;
    io.emit('user:new', publicUser(user));
  } else if (!user.registered) {
    // someone had added this number earlier — the person now joins and gets those chats
    Object.assign(user, { registered: true, aboutEnc: enc('Hey there! I am using LocalChat.'), lastSeen: now() });
    isNew = true;
    io.emit('user:new', publicUser(user));
  }
  const token = jwt.sign({ uid: user.id }, KEYS.jwtSecret, { expiresIn: '30d' });
  res.json({ token, user: publicUser(user, true), isNew });
});

// ---------- profile ----------
app.get('/api/me', auth, (req, res) => res.json(publicUser(req.user, true)));

// settings the app needs to know (e.g. how long messages live)
// bootId changes on every server start: phones use it to tell apart message ids from different runs
const BOOT_ID = crypto.randomBytes(4).toString('hex');
const APK_FILE = path.join(__dirname, '..', 'public', 'download', 'LocalChat.apk');
app.get('/api/config', (_req, res) =>
  res.json({ messageTtlMs: MESSAGE_TTL_MS, bootId: BOOT_ID, apkAvailable: fs.existsSync(APK_FILE) || !!process.env.APK_URL })
);

app.put('/api/me', auth, (req, res) => {
  const u = req.user;
  const name = String(req.body.name ?? dec(u.nameEnc) ?? '').trim().slice(0, 50);
  const about = String(req.body.about ?? dec(u.aboutEnc) ?? '').trim().slice(0, 140);
  u.nameEnc = enc(name);
  u.aboutEnc = enc(about);
  const pub = publicUser(u, true);
  io.emit('user:updated', pub);
  res.json(pub);
});

// contacts = all registered users + numbers this user added (even if not registered yet)
app.get('/api/users', auth, (req, res) => {
  const me = req.user.id;
  const mine = store.contactsOf(me);
  const list = store
    .allUsers()
    .filter((u) => u.id !== me && (u.registered || mine.has(u.id)))
    .map((u) => publicUser(u, isOnline(u.id), dec(mine.get(u.id)?.nameEnc)));
  const label = (u) => (u.savedName || u.name || u.phone).toLowerCase();
  list.sort((a, b) => label(a).localeCompare(label(b)));
  res.json(list);
});

// add / rename a contact by mobile number (works even if the number is not on LocalChat yet)
app.post('/api/contacts', auth, (req, res) => {
  const p = normalizePhone(req.body.phone);
  if (!p) return res.status(400).json({ error: 'Please enter a valid mobile number' });
  if (hmac(p) === req.user.phoneHash) return res.status(400).json({ error: 'This is your own number' });
  const name = String(req.body.name || '').trim().slice(0, 50);
  const u = findOrCreateByPhone(p);
  store.saveContact(req.user.id, u.id, name ? enc(name) : null, now());
  res.json(publicUser(u, isOnline(u.id), savedNameFor(req.user.id, u.id)));
});

// ---------- conversations ----------
function conversationSummary(c, me) {
  const other = store.getUser(otherId(c, me));
  const list = store.messagesOf(c.id);
  const last = list[list.length - 1];
  return {
    id: c.id,
    other: publicUser(other, isOnline(other.id), savedNameFor(me, other.id)),
    lastMessage: last ? publicMessage(last) : null,
    unread: list.filter((m) => m.senderId !== me && !m.readAt).length,
    updatedAt: last ? last.createdAt : c.createdAt,
  };
}

app.get('/api/conversations', auth, (req, res) => {
  const me = req.user.id;
  const list = store.conversationsOf(me).map((c) => conversationSummary(c, me));
  list.sort((a, b) => b.updatedAt - a.updatedAt);
  res.json(list);
});

// open (or create) a chat with a user, by userId or phone
app.post('/api/conversations', auth, (req, res) => {
  const me = req.user.id;
  let other = null;
  if (req.body.userId) {
    other = store.getUser(req.body.userId);
    // a not-yet-registered number is only reachable by people who added it themselves
    if (other && !other.registered && !store.getContact(me, other.id)) other = null;
  } else if (req.body.phone) {
    const p = normalizePhone(req.body.phone);
    if (!p) return res.status(400).json({ error: 'Please enter a valid mobile number' });
    if (hmac(p) === req.user.phoneHash) return res.status(400).json({ error: 'You cannot start a chat with yourself' });
    other = findOrCreateByPhone(p); // not registered yet -> chat waits for them
  }
  if (!other) return res.status(404).json({ error: 'User not found' });
  if (other.id === me) return res.status(400).json({ error: 'You cannot start a chat with yourself' });
  res.json(conversationSummary(store.openConversation(me, other.id, now()), me));
});

app.get('/api/conversations/:id/messages', auth, (req, res) => {
  const c = getConversationFor(req.params.id, req.user.id);
  if (!c) return res.status(404).json({ error: 'Chat not found' });
  const before = Number(req.query.before) || Infinity;
  const older = store.messagesOf(c.id).filter((m) => m.id < before);
  res.json(older.slice(-50).map(publicMessage));
});

function deliver(c, m) {
  const to = otherId(c, m.senderId);
  if (isOnline(to)) m.deliveredAt = now();
  const msg = publicMessage(m);
  io.to('user:' + to).emit('message:new', msg);
  io.to('user:' + m.senderId).emit('message:new', msg);
  return msg;
}

app.post('/api/conversations/:id/messages', auth, (req, res) => {
  const c = getConversationFor(req.params.id, req.user.id);
  if (!c) return res.status(404).json({ error: 'Chat not found' });
  const text = String(req.body.text || '').trim();
  if (!text) return res.status(400).json({ error: 'Message cannot be empty' });
  if (text.length > 5000) return res.status(400).json({ error: 'Message is too long (max 5000 characters)' });
  const m = store.addMessage({ conversationId: c.id, senderId: req.user.id, bodyEnc: enc(text), t: now() });
  res.json(deliver(c, m));
});

// share a file / image / document (kept encrypted in memory)
app.post('/api/conversations/:id/files', auth, upload.single('file'), (req, res) => {
  const c = getConversationFor(req.params.id, req.user.id);
  if (!c) return res.status(404).json({ error: 'Chat not found' });
  if (!req.file) return res.status(400).json({ error: 'No file was selected' });
  if (store.fileBytes() + req.file.size > MAX_FILES_MB * 1024 * 1024)
    return res.status(507).json({ error: 'Server storage for files is full. Please try again later' });
  const name = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
  const f = store.addFile({
    ownerId: req.user.id,
    nameEnc: enc(name),
    mimeEnc: enc(req.file.mimetype || 'application/octet-stream'),
    size: req.file.size,
    data: encryptBuffer(req.file.buffer),
    t: now(),
  });
  const caption = String(req.body.text || '').trim().slice(0, 1000);
  const m = store.addMessage({ conversationId: c.id, senderId: req.user.id, bodyEnc: caption ? enc(caption) : null, fileId: f.id, t: now() });
  res.json(deliver(c, m));
});

app.get('/api/files/:id', auth, (req, res) => {
  const f = store.getFile(req.params.id);
  // only participants of a conversation containing this file can download it
  const allowed =
    f && store.conversationsOf(req.user.id).some((c) => store.messagesOf(c.id).some((m) => m.fileId === f.id));
  if (!allowed) return res.status(404).json({ error: 'File not found or it has expired' });
  res.setHeader('Content-Type', dec(f.mimeEnc));
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(dec(f.nameEnc))}`);
  res.send(decryptBuffer(f.data));
});

app.post('/api/conversations/:id/read', auth, (req, res) => {
  const c = getConversationFor(req.params.id, req.user.id);
  if (!c) return res.status(404).json({ error: 'Chat not found' });
  const t = now();
  for (const m of store.messagesOf(c.id)) {
    if (m.senderId !== req.user.id && !m.readAt) {
      m.readAt = t;
      m.deliveredAt = m.deliveredAt || t;
    }
  }
  io.to('user:' + otherId(c, req.user.id)).emit('message:read', { conversationId: c.id, readAt: t });
  res.json({ ok: true });
});

// ---------- Android app download: put LocalChat.apk in server/public/download/ ----------
app.use('/download', express.static(path.join(__dirname, '..', 'public', 'download'), {
  setHeaders: (res) => res.setHeader('Content-Type', 'application/vnd.android.package-archive'),
}));
// no local copy? send people to the APK built on GitHub (APK_URL in .env)
app.get('/download/LocalChat.apk', (_req, res) =>
  process.env.APK_URL ? res.redirect(process.env.APK_URL) : res.status(404).json({ error: 'APK not available yet' })
);
app.use('/download', (_req, res) => res.status(404).json({ error: 'APK not available yet' }));

// ---------- serve Angular build (production / LAN use) ----------
const CLIENT_DIST = path.join(__dirname, '..', '..', 'client', 'dist', 'client', 'browser');
if (fs.existsSync(CLIENT_DIST)) {
  app.use(express.static(CLIENT_DIST));
  app.get(/^\/(?!api|socket\.io).*/, (_req, res) => res.sendFile(path.join(CLIENT_DIST, 'index.html')));
}

// unknown API route -> JSON 404 (instead of Express' HTML page)
app.use('/api', (req, res) => res.status(404).json({ error: `API not found: ${req.method} ${req.originalUrl}` }));

app.use((err, _req, res, _next) => {
  if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: `File is too large (max ${MAX_FILE_MB} MB)` });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid request data' });
  console.error('[error]', err);
  res.status(500).json({ error: 'Something went wrong on the server. Please try again' });
});

// ---------- realtime (socket.io) ----------
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

io.use((socket, next) => {
  try {
    const { uid } = jwt.verify(socket.handshake.auth?.token, KEYS.jwtSecret);
    if (!store.getUser(uid)?.registered) throw new Error('no user');
    socket.data.uid = uid;
    next();
  } catch {
    next(new Error('Unauthorized'));
  }
});

io.on('connection', (socket) => {
  const uid = socket.data.uid;
  socket.join('user:' + uid);
  const wasOnline = isOnline(uid);
  onlineCount.set(uid, (onlineCount.get(uid) || 0) + 1);

  socket.on('typing', ({ conversationId, typing } = {}) => {
    const c = getConversationFor(conversationId, uid);
    if (c) io.to('user:' + otherId(c, uid)).emit('typing', { conversationId: c.id, userId: uid, typing: !!typing });
  });

  socket.on('disconnect', () => {
    const n = (onlineCount.get(uid) || 1) - 1;
    onlineCount.set(uid, n);
    if (n <= 0) {
      const t = now();
      const u = store.getUser(uid);
      if (u) u.lastSeen = t;
      io.emit('presence', { userId: uid, online: false, lastSeen: t });
    }
  });

  if (!wasOnline) {
    io.emit('presence', { userId: uid, online: true });
    // mark pending messages to this user as delivered (double grey tick)
    const t = now();
    for (const c of store.conversationsOf(uid)) {
      let any = false;
      for (const m of store.messagesOf(c.id)) {
        if (m.senderId !== uid && !m.deliveredAt) {
          m.deliveredAt = t;
          any = true;
        }
      }
      if (any) io.to('user:' + otherId(c, uid)).emit('message:delivered', { conversationId: c.id, deliveredAt: t });
    }
  }
});

// ---------- disappearing messages: delete everything older than the TTL ----------
function purgeExpired() {
  const t = now();
  const cutoff = MESSAGE_TTL_MS ? t - MESSAGE_TTL_MS : null;
  const { msgCount, fileCount } = store.purge(cutoff, t);
  if (msgCount) {
    console.log(`[cleanup] ${msgCount} message(s) and ${fileCount} file(s) older than ${MESSAGE_TTL_HOURS}h deleted`);
    io.emit('messages:expired', { before: cutoff });
  }
}

server.listen(PORT, '0.0.0.0', () => {
  console.log(`LocalChat running on http://localhost:${PORT} (no database: data is kept in memory)`);
  if (MESSAGE_TTL_MS) console.log(`Messages and files are deleted ${MESSAGE_TTL_HOURS} hours after they are sent`);
  console.log('Note: restarting the server clears all users, chats and files');
  if (DEV_OTP) console.log('DEV_OTP mode: OTP is shown on the login screen and in this console (no SMS gateway)');
  // check every minute (more often only if the TTL itself is very short)
  setInterval(purgeExpired, MESSAGE_TTL_MS ? Math.min(60_000, Math.max(1000, MESSAGE_TTL_MS / 4)) : 60_000);
});
