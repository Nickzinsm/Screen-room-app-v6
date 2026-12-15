const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { WebSocketServer } = require('ws');
const crypto = require('crypto');
const db = require('./db');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_PEERS_PER_ROOM = Math.max(2, Number(process.env.MAX_PEERS_PER_ROOM || 12));
const ROOM_TTL_MS = Math.max(5 * 60_000, Number(process.env.ROOM_TTL_MS || 6 * 60 * 60_000));
const HEARTBEAT_MS = 25_000;
const CHAT_MAX_LEN = 500;
const CHAT_HISTORY = 50;
// When a socket drops (bad 4G/Wi-Fi), keep the person in the room for a while so they can resume
// with the same id. The video itself flows peer-to-peer and keeps playing meanwhile.
const RESUME_GRACE_MS = 25_000;
const QUEUE_LIMIT = 300;
const SESSION_DAYS = 180;
const ROOM_MAX_IDLE_DAYS = Number(process.env.ROOM_MAX_IDLE_DAYS || 60);
const MAX_ROOMS_PER_USER = 20;
const AVATARS = ['verde', 'ciano', 'azul', 'roxo', 'rosa', 'vermelho', 'laranja', 'amarelo'];

const app = express();
const server = http.createServer(app);
// Two WebSocket channels on the same port: /signal (rooms/calls) and /live (friends, messages, ringing).
const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
const liveWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
server.on('upgrade', (req, socket, head) => {
  const pathname = (req.url || '').split('?')[0];
  const target = pathname === '/signal' ? wss : pathname === '/live' ? liveWss : null;
  if (!target) { socket.destroy(); return; }
  target.handleUpgrade(req, socket, head, (ws) => target.emit('connection', ws, req));
});
const rooms = new Map(); // room -> { peers: Map<id,{ws,name,sharing,media}>, chat: [], lastActivity }

app.disable('x-powered-by');
app.set('trust proxy', true);

// Service worker and manifest must never be cached aggressively, or updates won't reach installed apps.
app.use((req, res, next) => {
  if (req.path === '/sw.js' || req.path === '/manifest.webmanifest') {
    res.setHeader('Cache-Control', 'no-cache');
  }
  next();
});

// Find the folder that holds index.html. Normally it is ./public, but if the files were uploaded
// to GitHub without the folder structure (all in the root), this still finds them.
const STATIC_CANDIDATES = [
  path.join(__dirname, 'public'),
  path.join(__dirname, 'screen-room-app', 'public'),
  __dirname
];
const STATIC_DIR = STATIC_CANDIDATES.find((dir) => fs.existsSync(path.join(dir, 'index.html')));
if (STATIC_DIR) {
  console.log(`Serving site from ${STATIC_DIR}`);
} else {
  console.error('index.html não encontrado! Procurado em:', STATIC_CANDIDATES.join(', '));
}

// Never expose server files when the site is served from the project root.
const PRIVATE_FILES = /^\/(server\.js|package(-lock)?\.json|dockerfile|render\.yaml|\.env.*|start\.bat|readme\.md|\.git.*|node_modules.*|android-app.*|assetlinks\.json|db\.js|social\.js|data\/.*)$/i;
app.use((req, res, next) => (PRIVATE_FILES.test(req.path) ? res.status(404).end() : next()));

// If the avatars ended up in the root instead of /avatars, still serve them.
app.use('/avatars', (req, res, next) => {
  if (!STATIC_DIR) return next();
  if (fs.existsSync(path.join(STATIC_DIR, 'avatars', path.basename(req.path)))) return next();
  const flat = path.join(STATIC_DIR, path.basename(req.path));
  if (fs.existsSync(flat)) return res.sendFile(flat);
  next();
});

// If the icons ended up in the root instead of /icons, still serve them under /icons.
app.use('/icons', (req, res, next) => {
  if (!STATIC_DIR) return next();
  const flat = path.join(STATIC_DIR, path.basename(req.path));
  if (fs.existsSync(path.join(STATIC_DIR, 'icons', path.basename(req.path)))) return next();
  if (fs.existsSync(flat)) return res.sendFile(flat);
  next();
});

if (STATIC_DIR) app.use(express.static(STATIC_DIR, { extensions: ['html'], dotfiles: 'ignore' }));

// ======================= Accounts API =======================
app.use('/api', express.json({ limit: '8kb' }));
app.use('/api', (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

const USERNAME_RE = /^[A-Za-z0-9_.]{3,20}$/;

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}
function checkPassword(password, stored) {
  const [kind, salt, hash] = String(stored).split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const test = crypto.scryptSync(password, salt, 64);
  const real = Buffer.from(hash, 'hex');
  return real.length === test.length && crypto.timingSafeEqual(real, test);
}

// Simple brute-force protection for login/register: 20 tries per 10 minutes per IP.
const attempts = new Map();
function tooManyAttempts(ip) {
  const now = Date.now();
  const list = (attempts.get(ip) || []).filter((t) => now - t < 10 * 60_000);
  list.push(now);
  attempts.set(ip, list);
  return list.length > 20;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of attempts) if (!v.some((t) => now - t < 10 * 60_000)) attempts.delete(k); }, 10 * 60_000).unref();

async function newSession(user) {
  const token = crypto.randomBytes(32).toString('hex');
  await db.createSession(token, user.id, Date.now() + SESSION_DAYS * 86400_000);
  return token;
}

function bearer(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : '';
}

const asyncRoute = (fn) => (req, res) => fn(req, res).catch((e) => {
  console.error('[api]', e);
  res.status(500).json({ error: 'Erro no servidor. Tente de novo.' });
});

async function requireUser(req, res) {
  const user = await db.getSessionUser(bearer(req));
  if (!user) { res.status(401).json({ error: 'Faça login de novo.' }); return null; }
  return user;
}

app.post('/api/register', asyncRoute(async (req, res) => {
  if (tooManyAttempts(req.ip)) return res.status(429).json({ error: 'Muitas tentativas. Espere alguns minutos.' });
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  if (!USERNAME_RE.test(username)) return res.status(400).json({ error: 'Usuário: 3 a 20 caracteres (letras, números, _ ou .).' });
  if (password.length < 6 || password.length > 100) return res.status(400).json({ error: 'A senha precisa ter pelo menos 6 caracteres.' });
  const avatar = AVATARS[crypto.randomInt(AVATARS.length)];
  const user = await db.createUser(username, hashPassword(password), avatar);
  if (!user) return res.status(409).json({ error: 'Esse nome de usuário já existe.' });
  res.json({ token: await newSession(user), user });
}));

app.post('/api/login', asyncRoute(async (req, res) => {
  if (tooManyAttempts(req.ip)) return res.status(429).json({ error: 'Muitas tentativas. Espere alguns minutos.' });
  const found = await db.findUserWithPass(String(req.body?.username || '').trim());
  if (!found || !checkPassword(String(req.body?.password || ''), found.pass)) {
    return res.status(401).json({ error: 'Usuário ou senha incorretos.' });
  }
  const user = { id: found.id, username: found.username, avatar: found.avatar };
  res.json({ token: await newSession(user), user });
}));

app.post('/api/logout', asyncRoute(async (req, res) => {
  const t = bearer(req);
  if (t) await db.deleteSession(t);
  res.json({ ok: true });
}));

app.get('/api/me', asyncRoute(async (req, res) => {
  const user = await requireUser(req, res); if (!user) return;
  res.json({ user, avatars: AVATARS });
}));

app.patch('/api/me', asyncRoute(async (req, res) => {
  const user = await requireUser(req, res); if (!user) return;
  const avatar = String(req.body?.avatar || '');
  if (!AVATARS.includes(avatar)) return res.status(400).json({ error: 'Avatar inválido.' });
  const updated = await db.setAvatar(user.id, avatar);
  // Update everyone currently seeing this person.
  for (const [code, r] of rooms) {
    for (const [id, p] of r.peers) {
      if (p.userId === user.id) { p.avatar = avatar; broadcast(code, null, { type: 'peer-update', id, avatar }); }
    }
  }
  social.notifyFriends(user.id, { type: 'friends-changed' }).catch(() => {});
  res.json({ user: updated });
}));

function randomRoomCode() {
  const words = ['AERO', 'SKY', 'BOLHA', 'ONDA', 'NUVEM', 'AQUA', 'BRISA', 'LAGO', 'VIDRO', 'SOL', 'ORBE', 'GOTA'];
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let tail = '';
  for (let i = 0; i < 4; i++) tail += chars[crypto.randomInt(chars.length)];
  return words[crypto.randomInt(words.length)] + '-' + tail;
}

app.post('/api/rooms', asyncRoute(async (req, res) => {
  const user = await requireUser(req, res); if (!user) return;
  const mine = await db.listRooms(user.id);
  if (mine.length >= MAX_ROOMS_PER_USER) return res.status(400).json({ error: `Você já tem ${MAX_ROOMS_PER_USER} salas. Apague alguma para criar outra.` });
  const wanted = String(req.body?.code || '').trim();
  if (wanted) {
    // Custom name: "Games do Nick" -> "GAMES-DO-NICK"
    const code = wanted.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase()
      .replace(/[\s_]+/g, '-').replace(/[^A-Z0-9-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 32);
    if (code.length < 3) return res.status(400).json({ error: 'O nome da sala precisa ter pelo menos 3 letras ou números.' });
    if (/^CALL-/.test(code)) return res.status(400).json({ error: 'Esse nome é reservado. Escolha outro.' });
    const room = await db.createRoom(code, user.id);
    if (!room) return res.status(409).json({ error: `Já existe uma sala chamada ${code}. Escolha outro nome.` });
    return res.json({ room: { code, online: 0 } });
  }
  for (let i = 0; i < 8; i++) {
    const room = await db.createRoom(randomRoomCode(), user.id);
    if (room) return res.json({ room: { code: room.code, online: 0 } });
  }
  res.status(500).json({ error: 'Não foi possível gerar um código. Tente de novo.' });
}));

app.get('/api/rooms/mine', asyncRoute(async (req, res) => {
  const user = await requireUser(req, res); if (!user) return;
  const list = await db.listRooms(user.id);
  res.json({ rooms: list.map((r) => ({ ...r, online: liveCount(r.code) })) });
}));

app.get('/api/rooms/:code', asyncRoute(async (req, res) => {
  const user = await requireUser(req, res); if (!user) return;
  const code = normalizeRoom(req.params.code);
  const room = code && await db.getRoom(code);
  if (!room) return res.status(404).json({ error: 'Essa sala não existe. Confira o código.' });
  res.json({ room: { code, online: liveCount(code), mine: room.ownerId === user.id } });
}));

app.delete('/api/rooms/:code', asyncRoute(async (req, res) => {
  const user = await requireUser(req, res); if (!user) return;
  const code = normalizeRoom(req.params.code);
  const ok = await db.deleteRoom(code, user.id);
  if (!ok) return res.status(404).json({ error: 'Sala não encontrada (ou não é sua).' });
  closeLiveRoom(code);
  res.json({ ok: true });
}));

const social = require('./social')({ app, db, requireUser, asyncRoute, liveRooms: rooms });
liveWss.on('connection', (ws) => social.handleLive(ws));

function liveCount(code) {
  const r = rooms.get(code);
  return r ? [...r.peers.values()].filter((p) => !p.companion).length : 0;
}

function closeLiveRoom(code) {
  const r = rooms.get(code);
  if (!r) return;
  for (const [, p] of r.peers) {
    if (p.removeTimer) clearTimeout(p.removeTimer);
    send(p.ws, { type: 'room-closed', message: 'O dono apagou esta sala.' });
    if (p.ws) { p.ws._room = null; try { p.ws.close(1000, 'room closed'); } catch {} }
  }
  rooms.delete(code);
}

app.get('/health', (_req, res) => {
  res.json({ ok: true, rooms: rooms.size, time: new Date().toISOString() });
});

// ICE servers for WebRTC. Add a TURN server through environment variables on Render
// (TURN_URLS, TURN_USERNAME, TURN_CREDENTIAL) to make connections work on hard networks (4G/CGNAT).
app.get('/config', (_req, res) => {
  const iceServers = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    { urls: 'stun:stun.cloudflare.com:3478' }
  ];
  if (process.env.TURN_URLS) {
    iceServers.push({
      urls: process.env.TURN_URLS.split(',').map((s) => s.trim()).filter(Boolean),
      username: process.env.TURN_USERNAME || undefined,
      credential: process.env.TURN_CREDENTIAL || undefined
    });
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json({ iceServers, maxPeers: MAX_PEERS_PER_ROOM });
});

// Digital Asset Links, needed only if you package the app as an Android APK (TWA) with PWABuilder.
app.get('/.well-known/assetlinks.json', (_req, res) => {
  if (process.env.ASSETLINKS_JSON) {
    res.type('application/json').send(process.env.ASSETLINKS_JSON);
    return;
  }
  const file = path.join(__dirname, 'assetlinks.json');
  if (fs.existsSync(file)) return res.sendFile(file);
  res.json([]);
});

// Android app download: build the APK in Android Studio and put it in public/screen-room.apk.
app.get(['/android', '/app.apk'], (_req, res) => {
  const apk = [STATIC_DIR, path.join(__dirname, 'public'), __dirname].filter(Boolean)
    .map((d) => path.join(d, 'screen-room.apk')).find((f) => fs.existsSync(f));
  if (apk) {
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    return res.download(apk, 'screen-room.apk');
  }
  res.status(404).type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Screen Room</title>
  <body style="font-family:system-ui;max-width:640px;margin:40px auto;padding:0 16px;line-height:1.5">
  <h2>O app Android ainda não foi publicado</h2>
  <p>Gere o APK no Android Studio (pasta <b>android-app</b>), renomeie para <b>screen-room.apk</b>
  e coloque dentro da pasta <b>public</b> do repositório.</p><p><a href="/">Voltar</a></p></body>`);
});

// Clear message instead of "Cannot GET /" when the site files are missing from the deploy.
app.get('/', (_req, res) => {
  const listing = fs.readdirSync(__dirname).filter((f) => !f.startsWith('.') && f !== 'node_modules').join(', ');
  res.status(500).type('html').send(`<!doctype html><meta charset="utf-8"><title>Screen Room</title>
  <body style="font-family:system-ui;max-width:640px;margin:40px auto;padding:0 16px;line-height:1.5">
  <h2>O servidor está no ar, mas os arquivos do site não foram enviados</h2>
  <p>Não encontrei o <code>index.html</code>. No repositório do GitHub tem que existir a pasta
  <b>public</b> com <code>index.html</code>, <code>style.css</code>, <code>app.js</code>, <code>sw.js</code>,
  <code>manifest.webmanifest</code> e a pasta <code>icons</code>.</p>
  <p>Arquivos que o servidor encontrou: <code>${listing}</code></p></body>`);
});

function normalizeRoom(value) {
  return String(value || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 32);
}

function sanitizeName(value) {
  return String(value || 'Convidado').trim().replace(/\s+/g, ' ').slice(0, 24) || 'Convidado';
}

function send(ws, msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

// Send to a room member; if they are momentarily disconnected, queue it until they resume.
function sendPeer(peer, msg) {
  if (peer.ws && peer.ws.readyState === 1) { peer.ws.send(JSON.stringify(msg)); return; }
  if (peer.removeTimer) {
    peer.queue.push(msg);
    if (peer.queue.length > QUEUE_LIMIT) peer.queue.shift();
  }
}

function getRoom(room) {
  return rooms.get(room);
}

function roomUsers(room) {
  const r = getRoom(room);
  return r ? [...r.peers.entries()].map(([id, p]) => ({ id, name: p.name, avatar: p.avatar, mic: !!p.mic, sharing: p.sharing, media: p.media, companion: p.companion || null, instance: p.instance || null })) : [];
}

function broadcast(room, exceptId, msg) {
  const r = getRoom(room);
  if (!r) return;
  for (const [id, p] of r.peers) {
    if (id !== exceptId) sendPeer(p, msg);
  }
}

function touchRoom(room) {
  const r = getRoom(room);
  if (r) r.lastActivity = Date.now();
}

function removePeer(ws) {
  const room = ws._room;
  const id = ws._id;
  if (!room || !id) return;
  ws._room = null;
  const r = getRoom(room);
  if (!r || !r.peers.has(id)) return;
  const peer = r.peers.get(id);
  if (peer.ws && peer.ws !== ws) return; // this id was already resumed on a newer socket
  if (peer.removeTimer) clearTimeout(peer.removeTimer);
  r.peers.delete(id);
  touchRoom(room);
  broadcast(room, id, { type: 'peer-left', id });
  if (r.peers.size === 0) rooms.delete(room);
  if (social.isCallRoom(room)) social.onCallLeave(room);
}

function evictPeer(room, pid, message) {
  const r = getRoom(room);
  const p = r?.peers.get(pid);
  if (!p) return;
  if (p.removeTimer) { clearTimeout(p.removeTimer); p.removeTimer = null; }
  if (p.ws) {
    send(p.ws, { type: 'session-replaced', message });
    p.ws._room = null;
    try { p.ws.close(4000, 'replaced'); } catch {}
  }
  r.peers.delete(pid);
  broadcast(room, pid, { type: 'peer-left', id: pid });
}

// Socket closed without "leave": hold the seat for RESUME_GRACE_MS.
function socketLost(ws) {
  const room = ws._room, id = ws._id;
  if (!room || !id) return;
  const r = getRoom(room);
  const peer = r?.peers.get(id);
  if (!peer || peer.ws !== ws) { ws._room = null; return; }
  if (peer.removeTimer) return;
  peer.removeTimer = setTimeout(() => { peer.removeTimer = null; peer.ws = ws; removePeer(ws); }, RESUME_GRACE_MS);
}

// Fresh join: needs a logged-in account and a room code that exists.
async function joinRoom(ws, msg, room) {
  if (ws._joining) return;
  ws._joining = true;
  try {
    const user = await db.getSessionUser(String(msg.auth || ''));
    if (!user) return send(ws, { type: 'error', code: 'AUTH_REQUIRED', message: 'Faça login para entrar nas salas.' });
    if (!room) return send(ws, { type: 'error', code: 'ROOM_NOT_FOUND', message: 'Código de sala inválido.' });
    const isCall = social.isCallRoom(room);
    if (isCall) {
      if (!(await social.canJoinCall(room, user))) return send(ws, { type: 'error', code: 'ROOM_NOT_FOUND', message: 'Você não pode entrar nesta chamada.' });
    } else if (!(await db.getRoom(room))) {
      return send(ws, { type: 'error', code: 'ROOM_NOT_FOUND', message: 'Essa sala não existe. Confira o código.' });
    }
    const callInfo = isCall ? await social.callTitle(room, user) : null;
    if (ws.readyState !== 1) return;

    if (!rooms.has(room)) rooms.set(room, { peers: new Map(), chat: [], lastActivity: Date.now() });
    const r = getRoom(room);
    // One account = one person in the room. A new session of the same account (another device,
    // or the app reopened before the old connection timed out) replaces the old one right away.
    if (!msg.companion) {
      for (const [pid, p] of [...r.peers]) {
        if (p.userId === user.id && !p.companion) evictPeer(room, pid, 'Você entrou nesta sala em outro aparelho.');
      }
    }
    if (r.peers.size >= MAX_PEERS_PER_ROOM) {
      return send(ws, { type: 'error', code: 'ROOM_FULL', message: 'Essa sala atingiu o limite de participantes.' });
    }

    const name = sanitizeName(user.username);
    ws._room = room;
    ws._name = name;
    ws._avatar = user.avatar;
    // `companion` = the Android app's native screen sender, linked to the user's own WebView session.
    const companion = msg.companion ? String(msg.companion).slice(0, 64) : null;
    // `instance` = install id of the Android app whose WebView this is (links it to its companion).
    const instance = msg.instance ? String(msg.instance).slice(0, 64) : null;
    const token = crypto.randomBytes(16).toString('hex');
    r.peers.set(ws._id, { ws, name, avatar: user.avatar, userId: user.id, sharing: false, media: null, companion, instance, token, queue: [], removeTimer: null });
    touchRoom(room);
    if (!isCall) db.touchRoom(room).catch(() => {});

    send(ws, { type: 'joined', id: ws._id, token, room, call: callInfo, maxPeers: MAX_PEERS_PER_ROOM, me: { name, avatar: user.avatar }, peers: roomUsers(room), chat: r.chat });
    broadcast(room, ws._id, { type: 'peer-joined', peer: { id: ws._id, name, avatar: user.avatar, sharing: false, mic: false, media: null, companion, instance } });
    if (isCall && !companion) social.onCallJoin(room, user.id);
  } finally {
    ws._joining = false;
  }
}

wss.on('connection', (ws) => {
  ws._id = crypto.randomUUID();
  ws._alive = true;
  ws._chatTimes = [];
  ws.on('pong', () => { ws._alive = true; });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'ping') return send(ws, { type: 'pong' });

    if (msg.type === 'join') {
      if (ws._room) removePeer(ws);
      const room = normalizeRoom(msg.room);

      // Resume a seat held after a dropped connection (same id, same token).
      const resume = msg.resume && typeof msg.resume === 'object' ? msg.resume : null;
      const held = resume && rooms.get(room)?.peers.get(String(resume.id || ''));
      if (held && held.token && held.token === String(resume.token || '')) {
        const r = getRoom(room);
        if (held.removeTimer) { clearTimeout(held.removeTimer); held.removeTimer = null; }
        const old = held.ws;
        ws._id = String(resume.id);
        ws._room = room;
        ws._name = held.name;
        held.ws = ws;
        if (old && old !== ws) { old._room = null; try { old.terminate(); } catch {} }
        touchRoom(room);
        send(ws, { type: 'joined', resumed: true, id: ws._id, token: held.token, room, maxPeers: MAX_PEERS_PER_ROOM, peers: roomUsers(room), chat: r.chat });
        for (const m of held.queue.splice(0)) send(ws, m);
        return;
      }

      joinRoom(ws, msg, room).catch((e) => {
        console.error('[join]', e);
        send(ws, { type: 'error', code: 'SERVER', message: 'Erro no servidor. Tente de novo.' });
      });
      return;
    }

    if (!ws._room) return;
    const r = getRoom(ws._room);
    if (!r) return;
    touchRoom(ws._room);

    if (msg.type === 'leave') {
      removePeer(ws);
      return;
    }

    if (msg.type === 'mic-state') {
      const peer = r.peers.get(ws._id);
      if (!peer) return;
      peer.mic = !!msg.on;
      broadcast(ws._room, ws._id, { type: 'mic-state', id: ws._id, on: peer.mic });
      return;
    }

    if (msg.type === 'share-state') {
      const peer = r.peers.get(ws._id);
      if (!peer) return;
      peer.sharing = !!msg.sharing;
      peer.media = peer.sharing ? 'screen' : null;
      broadcast(ws._room, ws._id, { type: 'share-state', id: ws._id, sharing: peer.sharing, media: peer.media });
      return;
    }

    if (msg.type === 'chat') {
      const text = String(msg.text || '').replace(/\s+$/g, '').slice(0, CHAT_MAX_LEN);
      if (!text.trim()) return;
      // Simple flood protection: max 8 messages every 10 seconds per connection.
      const now = Date.now();
      ws._chatTimes = ws._chatTimes.filter((t) => now - t < 10_000);
      if (ws._chatTimes.length >= 8) return send(ws, { type: 'error', code: 'SLOW_DOWN', message: 'Calma! Muitas mensagens seguidas.' });
      ws._chatTimes.push(now);
      const entry = { id: crypto.randomUUID(), from: ws._id, name: ws._name, avatar: r.peers.get(ws._id)?.avatar, text, time: now };
      r.chat.push(entry);
      if (r.chat.length > CHAT_HISTORY) r.chat.shift();
      broadcast(ws._room, null, { type: 'chat', message: entry });
      return;
    }

    if (msg.type === 'reaction') {
      const emoji = String(msg.emoji || '').slice(0, 8);
      if (!emoji) return;
      broadcast(ws._room, null, { type: 'reaction', from: ws._id, emoji });
      return;
    }

    // WebRTC signalling. `pc` says which side of the pair the message is for:
    // 'send' = the transmitter's connection, 'recv' = the viewer's connection.
    if (['offer', 'answer', 'ice'].includes(msg.type) && msg.to) {
      const target = r.peers.get(String(msg.to));
      if (!target) return;
      const out = { type: msg.type, from: ws._id, pc: msg.pc === 'recv' ? 'recv' : 'send' };
      if (msg.offer) out.offer = msg.offer;
      if (msg.answer) out.answer = msg.answer;
      if (msg.candidate) out.candidate = msg.candidate;
      sendPeer(target, out);
    }
  });

  ws.on('close', () => socketLost(ws));
  ws.on('error', () => socketLost(ws));
});

// Heartbeat: drops dead sockets and keeps connections alive behind proxies such as Render's.
setInterval(() => {
  for (const ws of liveWss.clients) {
    if (!ws._alive) { try { ws.terminate(); } catch {} continue; }
    ws._alive = false;
    try { ws.ping(); } catch {}
  }
  for (const ws of wss.clients) {
    if (!ws._alive) { try { ws.terminate(); } catch {} socketLost(ws); continue; }
    ws._alive = false;
    try { ws.ping(); } catch {}
  }
}, HEARTBEAT_MS).unref();

setInterval(() => {
  const now = Date.now();
  for (const [room, r] of rooms) {
    if (r.peers.size === 0 || now - (r.lastActivity || now) > ROOM_TTL_MS) {
      for (const [, peer] of r.peers) {
        if (peer.removeTimer) clearTimeout(peer.removeTimer);
        try { peer.ws?.close(1000, 'Room expired'); } catch {}
      }
      rooms.delete(room);
    }
  }
}, 60_000).unref();

db.init().then((kind) => {
  if (kind === 'file' && process.env.RENDER) {
    console.warn('[Screen Room] ATENÇÃO: sem DATABASE_URL, as contas e salas são apagadas quando o Render reinicia. Veja o README (Neon).');
  }
  console.log(`[Screen Room] Banco de dados: ${kind === 'postgres' ? 'PostgreSQL' : 'arquivo local (data/db.json)'}`);
  const cleanup = () => db.cleanup(ROOM_MAX_IDLE_DAYS * 86400_000).catch((e) => console.warn('[db] cleanup', e.message));
  cleanup();
  setInterval(cleanup, 6 * 60 * 60_000).unref();
  server.listen(PORT, HOST, () => {
    console.log(`Screen Room listening on ${HOST}:${PORT}`);
  });
}).catch((e) => {
  console.error('[Screen Room] Não foi possível conectar ao banco de dados (DATABASE_URL):', e.message);
  process.exit(1);
});
