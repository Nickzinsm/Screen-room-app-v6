// Storage for accounts, sessions, rooms, friends, conversations (DMs/groups) and messages.
// - With DATABASE_URL (PostgreSQL, e.g. Neon free tier) data survives restarts/deploys on Render.
// - Without it, data goes to data/db.json (fine on your PC; on Render free it is wiped on restart).
const fs = require('fs');
const path = require('path');

const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'db.json');
let pool = null;
let mem = null;
let saveTimer = null;

function emptyMem() {
  return { nextId: 1, nextConv: 1, nextMsg: 1, users: {}, sessions: {}, rooms: {}, friends: {}, convs: {}, members: {}, messages: {} };
}

function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
      const tmp = DATA_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(mem));
      fs.renameSync(tmp, DATA_FILE);
    } catch (e) { console.error('[db] save failed', e.message); }
  }, 300);
}

const q = (sql, params) => pool.query(sql, params);
const num = (v) => (v == null ? v : Number(v));
// 23505 = unique_violation (name or room code already taken)
const isDuplicate = (e) => e && (e.code === '23505' || /duplicate|unique/i.test(e.message || ''));
const userOut = (u) => u && ({ id: Number(u.id), username: u.username, avatar: u.avatar });
const pair = (a, b) => (a < b ? [a, b] : [b, a]);

async function init() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    const local = /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL);
    pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: local ? false : { rejectUnauthorized: false }, max: 5 });
    await q(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY, username TEXT NOT NULL, uname TEXT UNIQUE NOT NULL,
        pass TEXT NOT NULL, avatar TEXT NOT NULL, created BIGINT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires BIGINT NOT NULL);
      CREATE TABLE IF NOT EXISTS rooms (
        code TEXT PRIMARY KEY, owner_id INT REFERENCES users(id) ON DELETE CASCADE,
        created BIGINT NOT NULL, last_used BIGINT NOT NULL);
      CREATE TABLE IF NOT EXISTS friends (
        a INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        b INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        status TEXT NOT NULL, requester INT NOT NULL, created BIGINT NOT NULL,
        PRIMARY KEY (a, b));
      CREATE TABLE IF NOT EXISTS convs (
        id SERIAL PRIMARY KEY, kind TEXT NOT NULL, name TEXT, owner_id INT,
        dm_key TEXT UNIQUE, created BIGINT NOT NULL, last_at BIGINT NOT NULL);
      CREATE TABLE IF NOT EXISTS conv_members (
        conv_id INT NOT NULL REFERENCES convs(id) ON DELETE CASCADE,
        user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        joined BIGINT NOT NULL, last_read BIGINT NOT NULL,
        PRIMARY KEY (conv_id, user_id));
      CREATE TABLE IF NOT EXISTS messages (
        id SERIAL PRIMARY KEY, conv_id INT NOT NULL REFERENCES convs(id) ON DELETE CASCADE,
        user_id INT, text TEXT NOT NULL, created BIGINT NOT NULL);
      CREATE INDEX IF NOT EXISTS messages_conv_idx ON messages (conv_id, id);
      CREATE INDEX IF NOT EXISTS members_user_idx ON conv_members (user_id);`);
    return 'postgres';
  }
  mem = emptyMem();
  try { Object.assign(mem, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))); } catch { /* first run */ }
  return 'file';
}

// ======================= users =======================
async function createUser(username, passHash, avatar) {
  const uname = username.toLowerCase();
  const now = Date.now();
  if (pool) {
    try {
      const r = await q('INSERT INTO users (username, uname, pass, avatar, created) VALUES ($1,$2,$3,$4,$5) RETURNING *',
        [username, uname, passHash, avatar, now]);
      return userOut(r.rows[0]);
    } catch (e) { if (isDuplicate(e)) return null; throw e; }
  }
  if (Object.values(mem.users).some((u) => u.uname === uname)) return null;
  const u = { id: mem.nextId++, username, uname, pass: passHash, avatar, created: now };
  mem.users[u.id] = u; saveSoon();
  return userOut(u);
}

async function findUserWithPass(username) {
  const uname = String(username).toLowerCase();
  if (pool) {
    const r = await q('SELECT * FROM users WHERE uname=$1', [uname]);
    return r.rows[0] ? { ...userOut(r.rows[0]), pass: r.rows[0].pass } : null;
  }
  const u = Object.values(mem.users).find((x) => x.uname === uname);
  return u ? { ...userOut(u), pass: u.pass } : null;
}

async function findUserByName(username) {
  const u = await findUserWithPass(username);
  return u ? userOut(u) : null;
}

async function getUsers(ids) {
  const list = [...new Set(ids.map(Number))];
  if (!list.length) return [];
  if (pool) {
    const r = await q(`SELECT id, username, avatar FROM users WHERE id IN (${list.map((_, i) => '$' + (i + 1)).join(',')})`, list);
    return r.rows.map(userOut);
  }
  return list.map((id) => userOut(mem.users[id])).filter(Boolean);
}

async function setAvatar(userId, avatar) {
  if (pool) {
    const r = await q('UPDATE users SET avatar=$2 WHERE id=$1 RETURNING *', [userId, avatar]);
    return userOut(r.rows[0]);
  }
  const u = mem.users[userId]; if (!u) return null;
  u.avatar = avatar; saveSoon();
  return userOut(u);
}

// ======================= sessions =======================
async function createSession(token, userId, expires) {
  if (pool) { await q('INSERT INTO sessions (token, user_id, expires) VALUES ($1,$2,$3)', [token, userId, expires]); return; }
  mem.sessions[token] = { userId, expires }; saveSoon();
}

async function getSessionUser(token) {
  if (!token) return null;
  const now = Date.now();
  if (pool) {
    const r = await q('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=$1 AND s.expires>$2', [token, now]);
    return userOut(r.rows[0]) || null;
  }
  const s = mem.sessions[token];
  if (!s || s.expires <= now) return null;
  return userOut(mem.users[s.userId]) || null;
}

async function deleteSession(token) {
  if (pool) { await q('DELETE FROM sessions WHERE token=$1', [token]); return; }
  delete mem.sessions[token]; saveSoon();
}

// ======================= rooms =======================
async function createRoom(code, ownerId) {
  const now = Date.now();
  if (pool) {
    try {
      await q('INSERT INTO rooms (code, owner_id, created, last_used) VALUES ($1,$2,$3,$3)', [code, ownerId, now]);
      return { code, ownerId, created: now };
    } catch (e) { if (isDuplicate(e)) return null; throw e; }
  }
  if (mem.rooms[code]) return null;
  mem.rooms[code] = { code, ownerId, created: now, lastUsed: now }; saveSoon();
  return { code, ownerId, created: now };
}

async function getRoom(code) {
  if (pool) {
    const r = await q('SELECT * FROM rooms WHERE code=$1', [code]);
    const x = r.rows[0];
    return x ? { code: x.code, ownerId: num(x.owner_id), created: num(x.created) } : null;
  }
  const x = mem.rooms[code];
  return x ? { code: x.code, ownerId: x.ownerId, created: x.created } : null;
}

async function listRooms(ownerId) {
  if (pool) {
    const r = await q('SELECT code, created FROM rooms WHERE owner_id=$1 ORDER BY last_used DESC', [ownerId]);
    return r.rows.map((x) => ({ code: x.code, created: num(x.created) }));
  }
  return Object.values(mem.rooms).filter((x) => x.ownerId === ownerId)
    .sort((a, b) => b.lastUsed - a.lastUsed).map((x) => ({ code: x.code, created: x.created }));
}

async function deleteRoom(code, ownerId) {
  if (pool) {
    const r = await q('DELETE FROM rooms WHERE code=$1 AND owner_id=$2', [code, ownerId]);
    return r.rowCount > 0;
  }
  const x = mem.rooms[code];
  if (!x || x.ownerId !== ownerId) return false;
  delete mem.rooms[code]; saveSoon();
  return true;
}

async function touchRoom(code) {
  const now = Date.now();
  if (pool) { await q('UPDATE rooms SET last_used=$2 WHERE code=$1', [code, now]); return; }
  if (mem.rooms[code]) { mem.rooms[code].lastUsed = now; saveSoon(); }
}

// ======================= friends =======================
// One row per pair (a < b): status 'pending' (requester asked) or 'accepted'.
async function getFriendship(u1, u2) {
  const [a, b] = pair(u1, u2);
  if (pool) {
    const r = await q('SELECT * FROM friends WHERE a=$1 AND b=$2', [a, b]);
    const x = r.rows[0];
    return x ? { status: x.status, requester: num(x.requester) } : null;
  }
  const x = mem.friends[a + ':' + b];
  return x ? { status: x.status, requester: x.requester } : null;
}

async function setFriendship(u1, u2, status, requester) {
  const [a, b] = pair(u1, u2);
  const now = Date.now();
  if (pool) {
    await q(`INSERT INTO friends (a, b, status, requester, created) VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT (a, b) DO UPDATE SET status=EXCLUDED.status, requester=EXCLUDED.requester`, [a, b, status, requester, now]);
    return;
  }
  mem.friends[a + ':' + b] = { a, b, status, requester, created: now }; saveSoon();
}

async function deleteFriendship(u1, u2) {
  const [a, b] = pair(u1, u2);
  if (pool) { await q('DELETE FROM friends WHERE a=$1 AND b=$2', [a, b]); return; }
  delete mem.friends[a + ':' + b]; saveSoon();
}

/** [{ otherId, status, requester }] for everything involving userId */
async function listFriendships(userId) {
  if (pool) {
    const r = await q('SELECT * FROM friends WHERE a=$1 OR b=$1', [userId]);
    return r.rows.map((x) => ({ otherId: num(x.a) === userId ? num(x.b) : num(x.a), status: x.status, requester: num(x.requester) }));
  }
  return Object.values(mem.friends).filter((x) => x.a === userId || x.b === userId)
    .map((x) => ({ otherId: x.a === userId ? x.b : x.a, status: x.status, requester: x.requester }));
}

// ======================= conversations =======================
const convOut = (c) => c && ({ id: num(c.id), kind: c.kind, name: c.name || null, ownerId: num(c.owner_id ?? c.ownerId), created: num(c.created), lastAt: num(c.last_at ?? c.lastAt) });

async function createConv({ kind, name, ownerId, dmKey, memberIds }) {
  const now = Date.now();
  const members = [...new Set(memberIds.map(Number))];
  if (pool) {
    let c;
    try {
      const r = await q('INSERT INTO convs (kind, name, owner_id, dm_key, created, last_at) VALUES ($1,$2,$3,$4,$5,$5) RETURNING *',
        [kind, name || null, ownerId || null, dmKey || null, now]);
      c = r.rows[0];
    } catch (e) { if (isDuplicate(e)) return null; throw e; }
    for (const uid of members) await q('INSERT INTO conv_members (conv_id, user_id, joined, last_read) VALUES ($1,$2,$3,$3)', [c.id, uid, now]);
    return convOut(c);
  }
  if (dmKey && Object.values(mem.convs).some((c) => c.dmKey === dmKey)) return null;
  const c = { id: mem.nextConv++, kind, name: name || null, ownerId: ownerId || null, dmKey: dmKey || null, created: now, lastAt: now };
  mem.convs[c.id] = c;
  for (const uid of members) mem.members[c.id + ':' + uid] = { convId: c.id, userId: uid, joined: now, lastRead: now };
  saveSoon();
  return convOut(c);
}

async function getConv(id) {
  if (pool) { const r = await q('SELECT * FROM convs WHERE id=$1', [id]); return convOut(r.rows[0]) || null; }
  return convOut(mem.convs[id]) || null;
}

async function getDmByKey(dmKey) {
  if (pool) { const r = await q('SELECT * FROM convs WHERE dm_key=$1', [dmKey]); return convOut(r.rows[0]) || null; }
  return convOut(Object.values(mem.convs).find((c) => c.dmKey === dmKey)) || null;
}

async function convMemberIds(convId) {
  if (pool) { const r = await q('SELECT user_id FROM conv_members WHERE conv_id=$1 ORDER BY joined', [convId]); return r.rows.map((x) => num(x.user_id)); }
  return Object.values(mem.members).filter((m) => m.convId === Number(convId)).sort((a, b) => a.joined - b.joined).map((m) => m.userId);
}

async function isMember(convId, userId) {
  if (pool) { const r = await q('SELECT 1 FROM conv_members WHERE conv_id=$1 AND user_id=$2', [convId, userId]); return r.rows.length > 0; }
  return !!mem.members[convId + ':' + userId];
}

async function addMember(convId, userId) {
  const now = Date.now();
  if (pool) {
    try { await q('INSERT INTO conv_members (conv_id, user_id, joined, last_read) VALUES ($1,$2,$3,$3)', [convId, userId, now]); }
    catch (e) { if (!isDuplicate(e)) throw e; }
    return;
  }
  if (!mem.members[convId + ':' + userId]) { mem.members[convId + ':' + userId] = { convId: Number(convId), userId, joined: now, lastRead: now }; saveSoon(); }
}

async function removeMember(convId, userId) {
  if (pool) { await q('DELETE FROM conv_members WHERE conv_id=$1 AND user_id=$2', [convId, userId]); return; }
  delete mem.members[convId + ':' + userId]; saveSoon();
}

async function updateConv(convId, { name, ownerId }) {
  if (pool) {
    if (name !== undefined) await q('UPDATE convs SET name=$2 WHERE id=$1', [convId, name]);
    if (ownerId !== undefined) await q('UPDATE convs SET owner_id=$2 WHERE id=$1', [convId, ownerId]);
    return getConv(convId);
  }
  const c = mem.convs[convId]; if (!c) return null;
  if (name !== undefined) c.name = name;
  if (ownerId !== undefined) c.ownerId = ownerId;
  saveSoon();
  return convOut(c);
}

async function deleteConv(convId) {
  if (pool) { await q('DELETE FROM convs WHERE id=$1', [convId]); return; }
  const id = Number(convId);
  delete mem.convs[id];
  for (const k of Object.keys(mem.members)) if (mem.members[k].convId === id) delete mem.members[k];
  for (const k of Object.keys(mem.messages)) if (mem.messages[k].convId === id) delete mem.messages[k];
  saveSoon();
}

/** Conversations of a user, newest first, with member ids, last message and unread count. */
async function listUserConvs(userId) {
  if (pool) {
    const r = await q(`SELECT c.*, m.last_read FROM convs c JOIN conv_members m ON m.conv_id=c.id
                       WHERE m.user_id=$1 ORDER BY c.last_at DESC`, [userId]);
    const out = [];
    for (const row of r.rows) {
      const id = num(row.id);
      const members = await convMemberIds(id);
      const last = (await q('SELECT * FROM messages WHERE conv_id=$1 ORDER BY id DESC LIMIT 1', [id])).rows[0];
      const unread = (await q('SELECT COUNT(*) AS n FROM messages WHERE conv_id=$1 AND created>$2 AND (user_id IS NULL OR user_id<>$3)',
        [id, row.last_read, userId])).rows[0];
      out.push({ ...convOut(row), memberIds: members, unread: Number(unread?.n || 0), last: last ? msgOut(last) : null });
    }
    return out;
  }
  const mine = Object.values(mem.members).filter((m) => m.userId === userId);
  return mine.map((m) => {
    const c = mem.convs[m.convId]; if (!c) return null;
    const msgs = Object.values(mem.messages).filter((x) => x.convId === c.id);
    const last = msgs.reduce((acc, x) => (!acc || x.id > acc.id ? x : acc), null);
    const unread = msgs.filter((x) => x.created > m.lastRead && x.userId !== userId).length;
    return { ...convOut(c), memberIds: Object.values(mem.members).filter((x) => x.convId === c.id).sort((a, b) => a.joined - b.joined).map((x) => x.userId), unread, last: last ? msgOut(last) : null };
  }).filter(Boolean).sort((a, b) => b.lastAt - a.lastAt);
}

// ======================= messages =======================
const msgOut = (m) => ({ id: num(m.id), convId: num(m.conv_id ?? m.convId), userId: num(m.user_id ?? m.userId), text: m.text, created: num(m.created) });

async function addMessage(convId, userId, text) {
  const now = Date.now();
  if (pool) {
    const r = await q('INSERT INTO messages (conv_id, user_id, text, created) VALUES ($1,$2,$3,$4) RETURNING *', [convId, userId, text, now]);
    await q('UPDATE convs SET last_at=$2 WHERE id=$1', [convId, now]);
    await q('UPDATE conv_members SET last_read=$3 WHERE conv_id=$1 AND user_id=$2', [convId, userId, now]);
    return msgOut(r.rows[0]);
  }
  const m = { id: mem.nextMsg++, convId: Number(convId), userId, text, created: now };
  mem.messages[m.id] = m;
  if (mem.convs[convId]) mem.convs[convId].lastAt = now;
  const me = mem.members[convId + ':' + userId]; if (me) me.lastRead = now;
  saveSoon();
  return msgOut(m);
}

async function getMessages(convId, beforeId, limit = 60) {
  if (pool) {
    const r = beforeId
      ? await q('SELECT * FROM messages WHERE conv_id=$1 AND id<$2 ORDER BY id DESC LIMIT $3', [convId, beforeId, limit])
      : await q('SELECT * FROM messages WHERE conv_id=$1 ORDER BY id DESC LIMIT $2', [convId, limit]);
    return r.rows.map(msgOut).reverse();
  }
  return Object.values(mem.messages).filter((m) => m.convId === Number(convId) && (!beforeId || m.id < beforeId))
    .sort((a, b) => b.id - a.id).slice(0, limit).map(msgOut).reverse();
}

async function markRead(convId, userId) {
  const now = Date.now();
  if (pool) { await q('UPDATE conv_members SET last_read=$3 WHERE conv_id=$1 AND user_id=$2', [convId, userId, now]); return; }
  const m = mem.members[convId + ':' + userId]; if (m) { m.lastRead = now; saveSoon(); }
}

// Drop expired sessions and rooms nobody used for a long time.
async function cleanup(roomMaxIdleMs) {
  const now = Date.now();
  if (pool) {
    await q('DELETE FROM sessions WHERE expires<$1', [now]);
    await q('DELETE FROM rooms WHERE last_used<$1', [now - roomMaxIdleMs]);
    return;
  }
  for (const [t, s] of Object.entries(mem.sessions)) if (s.expires < now) delete mem.sessions[t];
  for (const [c, r] of Object.entries(mem.rooms)) if (r.lastUsed < now - roomMaxIdleMs) delete mem.rooms[c];
  saveSoon();
}

module.exports = {
  init, createUser, findUserWithPass, findUserByName, getUsers, setAvatar,
  createSession, getSessionUser, deleteSession,
  createRoom, getRoom, listRooms, deleteRoom, touchRoom,
  getFriendship, setFriendship, deleteFriendship, listFriendships,
  createConv, getConv, getDmByKey, convMemberIds, isMember, addMember, removeMember, updateConv, deleteConv, listUserConvs,
  addMessage, getMessages, markRead,
  cleanup
};
