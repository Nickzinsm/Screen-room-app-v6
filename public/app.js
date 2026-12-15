/* Screen Room — client
   WebRTC mesh: whoever transmits opens one "send" connection per viewer;
   each viewer has one "recv" connection per transmitter. The server only relays signalling. */
'use strict';

const $ = (id) => document.getElementById(id);
const store = {
  get(k, d) { try { const v = localStorage.getItem('sr:' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('sr:' + k, JSON.stringify(v)); } catch {} }
};

const state = {
  ws: null, myId: null, token: null, room: null, name: null, avatar: null, auth: null, intentionalClose: false, reconnectTimer: null, reconnectDelay: 1000,
  localStream: null, localMedia: null, nativeLive: false, micStream: null, micOn: false, call: null,
  peers: new Map(),          // id -> {id,name,sharing,media}
  sendPCs: new Map(),        // viewerId -> RTCPeerConnection (I transmit)
  recvPCs: new Map(),        // senderId -> RTCPeerConnection (I watch)
  pendingIce: new Map(),     // 'send:id' | 'recv:id' -> [candidates]
  retries: new Map(),
  rtcConfig: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }], bundlePolicy: 'max-bundle' },
  myIds: new Set(), unread: 0, wakeLock: null, installEvent: null, pinned: null, statsTimer: null
};

const isMobile = matchMedia('(max-width:860px)').matches || /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
// Inside the Screen Room Android app, the native side captures the phone screen (MediaProjection).
const native = window.AndroidScreen || null;
const isAndroidApp = !!native;
if (isAndroidApp) document.documentElement.classList.add('in-android-app');
const browserCanScreen = !!navigator.mediaDevices?.getDisplayMedia && !/Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
const canScreen = browserCanScreen || isAndroidApp;
const isLive = () => !!state.localStream || state.nativeLive;
const hasOutgoing = () => !!state.localStream || !!state.micStream;

/* ---------------- Utilities ---------------- */
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function linkify(s) { return escapeHtml(s).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>'); }
function normalizeRoom(v) { return String(v || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 32); }
function roomLink() { return `${location.origin}/?room=${encodeURIComponent(state.room)}`; }
const AVATARS = ['verde', 'ciano', 'azul', 'roxo', 'rosa', 'vermelho', 'laranja', 'amarelo'];
function avatarSrc(a) { return `/avatars/${AVATARS.includes(a) ? a : 'ciano'}.png`; }
function avatarHtml(name, avatar) {
  return `<img class="avatar-img" src="${avatarSrc(avatar)}" alt="" title="${escapeHtml(name || '')}" />`;
}
function timeStr(t) { return new Date(t).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }); }
function toast(text, ms = 2400) {
  const t = $('toast'); t.textContent = text; t.classList.remove('hide');
  t.style.animation = 'none'; void t.offsetWidth; t.style.animation = '';
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hide'), ms);
}
async function copyText(text, okMsg = 'Copiado!') {
  try { await navigator.clipboard.writeText(text); toast(okMsg); }
  catch { window.prompt('Copie o texto:', text); }
}
async function invite() {
  const url = roomLink();
  if (navigator.share && isMobile) {
    try { await navigator.share({ title: 'Screen Room', text: `Entra na minha sala ${state.room} no Screen Room:`, url }); return; } catch (e) { if (e?.name === 'AbortError') return; }
  }
  copyText(url, 'Link do convite copiado!');
}
function setStatus(text, kind = '') { $('status').textContent = text; $('statusDot').className = 'status-dot ' + kind; }

/* ---------------- Background bubbles ---------------- */
(function makeBubbles() {
  const wrap = document.querySelector('.bubbles');
  const n = isMobile ? 9 : 16;
  for (let i = 0; i < n; i++) {
    const b = document.createElement('span');
    const size = 16 + Math.random() * 70;
    b.className = 'bubble';
    b.style.width = b.style.height = size + 'px';
    b.style.left = Math.random() * 100 + '%';
    b.style.animationDuration = 14 + Math.random() * 18 + 's';
    b.style.animationDelay = -Math.random() * 30 + 's';
    if (matchMedia('(prefers-reduced-motion:reduce)').matches) b.style.top = Math.random() * 90 + '%';
    wrap.appendChild(b);
  }
})();

/* ---------------- Accounts ---------------- */
state.auth = store.get('auth', null); // { token, user }

async function api(path, { method = 'GET', body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (state.auth?.token) headers.Authorization = 'Bearer ' + state.auth.token;
  let res;
  try {
    res = await fetch('/api' + path, { method, headers, body: body ? JSON.stringify(body) : undefined, cache: 'no-store' });
  } catch {
    throw Object.assign(new Error('Sem conexão com o servidor. Se ele estava parado, pode levar até 1 minuto para acordar.'), { status: 0 });
  }
  let data = {};
  try { data = await res.json(); } catch {}
  if (!res.ok) {
    if (res.status === 401 && path !== '/login') { setAuth(null); showAuth(); }
    throw Object.assign(new Error(data.error || 'Erro inesperado.'), { status: res.status });
  }
  return data;
}

function setAuth(auth) {
  state.auth = auth;
  store.set('auth', auth);
  if (auth?.user) { state.name = auth.user.username; state.avatar = auth.user.avatar; }
  renderMe();
}

function renderMe() {
  const u = state.auth?.user;
  if (!u) return;
  $('meName').textContent = u.username;
  $('meAvatar').src = avatarSrc(u.avatar);
  $('topAvatarImg').src = avatarSrc(u.avatar);
}

let authMode = 'login';
function setAuthMode(mode) {
  authMode = mode;
  $('tabLogin').classList.toggle('on', mode === 'login');
  $('tabRegister').classList.toggle('on', mode === 'register');
  $('authSubmit').textContent = mode === 'login' ? 'Entrar' : 'Criar conta';
  $('authHint').classList.toggle('hide', mode !== 'register');
  $('authPass').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  $('authError').classList.add('hide');
}
$('tabLogin').onclick = () => setAuthMode('login');
$('tabRegister').onclick = () => setAuthMode('register');
$('authForm').onsubmit = async (e) => {
  e.preventDefault();
  const username = $('authUser').value.trim(), password = $('authPass').value;
  $('authError').classList.add('hide');
  $('authSubmit').disabled = true;
  try {
    const data = await api(authMode === 'login' ? '/login' : '/register', { method: 'POST', body: { username, password } });
    setAuth({ token: data.token, user: data.user });
    $('authPass').value = '';
    if (authMode === 'register') toast(`Conta criada! Bem-vindo, ${data.user.username} 🎉`);
    showLobby();
  } catch (err) {
    $('authError').textContent = err.message; $('authError').classList.remove('hide');
  } finally { $('authSubmit').disabled = false; }
};

function showAuth() {
  $('app').classList.add('hide'); $('lobby').classList.add('hide'); $('authView').classList.remove('hide');
  setTimeout(() => $('authUser').focus(), 50);
}

function showLobby() {
  $('authView').classList.add('hide'); $('app').classList.add('hide'); $('lobby').classList.remove('hide');
  $('joinError').classList.add('hide');
  renderMe(); renderRecent(); loadMyRooms();
}

/* ---------------- Lobby ---------------- */
function renderRecent() {
  const mine = new Set(state.myRooms || []);
  const list = store.get('recent', []).filter((r) => !mine.has(r));
  $('recentWrap').classList.toggle('hide', !list.length);
  $('recent').innerHTML = '';
  list.forEach((r) => {
    const b = document.createElement('button');
    b.className = 'chip'; b.type = 'button'; b.textContent = r;
    b.onclick = () => { $('room').value = r; join(); };
    $('recent').appendChild(b);
  });
}
function pushRecent(r) {
  const list = store.get('recent', []).filter((x) => x !== r);
  list.unshift(r); store.set('recent', list.slice(0, 5));
}
function dropRecent(r) { store.set('recent', store.get('recent', []).filter((x) => x !== r)); }

async function loadMyRooms() {
  try {
    const { rooms } = await api('/rooms/mine');
    state.myRooms = rooms.map((r) => r.code);
    $('myRoomsWrap').classList.toggle('hide', !rooms.length);
    $('myRooms').innerHTML = '';
    for (const r of rooms) {
      const row = document.createElement('div');
      row.className = 'room-row';
      row.innerHTML = `<button class="rc" type="button">${escapeHtml(r.code)}</button>
        <span class="on ${r.online ? '' : 'zero'}">${r.online ? `● ${r.online} online` : 'vazia'}</span>
        <button class="del" type="button" title="Apagar sala" aria-label="Apagar sala ${escapeHtml(r.code)}"><svg><use href="#i-close"/></svg></button>`;
      row.querySelector('.rc').onclick = () => { $('room').value = r.code; join(); };
      row.querySelector('.del').onclick = async () => {
        if (!confirmDelete(row, r.code)) return;
        try { await api('/rooms/' + encodeURIComponent(r.code), { method: 'DELETE' }); dropRecent(r.code); toast('Sala apagada.'); loadMyRooms(); }
        catch (err) { toast(err.message); }
      };
      $('myRooms').appendChild(row);
    }
    renderRecent();
  } catch {}
}
// Two-tap delete (no browser dialogs): first tap arms, second tap within 3 s confirms.
function confirmDelete(row, code) {
  if (row.dataset.armed) return true;
  row.dataset.armed = '1';
  const on = row.querySelector('.on'); const old = on.textContent;
  on.textContent = 'toque de novo p/ apagar'; on.classList.remove('zero');
  setTimeout(() => { delete row.dataset.armed; on.textContent = old; }, 3000);
  return false;
}

const urlRoom = new URLSearchParams(location.search).get('room');
if (urlRoom) $('room').value = normalizeRoom(urlRoom);

$('createRoom').onclick = async () => {
  $('createRoom').disabled = true;
  try {
    const { room } = await api('/rooms', { method: 'POST', body: { code: $('newRoomName').value.trim() || undefined } });
    $('newRoomName').value = '';
    toast(`Sala ${room.code} criada!`);
    enterRoom(room.code);
  } catch (err) { showJoinError(err.message); }
  finally { $('createRoom').disabled = false; }
};
$('join').onclick = join;
$('room').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); join(); } });
$('room').addEventListener('input', () => { const p = $('room').selectionStart; $('room').value = $('room').value.toUpperCase(); $('room').setSelectionRange(p, p); $('joinError').classList.add('hide'); });

function showJoinError(msg) { $('joinError').textContent = msg; $('joinError').classList.remove('hide'); }

async function join() {
  const code = normalizeRoom($('room').value);
  if (!code) { showJoinError('Digite o código da sala (ou crie uma nova).'); $('room').focus(); return; }
  $('join').disabled = true;
  try {
    const { room } = await api('/rooms/' + encodeURIComponent(code));
    enterRoom(room.code);
  } catch (err) {
    if (err.status === 404) dropRecent(code), renderRecent();
    showJoinError(err.message);
  } finally { $('join').disabled = false; }
}

function enterRoom(room, opts = {}) {
  audioCtx(); // unlock audio on this user gesture
  state.room = room;
  state.call = opts.call || null;
  state.name = state.auth.user.username;
  state.avatar = state.auth.user.avatar;
  if (!state.call) pushRecent(room);
  history.replaceState(null, '', state.call ? '/' : `/?room=${encodeURIComponent(room)}`);
  history.pushState({ inRoom: true }, '', `/?room=${encodeURIComponent(room)}`);

  $('lobby').classList.add('hide');
  $('app').classList.remove('hide');
  renderRoomHeader();
  if (!isMobile) $('app').classList.remove('chat-closed'); else $('app').classList.add('chat-closed');
  $('messages').innerHTML = '<div class="msg-empty">Nenhuma mensagem ainda. Diga oi! 👋</div>';
  state.unread = 0; updateUnread();
  updateDock(); renderPeers(); updateLayout();
  state.intentionalClose = false;
  loadConfig().finally(connect);
  startStats();
}

/* ---------------- Profile ---------------- */
let pickedAvatar = null;
function openProfile() {
  const u = state.auth?.user; if (!u) return;
  pickedAvatar = u.avatar;
  $('profileName').textContent = u.username;
  $('profileAvatar').src = avatarSrc(u.avatar);
  $('avatarGrid').innerHTML = '';
  for (const a of AVATARS) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'avatar-opt' + (a === u.avatar ? ' on' : '');
    b.innerHTML = `<img src="${avatarSrc(a)}" alt="Avatar ${a}" />`;
    b.onclick = () => {
      pickedAvatar = a; $('profileAvatar').src = avatarSrc(a);
      $('avatarGrid').querySelectorAll('.avatar-opt').forEach((x) => x.classList.toggle('on', x === b));
    };
    $('avatarGrid').appendChild(b);
  }
  closePops?.();
  $('profileModal').classList.remove('hide');
}
function closeProfile() { $('profileModal').classList.add('hide'); }
$('meBtn').onclick = openProfile;
$('topAvatar').onclick = openProfile;
$('profileClose').onclick = closeProfile;
$('profileModal').addEventListener('click', (e) => { if (e.target === $('profileModal')) closeProfile(); });
$('profileSave').onclick = async () => {
  if (!pickedAvatar || pickedAvatar === state.auth.user.avatar) { closeProfile(); return; }
  $('profileSave').disabled = true;
  try {
    const { user } = await api('/me', { method: 'PATCH', body: { avatar: pickedAvatar } });
    setAuth({ ...state.auth, user });
    state.avatar = user.avatar;
    renderPeers(); refreshMyTile();
    toast('Avatar atualizado!');
    closeProfile();
  } catch (err) { toast(err.message); }
  finally { $('profileSave').disabled = false; }
};
$('logoutBtn').onclick = async () => {
  if (state.room && !$('app').classList.contains('hide')) leave();
  try { await api('/logout', { method: 'POST' }); } catch {}
  setAuth(null);
  closeProfile();
  showAuth();
};
function refreshMyTile() {
  const img = document.querySelector('#localTile .tile-label .avatar-img');
  if (img) img.src = avatarSrc(state.avatar);
}

// Start: logged in? check the session, else show login.
(async function boot() {
  if (!state.auth?.token) { showAuth(); return; }
  renderMe(); showLobby();
  try {
    const { user } = await api('/me');
    setAuth({ ...state.auth, user });
  } catch (err) {
    if (err.status !== 401 && err.status !== 0) toast(err.message);
  }
})();

async function loadConfig() {
  try {
    const r = await fetch('/config', { cache: 'no-store' });
    if (!r.ok) return;
    const c = await r.json();
    if (Array.isArray(c.iceServers) && c.iceServers.length) state.rtcConfig = { iceServers: c.iceServers, bundlePolicy: 'max-bundle' };
  } catch {}
}

function leave() {
  state.intentionalClose = true;
  state.token = null;
  stopShare(true);
  stopMic();
  for (const k of [...speak.nodes.keys()]) unwatchSpeaking(k);
  const leftCall = state.call; state.call = null; state.micTried = false;
  if (state.nativeLive) { try { native.stopShare(); } catch {} state.nativeLive = false; }
  try { state.ws?.send(JSON.stringify({ type: 'leave' })); } catch {}
  try { state.ws?.close(); } catch {}
  clearTimeout(state.reconnectTimer);
  resetRoomState();
  clearInterval(state.statsTimer);
  closeSheets();
  setStatus('Desconectado');
  if (state.auth) { showLobby(); if (leftCall && window.homeAfterCall) window.homeAfterCall(leftCall); } else showAuth();
}

/* ---------------- Signalling ---------------- */
function wsUrl() { return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/signal`; }
function send(msg) { if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(msg)); }

function connect() {
  clearTimeout(state.reconnectTimer);
  if (state.ws) { state.ws.onclose = null; try { state.ws.close(); } catch {} }
  setStatus(state.myId ? 'Reconectando…' : 'Conectando…', 'warn');
  const ws = new WebSocket(wsUrl());
  state.ws = ws;
  ws.onopen = () => { state.reconnectDelay = 1000; send({ type: 'join', room: state.room, auth: state.auth?.token, instance: myInstance || undefined,
    resume: state.myId && state.token ? { id: state.myId, token: state.token } : undefined }); };
  ws.onclose = () => {
    if (state.intentionalClose || ws !== state.ws) return;
    setStatus('Reconectando…', 'warn');
    state.reconnectTimer = setTimeout(connect, state.reconnectDelay);
    state.reconnectDelay = Math.min(state.reconnectDelay * 1.6, 10000);
  };
  ws.onerror = () => {};
  ws.onmessage = async (e) => { try { await handle(JSON.parse(e.data)); } catch (err) { console.error(err); } };
}

// Keep the socket alive on mobile networks / proxies.
setInterval(() => send({ type: 'ping' }), 20000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    if (state.room && !state.intentionalClose && (!state.ws || state.ws.readyState > 1)) connect();
    if (needsWakeLock()) requestWakeLock();
  }
});
window.addEventListener('online', () => { if (state.room && !state.intentionalClose && (!state.ws || state.ws.readyState > 1)) connect(); });

async function handle(m) {
  switch (m.type) {
    case 'pong': return;
    case 'error':
      toast(m.message || 'Erro.');
      if (['ROOM_FULL', 'INVALID_ROOM', 'ROOM_NOT_FOUND'].includes(m.code)) {
        setStatus('Não foi possível entrar', 'warn');
        if (m.code === 'ROOM_NOT_FOUND') dropRecent(state.room);
        leave();
      }
      if (m.code === 'AUTH_REQUIRED') { leave(); setAuth(null); showAuth(); }
      return;
    case 'session-replaced':
      toast(m.message || 'Você entrou nesta sala em outro aparelho.', 3500);
      leave();
      return;
    case 'room-closed':
      toast(m.message || 'A sala foi apagada.', 3500);
      dropRecent(state.room);
      leave();
      return;
    case 'peer-update': {
      const p = state.peers.get(m.id);
      if (!p) return;
      if (m.avatar) p.avatar = m.avatar;
      renderPeers();
      const img = document.querySelector(`.tile[data-peer="${CSS.escape(m.id)}"] .tile-label .avatar-img`);
      if (img) img.src = avatarSrc(p.avatar);
      return;
    }
    case 'joined': {
      state.token = m.token || null;
      if (m.resumed && m.id === state.myId) {
        // Same seat after a network blip: video connections were never interrupted, just re-sync the list.
        const ids = new Set((m.peers || []).map((p) => p.id));
        for (const id of [...state.peers.keys()]) if (!ids.has(id)) dropPeer(id);
        for (const p of m.peers || []) {
          if (p.id === state.myId) continue;
          const known = state.peers.get(p.id);
          if (known) { known.sharing = p.sharing; known.media = p.media; known.mic = p.mic; continue; }
          addPeer(p);
          if (hasOutgoing()) makeSenderPC(p.id);
        }
        renderPeers();
        renderChatHistory(m.chat || []);
        setStatus(isLive() ? 'Ao vivo' : 'Conectado', isLive() ? 'live' : 'ok');
        return;
      }
      // Fresh session (first join or reconnect): drop everything tied to the previous socket id.
      resetRoomState({ keepLocal: true });
      state.myId = m.id; state.myIds.add(m.id);
      if (m.me?.avatar) state.avatar = m.me.avatar;
      if (isAndroidApp && !state.nativeLive) { try { if (native.isSharing()) { state.nativeLive = true; renderNativeTile(); updateDock(); } } catch {} }
      (m.peers || []).forEach(addPeer);
      renderPeers();
      renderChatHistory(m.chat || []);
      state.call = m.call || null;
      renderRoomHeader();
      if (state.localStream) send({ type: 'share-state', sharing: true, media: state.localMedia });
      if (state.micStream) send({ type: 'mic-state', on: state.micOn });
      if (hasOutgoing()) for (const p of state.peers.values()) makeSenderPC(p.id);
      if (isLive()) setStatus('Ao vivo', 'live'); else setStatus('Conectado', 'ok');
      if (state.call && !state.micStream && !state.micTried) { state.micTried = true; toggleMic(true); }
      updateLayout();
      return;
    }
    case 'peer-joined':
      addPeer(m.peer); renderPeers();
      if (!m.peer.companion) systemMsg(`${m.peer.name} entrou na sala`);
      if (hasOutgoing()) makeSenderPC(m.peer.id);
      updateLayout();
      return;
    case 'peer-left': {
      const p = state.peers.get(m.id);
      if (p && !p.companion) systemMsg(`${p.name} saiu da sala`);
      dropPeer(m.id); renderPeers();
      return;
    }
    case 'share-state': {
      const p = state.peers.get(m.id);
      if (!p) return;
      p.sharing = !!m.sharing; p.media = m.media || null;
      if (!p.sharing) closeRecv(m.id);
      else if (!isMine(p)) addRemoteTile(m.id, null);
      renderPeers();
      return;
    }
    case 'mic-state': {
      const p = state.peers.get(m.id); if (!p) return;
      p.mic = !!m.on; renderPeers(); renderVoiceGrid();
      return;
    }
    case 'offer': return onOffer(m);
    case 'answer': {
      const pc = state.sendPCs.get(m.from);
      if (!pc) return;
      try { await pc.setRemoteDescription({ type: 'answer', sdp: opusHighQuality(m.answer.sdp) }); await flushIce('send', m.from, pc); }
      catch (err) { console.error('answer', err); }
      return;
    }
    case 'ice': {
      if (!m.candidate) return;
      // m.pc tells which side *sent* it. If the transmitter sent it, it is for my viewer connection.
      const local = m.pc === 'send' ? 'recv' : 'send';
      const pc = (local === 'recv' ? state.recvPCs : state.sendPCs).get(m.from);
      if (!pc || !pc.remoteDescription) {
        const key = local + ':' + m.from;
        const list = state.pendingIce.get(key) || []; list.push(m.candidate); state.pendingIce.set(key, list);
        return;
      }
      try { await pc.addIceCandidate(m.candidate); } catch (err) { console.warn('ice', err); }
      return;
    }
    case 'chat': return addChat(m.message, true);
    case 'reaction': {
      const who = m.from === state.myId ? 'Você' : state.peers.get(m.from)?.name || '';
      floatReaction(m.emoji, who);
      return;
    }
  }
}

async function flushIce(kind, id, pc) {
  const key = kind + ':' + id;
  const list = state.pendingIce.get(key) || [];
  state.pendingIce.delete(key);
  for (const c of list) { try { await pc.addIceCandidate(c); } catch (err) { console.warn('ice(queued)', err); } }
}

function addPeer(p) {
  if (!p || p.id === state.myId) return;
  state.peers.set(p.id, { ...p });
  if (p.sharing && !isMine(p)) addRemoteTile(p.id, null);
}
// The native sender of *this* phone: never show it as a separate tile/person here.
const myInstance = isAndroidApp ? (() => { try { return native.instanceId(); } catch { return null; } })() : null;
function isMine(p) { return !!myInstance && p?.companion === myInstance; }

function dropPeer(id) {
  state.peers.delete(id);
  closeSend(id); closeRecv(id);
  state.pendingIce.delete('send:' + id); state.pendingIce.delete('recv:' + id);
}

function resetRoomState({ keepLocal = false } = {}) {
  for (const id of [...state.sendPCs.keys()]) closeSend(id);
  for (const id of [...state.recvPCs.keys()]) closeRecv(id);
  document.querySelectorAll('.tile[data-peer]').forEach((t) => t.remove());
  state.peers.clear(); state.pendingIce.clear(); state.retries.clear();
  if (!keepLocal) { state.myId = null; }
  updateLayout();
}

/* ---------------- WebRTC ---------------- */
function basePC(id, kind) {
  const pc = new RTCPeerConnection(state.rtcConfig);
  pc.onicecandidate = (e) => { if (e.candidate) send({ type: 'ice', to: id, pc: kind, candidate: e.candidate }); };
  pc.onconnectionstatechange = () => {
    const s = pc.connectionState;
    if (kind === 'recv') setTileConn(id, s);
    if (s === 'failed') {
      if (kind === 'send') retrySend(id, pc);
    }
  };
  return pc;
}

function closeSend(id) { const pc = state.sendPCs.get(id); if (pc) { try { pc.close(); } catch {} state.sendPCs.delete(id); } }
function closeRecv(id) {
  const pc = state.recvPCs.get(id); if (pc) { try { pc.close(); } catch {} state.recvPCs.delete(id); }
  removeRemoteAudio(id);
  const tile = document.querySelector(`.tile[data-peer="${CSS.escape(id)}"]`);
  if (tile) { tile.remove(); if (state.pinned === id) state.pinned = null; }
  updateLayout();
}

function retrySend(id, pc) {
  const n = (state.retries.get(id) || 0) + 1;
  state.retries.set(id, n);
  if (n > 3 || state.sendPCs.get(id) !== pc) return;
  setTimeout(() => {
    if (state.sendPCs.get(id) !== pc || !hasOutgoing() || !state.peers.has(id)) return;
    closeSend(id); makeSenderPC(id);
  }, 1200 * n);
}

async function makeSenderPC(id) {
  if (!hasOutgoing() || state.sendPCs.has(id) || !state.peers.has(id)) return;
  if (state.peers.get(id).companion) return; // the Android app's screen sender never watches
  const pc = basePC(id, 'send');
  state.sendPCs.set(id, pc);
  // Microphone and screen travel as two separate streams, so the viewer can tell them apart.
  if (state.micStream) for (const track of state.micStream.getTracks()) pc.addTransceiver(track, { direction: 'sendonly', streams: [state.micStream] });
  if (state.localStream) for (const track of state.localStream.getTracks()) {
    const tr = pc.addTransceiver(track, { direction: 'sendonly', streams: [state.localStream] });
    if (track.kind === 'video') preferFastCodec(tr);
  }
  await applyQuality(pc);
  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    send({ type: 'offer', to: id, pc: 'send', offer: pc.localDescription });
  } catch (err) { console.error('offer', err); }
}

// "Fluidez": put H.264 first — encoded by the GPU on most PCs and decoded by hardware on phones,
// so it keeps 60 FPS with less CPU and less delay than software VP8/VP9.
function preferFastCodec(tr) {
  try {
    if ($('priority').value !== 'motion' || !tr.setCodecPreferences) return;
    const caps = RTCRtpSender.getCapabilities('video');
    if (!caps?.codecs?.length) return;
    const h264 = caps.codecs.filter((c) => /h264/i.test(c.mimeType));
    if (!h264.length) return;
    // Baseline/constrained profiles first: lowest latency, decodable everywhere.
    h264.sort((a, b) => (/42e01f|42001f/.test(b.sdpFmtpLine || '') ? 1 : 0) - (/42e01f|42001f/.test(a.sdpFmtpLine || '') ? 1 : 0));
    tr.setCodecPreferences([...h264, ...caps.codecs.filter((c) => !/h264/i.test(c.mimeType))]);
  } catch {}
}

// Ask the viewer for stereo Opus at 128 kb/s: game/music sound instead of mono "voice call" quality.
function opusHighQuality(sdp) {
  const m = /a=rtpmap:(\d+) opus\/48000\/2/i.exec(sdp || '');
  if (!m) return sdp;
  return sdp.replace(new RegExp(`(a=fmtp:${m[1]} )([^\\r\\n]*)`), (all, head, params) => {
    let p = params;
    if (!/stereo=/.test(p)) p += ';stereo=1';
    if (!/sprop-stereo=/.test(p)) p += ';sprop-stereo=1';
    if (!/maxaveragebitrate=/.test(p)) p += ';maxaveragebitrate=128000';
    return head + p;
  });
}

function qualityProfile() {
  const q = Number($('quality').value);
  const fps = q >= 2160 || q <= 480 ? 30 : 60;
  const bitrate = { 2160: 20e6, 1440: 12e6, 1080: 8e6, 720: 4.5e6, 480: 1.5e6 }[q] || 6e6;
  return { q, fps, bitrate, motion: $('priority').value === 'motion' };
}

async function applyQuality(pc) {
  const { fps, bitrate, motion } = qualityProfile();
  const sender = pc.getSenders().find((s) => s.track?.kind === 'video');
  if (!sender) return;
  try {
    const params = sender.getParameters();
    params.encodings = params.encodings?.length ? params.encodings : [{}];
    params.encodings[0].maxBitrate = bitrate;
    params.encodings[0].maxFramerate = fps;
    params.degradationPreference = motion ? 'maintain-framerate' : 'maintain-resolution';
    await sender.setParameters(params);
  } catch {}
}

async function onOffer(m) {
  closeRecvPCOnly(m.from);
  removeRemoteAudio(m.from);
  const pc = basePC(m.from, 'recv');
  state.recvPCs.set(m.from, pc);
  const stream = new MediaStream();
  pc.ontrack = (e) => {
    // Lowest latency: don't let the browser build up a playout buffer (Discord-like feel).
    try { e.receiver.jitterBufferTarget = 0; } catch {}
    try { e.receiver.playoutDelayHint = 0; } catch {}
    let s = e.streams?.[0];
    if (!s) { stream.addTrack(e.track); s = stream; }
    // A stream with video = screen share (tile). Audio only = microphone (hidden player).
    if (s.getVideoTracks().length) addRemoteTile(m.from, s);
    else addRemoteAudio(m.from, s);
  };
  try {
    await pc.setRemoteDescription(m.offer);
    await flushIce('recv', m.from, pc);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    send({ type: 'answer', to: m.from, pc: 'recv', answer: pc.localDescription });
  } catch (err) {
    console.error('onOffer', err);
    toast('Falha ao conectar a transmissão.');
  }
}
function addRemoteAudio(id, stream) {
  let el = document.querySelector(`audio[data-stream="${CSS.escape(stream.id)}"]`);
  if (!el) {
    el = document.createElement('audio');
    el.autoplay = true; el.dataset.peer = id; el.dataset.stream = stream.id;
    $('audioSinks').appendChild(el);
  }
  if (el.srcObject !== stream) el.srcObject = stream;
  el.play().catch(() => toast('Toque na tela para ouvir o áudio.'));
  watchSpeaking(id, stream);
}
function removeRemoteAudio(id) {
  document.querySelectorAll(`audio[data-peer="${CSS.escape(id)}"]`).forEach((a) => { a.srcObject = null; a.remove(); });
  unwatchSpeaking(id);
}

function closeRecvPCOnly(id) { const pc = state.recvPCs.get(id); if (pc) { try { pc.close(); } catch {} state.recvPCs.delete(id); } }

/* ---------------- Tiles ---------------- */
function tileTemplate({ name, you, media, avatar }) {
  return `
    <div class="tile-inner">
      <video autoplay playsinline ${you ? 'muted' : ''}></video>
      <div class="conn-note"><div><div class="spinner"></div>Conectando à transmissão…</div></div>
    </div>
    <div class="tile-badge ${you ? 'you' : ''}">${you ? 'VOCÊ · TELA' : '● AO VIVO'}</div>
    <div class="tile-stats"></div>
    <div class="tile-label">${avatarHtml(name, avatar)}<span class="n">${escapeHtml(name)}</span></div>
    <div class="tile-tools">
      ${you ? '' : `<div class="vol"><button class="tool" data-t="mute" type="button" title="Som"><svg><use href="#i-vol"/></svg></button><input type="range" min="0" max="1" step="0.05" value="1" aria-label="Volume"/></div>`}
      <button class="tool" data-t="pin" type="button" title="Destacar"><svg><use href="#i-pin"/></svg></button>
      <button class="tool" data-t="full" type="button" title="Tela cheia"><svg><use href="#i-full"/></svg></button>
    </div>`;
}

function wireTile(tile, id) {
  const video = tile.querySelector('video');
  tile.querySelector('[data-t="full"]').onclick = () => fullscreenTile(tile);
  tile.querySelector('[data-t="pin"]').onclick = () => { state.pinned = state.pinned === id ? null : id; updateLayout(); };
  video.addEventListener('dblclick', () => fullscreenTile(tile));
  const range = tile.querySelector('input[type=range]');
  const muteBtn = tile.querySelector('[data-t="mute"]');
  if (range) {
    const vols = store.get('vol', {});
    const saved = vols[state.peers.get(id)?.name];
    if (typeof saved === 'number') range.value = saved;
    const apply = () => {
      video.volume = Number(range.value);
      const muted = video.muted || video.volume === 0;
      muteBtn.querySelector('use').setAttribute('href', muted ? '#i-mute' : '#i-vol');
    };
    range.oninput = () => {
      video.muted = false; apply();
      const name = state.peers.get(id)?.name; if (name) { const v = store.get('vol', {}); v[name] = Number(range.value); store.set('vol', v); }
      tile.querySelector('.unmute-cta')?.remove();
    };
    muteBtn.onclick = () => { video.muted = !video.muted; if (!video.muted) tile.querySelector('.unmute-cta')?.remove(); apply(); };
    video.addEventListener('volumechange', apply);
    apply();
  }
  video.addEventListener('loadedmetadata', () => tile.querySelector('.conn-note')?.remove());
  video.addEventListener('playing', () => tile.querySelector('.conn-note')?.remove());
}

function addRemoteTile(id, stream) {
  const p = state.peers.get(id);
  let tile = document.querySelector(`.tile[data-peer="${CSS.escape(id)}"]`);
  if (!tile) {
    tile = document.createElement('div');
    tile.className = 'tile'; tile.dataset.peer = id;
    tile.innerHTML = tileTemplate({ name: p?.name || 'Transmissão', you: false, media: p?.media, avatar: p?.avatar });
    $('videos').appendChild(tile);
    wireTile(tile, id);
    updateLayout();
  }
  if (!stream) return;
  document.querySelector(`audio[data-stream="${CSS.escape(stream.id)}"]`)?.remove();
  const v = tile.querySelector('video');
  if (v.srcObject !== stream) v.srcObject = stream;
  v.muted = false;
  v.play().catch(() => {
    // Autoplay with sound blocked: play muted and offer a button to enable audio.
    v.muted = true;
    v.play().catch(() => {});
    if (!tile.querySelector('.unmute-cta') && stream.getAudioTracks().length) {
      const b = document.createElement('button');
      b.className = 'btn aqua unmute-cta'; b.type = 'button';
      b.innerHTML = '<svg><use href="#i-vol"/></svg><span>Ativar som</span>';
      b.onclick = () => { v.muted = false; v.play().catch(() => {}); b.remove(); };
      tile.appendChild(b);
    }
  });
  requestWakeLock();
}

function setTileConn(id, s) {
  const tile = document.querySelector(`.tile[data-peer="${CSS.escape(id)}"]`);
  if (!tile) return;
  const inner = tile.querySelector('.tile-inner');
  let note = tile.querySelector('.conn-note');
  if (s === 'connected') { note?.remove(); return; }
  if (s === 'failed' || s === 'disconnected') {
    if (!note) { note = document.createElement('div'); note.className = 'conn-note'; inner.appendChild(note); }
    note.innerHTML = s === 'failed'
      ? '<div>Não foi possível conectar.<br><small>A rede pode estar bloqueando P2P — veja “TURN” no README.</small></div>'
      : '<div><div class="spinner"></div>Conexão instável, tentando de novo…</div>';
  }
}

function renderLocalTile() {
  document.getElementById('localTile')?.remove();
  const tile = document.createElement('div');
  tile.className = 'tile';
  tile.id = 'localTile';
  tile.innerHTML = tileTemplate({ name: state.name, you: true, media: state.localMedia, avatar: state.avatar });
  tile.querySelector('.conn-note').remove();
  tile.querySelector('video').srcObject = state.localStream;
  $('videos').prepend(tile);
  wireTile(tile, 'local');
  updateLayout();
}

// Picks the column count that makes 16:9 videos as large as possible in the available space.
function fitGrid() {
  const box = $('videos');
  const tiles = box.querySelectorAll('.tile');
  const n = tiles.length;
  if (!n || box.classList.contains('has-pin')) { box.style.gridTemplateColumns = ''; box.style.gridAutoRows = ''; box.style.alignContent = ''; return; }
  const cs = getComputedStyle(box);
  const gap = parseFloat(cs.columnGap) || 12;
  const W = box.clientWidth;
  const H = box.clientHeight - (parseFloat(cs.paddingBottom) || 0);
  let best = { area: -1, cols: 1, h: H };
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const w = (W - gap * (cols - 1)) / cols;
    const h = (H - gap * (rows - 1)) / rows;
    const vw = Math.min(w, h * 16 / 9);
    const area = vw * vw * 9 / 16;
    if (area > best.area + 1) best = { area, cols, h, rows };
  }
  const minH = 160;
  const rowH = Math.max(minH, best.h);
  box.style.gridTemplateColumns = `repeat(${best.cols}, minmax(0,1fr))`;
  box.style.gridAutoRows = `${Math.floor(rowH)}px`;
  box.style.alignContent = 'center';
}
new ResizeObserver(() => fitGrid()).observe(document.getElementById('videos'));

function updateLayout() {
  const tiles = $('videos').querySelectorAll('.tile');
  $('videos').dataset.count = String(Math.min(tiles.length, 9));
  $('empty').classList.toggle('hide', tiles.length > 0);
  if (!tiles.length) renderVoiceGrid();
  const pinnedTile = state.pinned && (state.pinned === 'local' ? $('localTile') : document.querySelector(`.tile[data-peer="${CSS.escape(state.pinned)}"]`));
  if (!pinnedTile) state.pinned = null;
  $('videos').classList.toggle('has-pin', !!pinnedTile && tiles.length > 1);
  tiles.forEach((t) => {
    t.classList.toggle('pinned', t === pinnedTile);
    t.querySelector('[data-t="pin"]')?.classList.toggle('on', t === pinnedTile);
  });
  fitGrid();
  if (!needsWakeLock()) releaseWakeLock();
}

async function fullscreenTile(tile) {
  if (document.fullscreenElement) { document.exitFullscreen?.(); return; }
  const el = tile;
  try {
    await (el.requestFullscreen || el.webkitRequestFullscreen).call(el);
    if (isMobile) { try { await screen.orientation.lock('landscape'); } catch {} }
  } catch {
    const v = tile.querySelector('video');
    v?.webkitEnterFullscreen?.();
  }
}
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement) { try { screen.orientation.unlock(); } catch {} } });

/* ---------------- Stats ---------------- */
function startStats() {
  clearInterval(state.statsTimer);
  state.statsTimer = setInterval(async () => {
    for (const [id, pc] of state.recvPCs) {
      const el = document.querySelector(`.tile[data-peer="${CSS.escape(id)}"] .tile-stats`);
      if (!el) continue;
      try {
        const stats = await pc.getStats();
        let w, h, fps, rtt;
        stats.forEach((r) => {
          if (r.type === 'inbound-rtp' && r.kind === 'video') { w = r.frameWidth; h = r.frameHeight; fps = r.framesPerSecond; }
          if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded' && r.currentRoundTripTime != null) rtt = r.currentRoundTripTime;
        });
        const parts = [];
        if (w && h) parts.push(`${h}p`);
        if (fps) parts.push(`${Math.round(fps)} fps`);
        if (rtt != null) parts.push(`${Math.round(rtt * 1000)} ms`);
        el.textContent = parts.join(' · ');
      } catch {}
    }
    const local = document.querySelector('#localTile .tile-stats');
    if (local && state.localStream) {
      const s = state.localStream.getVideoTracks()[0]?.getSettings?.() || {};
      const viewers = [...state.sendPCs.values()].filter((pc) => pc.connectionState === 'connected').length;
      local.textContent = [s.height ? `${s.height}p` : '', s.frameRate ? `${Math.round(s.frameRate)} fps` : '', `${viewers} assistindo`].filter(Boolean).join(' · ');
    }
  }, 2000);
}

/* ---------------- Sharing ---------------- */
async function startScreen() {
  if (isAndroidApp) {
    if (state.nativeLive) return;
    if (!state.myId) { toast('Aguarde conectar à sala…'); return; }
    try { native.startShare(state.room, state.name, String($('quality').value), state.auth?.token || '', !!$('shareAudio').checked); } catch (e) { toast('Não foi possível iniciar a captura.'); }
    return;
  }
  if (!canScreen) { $('appPrompt').classList.remove('hide'); return; }
  const { q, fps } = qualityProfile();
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { width: { ideal: Math.round(q * 16 / 9) }, height: { ideal: q }, frameRate: { ideal: fps, max: fps } },
      audio: $('shareAudio').checked ? { systemAudio: 'include', echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false,
      selfBrowserSurface: 'exclude', surfaceSwitching: 'include'
    });
    beginShare(stream, 'screen');
  } catch (e) {
    if (e?.name !== 'NotAllowedError' && e?.name !== 'AbortError') toast('Não foi possível capturar a tela.');
  }
}

function beginShare(stream, media) {
  if (state.localStream) stopShare(true);
  state.localStream = stream; state.localMedia = media;
  const vt = stream.getVideoTracks()[0];
  if (vt) {
    try { vt.contentHint = $('priority').value === 'motion' ? 'motion' : 'detail'; } catch {}
    vt.addEventListener('ended', () => { if (state.localStream === stream) stopShare(); }, { once: true });
  }
  renderLocalTile(); renderPeers(); updateDock();
  send({ type: 'share-state', sharing: true, media });
  refreshSenders();
  setStatus('Ao vivo', 'live');
  requestWakeLock();
  if (isMobile) closeSheets();
}

function stopShare(silent = false) {
  if (state.nativeLive && !silent) { try { native.stopShare(); } catch {} return; }
  if (!state.localStream) return;
  if (!silent || state.ws?.readyState === 1) send({ type: 'share-state', sharing: false });
  state.localStream.getTracks().forEach((t) => { try { t.stop(); } catch {} });
  state.localStream = null; state.localMedia = null;
  refreshSenders();
  $('localTile')?.remove();
  if (state.pinned === 'local') state.pinned = null;
  updateLayout(); renderPeers(); updateDock();
  if (state.ws?.readyState === 1) setStatus('Conectado', 'ok');
}

// Rebuild outgoing connections when the set of tracks changes (mic added, screen on/off).
function refreshSenders() {
  for (const id of [...state.sendPCs.keys()]) closeSend(id);
  state.retries.clear();
  if (hasOutgoing()) for (const p of state.peers.values()) makeSenderPC(p.id);
}

/* ---------------- Microphone ---------------- */
async function toggleMic(forceOn) {
  if (!state.micStream) {
    if (forceOn === false) return;
    if (!navigator.mediaDevices?.getUserMedia) { toast('Este navegador não permite usar o microfone.'); return; }
    try {
      let s;
      try {
        s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      } catch (first) {
        if (first?.name === 'NotAllowedError') throw first;
        s = await navigator.mediaDevices.getUserMedia({ audio: true }); // some phones reject the extra options
      }
      if (!state.room) { s.getTracks().forEach((t) => t.stop()); return; }
      state.micStream = s; state.micOn = true;
      try { s.getAudioTracks()[0].contentHint = 'speech'; } catch {}
      watchSpeaking('me', s);
      send({ type: 'mic-state', on: true });
      refreshSenders();
      if (isAndroidApp) { try { native.voiceStart?.(); } catch {} }
    } catch (e) {
      const why = e?.name === 'NotAllowedError' ? 'Permissão do microfone negada. Libere em Configurações do aparelho.'
        : e?.name === 'NotFoundError' ? 'Nenhum microfone encontrado.'
        : e?.name === 'NotReadableError' ? (isAndroidApp ? 'O Android não liberou o microfone. Atualize o app Screen Room (versão nova).' : 'O microfone está sendo usado por outro programa.')
        : `Não foi possível abrir o microfone (${e?.name || 'erro'}).`;
      toast(why, 4500);
      console.warn('getUserMedia audio failed', e);
    }
  } else {
    state.micOn = forceOn === undefined ? !state.micOn : !!forceOn;
    state.micStream.getAudioTracks().forEach((t) => { t.enabled = state.micOn; });
    send({ type: 'mic-state', on: state.micOn });
  }
  updateDock(); renderPeers(); renderVoiceGrid();
}

function stopMic() {
  if (!state.micStream) return;
  state.micStream.getTracks().forEach((t) => { try { t.stop(); } catch {} });
  state.micStream = null; state.micOn = false;
  unwatchSpeaking('me');
  if (isAndroidApp) { try { native.voiceStop?.(); } catch {} }
}

/* ---------------- Who is speaking ---------------- */
const speak = { ctx: null, nodes: new Map(), timer: null, now: new Set() };
function audioCtx() {
  if (!speak.ctx) { try { speak.ctx = new (window.AudioContext || window.webkitAudioContext)(); } catch { return null; } }
  if (speak.ctx.state === 'suspended') speak.ctx.resume().catch(() => {});
  return speak.ctx;
}
function watchSpeaking(key, stream) {
  const ctx = audioCtx(); if (!ctx || !stream.getAudioTracks().length) return;
  unwatchSpeaking(key);
  try {
    const src = ctx.createMediaStreamSource(stream);
    const an = ctx.createAnalyser(); an.fftSize = 512;
    src.connect(an);
    speak.nodes.set(key, { src, an, buf: new Uint8Array(an.fftSize), hold: 0 });
  } catch {}
  if (!speak.timer) speak.timer = setInterval(tickSpeaking, 120);
}
function unwatchSpeaking(key) {
  const n = speak.nodes.get(key); if (!n) return;
  try { n.src.disconnect(); } catch {}
  speak.nodes.delete(key);
}
function tickSpeaking() {
  const now = new Set();
  for (const [key, n] of speak.nodes) {
    if (key === 'me' && !state.micOn) continue;
    n.an.getByteTimeDomainData(n.buf);
    let sum = 0; for (let i = 0; i < n.buf.length; i++) { const v = (n.buf[i] - 128) / 128; sum += v * v; }
    const rms = Math.sqrt(sum / n.buf.length);
    if (rms > 0.035) n.hold = 4; else if (n.hold > 0) n.hold--;
    if (n.hold > 0) now.add(key);
  }
  document.querySelectorAll('[data-speak]').forEach((el) => el.classList.toggle('speaking', now.has(el.dataset.speak)));
  speak.now = now;
}

/* ---------------- Voice stage (avatars when nobody shares a screen) ---------------- */
function renderVoiceGrid() {
  const grid = $('voiceGrid'); if (!grid) return;
  const people = [{ id: 'me', name: state.name, avatar: state.avatar, mic: !!state.micStream && state.micOn, you: true }]
    .concat([...state.peers.values()].filter((p) => !p.companion).map((p) => ({ id: p.id, name: p.name, avatar: p.avatar, mic: !!p.mic })));
  grid.innerHTML = people.map((p) => `
    <div class="voice-card${speak.now.has(p.id) ? ' speaking' : ''}" data-speak="${escapeHtml(p.id)}">
      <div class="voice-ring"><img class="avatar-img" src="${avatarSrc(p.avatar)}" alt="" /></div>
      <span class="vname">${escapeHtml(p.name || '')}${p.you ? ' <small>(você)</small>' : ''}</span>
      <svg class="vmic ${p.mic ? 'on' : ''}"><use href="#i-${p.mic ? 'mic' : 'mic-off'}"/></svg>
    </div>`).join('');
  const alone = people.length === 1;
  if (state.call) {
    $('emptyTitle').textContent = alone ? `Chamando ${state.call.kind === 'dm' ? state.call.title : 'o grupo'}…` : 'Em chamada';
    $('emptyText').textContent = alone ? 'Aguardando alguém atender.' : 'Fale à vontade — ou compartilhe a sua tela.';
  } else {
    $('emptyTitle').textContent = 'Ninguém está transmitindo';
    $('emptyText').textContent = 'Ligue o microfone para conversar ou transmita a sua tela.';
  }
}

function renderRoomHeader() {
  const call = state.call;
  $('roomCode').textContent = call ? (call.kind === 'dm' ? call.title : call.title) : state.room;
  document.querySelector('#roomPill .room-label').textContent = call ? '📞 CHAMADA' : 'SALA';
  $('roomPill').classList.toggle('is-call', !!call);
  $('inviteBtn').closest('.invite-box').classList.toggle('hide', !!call);
  document.querySelectorAll('[data-action="invite"]').forEach((b) => b.classList.toggle('hide', !!call));
}

function updateDock() {
  const live = isLive();
  const mic = $('btnMic');
  if (mic) {
    const on = !!state.micStream && state.micOn;
    mic.classList.toggle('active', on);
    mic.querySelector('.orb').classList.toggle('aqua', on);
    mic.querySelector('use').setAttribute('href', on ? '#i-mic' : '#i-mic-off');
    mic.querySelector('.lbl').textContent = on ? 'Mic on' : 'Mic off';
  }
  $('btnScreen').classList.toggle('hide', live);
  $('btnStop').classList.toggle('hide', !live);
}

// Called by the Android app (native screen capture) when the phone starts/stops transmitting.
window.__nativeShare = (live, msg) => {
  state.nativeLive = !!live;
  if (live) renderNativeTile(); else { $('localTile')?.remove(); if (state.pinned === 'local') state.pinned = null; updateLayout(); }
  renderPeers(); updateDock();
  if (state.ws?.readyState === 1) setStatus(live ? 'Ao vivo' : 'Conectado', live ? 'live' : 'ok');
  if (msg) toast(msg);
};
window.__nativeViewers = (n) => {
  const el = document.querySelector('#localTile .tile-stats');
  if (el) el.textContent = `${n} assistindo`;
};
function renderNativeTile() {
  $('localTile')?.remove();
  const tile = document.createElement('div');
  tile.className = 'tile'; tile.id = 'localTile';
  tile.innerHTML = `<div class="tile-inner native-live"><div class="native-msg"><div class="orb-logo small"><svg viewBox="0 0 24 24"><use href="#i-screen"/></svg></div>
    <strong>Sua tela está ao vivo</strong><span>Tudo o que aparece no celular está sendo transmitido. Use a notificação ou o botão Parar para encerrar.</span></div></div>
    <div class="tile-badge you">VOCÊ · TELA DO CELULAR</div><div class="tile-stats"></div>`;
  $('videos').prepend(tile);
  updateLayout();
}

/* ---------------- People ---------------- */
function renderPeers() {
  const el = $('peers'); el.innerHTML = '';
  const people = [...state.peers.values()].filter((p) => !p.companion);
  $('peerCount').textContent = String(people.length + 1);
  // A person whose phone app is transmitting shows as "Transmitindo tela".
  const companionLive = new Set([...state.peers.values()].filter((p) => p.companion && p.sharing).map((p) => p.companion));
  const phoneLive = (p) => !!p.instance && companionLive.has(p.instance);
  const row = (name, you, sharing, avatar, key, mic) => {
    const d = document.createElement('div'); d.className = 'peer';
    const st = sharing ? 'Transmitindo tela' : 'Online';
    d.dataset.speak = key;
    d.innerHTML = `${avatarHtml(name, avatar)}<svg class="pmic ${mic ? 'on' : ''}"><use href="#i-${mic ? 'mic' : 'mic-off'}"/></svg><div class="peer-info"><div class="peer-name">${escapeHtml(name)}${you ? ' <small style="color:var(--ink-faint);font-weight:400">(você)</small>' : ''}</div><div class="peer-state ${sharing ? 'live' : ''}">${st}</div></div>${sharing ? '<i class="live-dot"></i>' : ''}`;
    el.appendChild(d);
  };
  if (state.name) row(state.name, true, isLive(), state.avatar, 'me', !!state.micStream && state.micOn);
  for (const p of people) row(p.name, false, p.sharing || phoneLive(p), p.avatar, p.id, !!p.mic);
}

/* ---------------- Chat ---------------- */
function renderChatHistory(list) {
  $('messages').innerHTML = '';
  if (!list.length) $('messages').innerHTML = '<div class="msg-empty">Nenhuma mensagem ainda. Diga oi! 👋</div>';
  list.forEach((m) => addChat(m, false));
}
function addChat(m, live) {
  $('messages').querySelector('.msg-empty')?.remove();
  const mine = state.myIds.has(m.from);
  const d = document.createElement('div');
  d.className = 'msg' + (mine ? ' mine' : '');
  d.innerHTML = `<div class="meta">${mine ? '' : avatarHtml(m.name, m.avatar)}${mine ? 'Você' : escapeHtml(m.name)} · ${timeStr(m.time)}</div><div class="bubble-txt">${linkify(m.text)}</div>`;
  appendMsg(d);
  if (live && !mine && !chatVisible()) {
    state.unread++; updateUnread();
    toast(`💬 ${m.name}: ${m.text.slice(0, 60)}`);
  }
}
function systemMsg(text) {
  $('messages').querySelector('.msg-empty')?.remove();
  const d = document.createElement('div'); d.className = 'msg system';
  d.innerHTML = `<div class="bubble-txt">${escapeHtml(text)}</div>`;
  appendMsg(d);
}
function appendMsg(d) {
  const box = $('messages');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.appendChild(d);
  while (box.children.length > 200) box.firstChild.remove();
  if (atBottom) box.scrollTop = box.scrollHeight;
}
function chatVisible() {
  return isMobileLayout() ? $('chatPanel').classList.contains('open') : !$('app').classList.contains('chat-closed');
}
function updateUnread() {
  $('unread').textContent = state.unread > 9 ? '9+' : String(state.unread);
  $('unread').classList.toggle('hide', !state.unread);
}
$('chatForm').onsubmit = (e) => {
  e.preventDefault();
  const text = $('chatInput').value.trim();
  if (!text) return;
  if (!state.ws || state.ws.readyState !== 1) { toast('Sem conexão no momento.'); return; }
  send({ type: 'chat', text });
  $('chatInput').value = '';
};

/* ---------------- Reactions ---------------- */
function floatReaction(emoji, who) {
  const layer = $('reactionLayer');
  const el = document.createElement('div');
  el.className = 'float-react';
  el.style.left = 10 + Math.random() * 75 + '%';
  el.innerHTML = `${escapeHtml(emoji)}${who ? `<small>${escapeHtml(who)}</small>` : ''}`;
  layer.appendChild(el);
  setTimeout(() => el.remove(), 3300);
}
$('reactPop').querySelectorAll('button').forEach((b) => {
  b.onclick = () => { send({ type: 'reaction', emoji: b.textContent }); closePops(); };
});

/* ---------------- Panels, popovers, dock ---------------- */
function isMobileLayout() { return matchMedia('(max-width:860px)').matches; }
function openSheet(id) {
  closePops();
  ['peoplePanel', 'chatPanel'].forEach((x) => $(x).classList.toggle('open', x === id));
  $('scrim').classList.remove('hide');
  if (id === 'chatPanel') { state.unread = 0; updateUnread(); setTimeout(() => { $('messages').scrollTop = 1e9; }, 50); }
}
function closeSheets() {
  $('peoplePanel').classList.remove('open'); $('chatPanel').classList.remove('open');
  $('scrim').classList.add('hide');
}
function closePops() { $('reactPop').classList.add('hide'); $('settingsPop').classList.add('hide'); }
function togglePop(id) {
  const el = $(id); const willOpen = el.classList.contains('hide');
  closePops(); if (willOpen) el.classList.remove('hide');
}

$('btnPeople').onclick = () => openSheet('peoplePanel');
$('btnChat').onclick = () => {
  if (isMobileLayout()) { $('chatPanel').classList.contains('open') ? closeSheets() : openSheet('chatPanel'); return; }
  $('app').classList.toggle('chat-closed');
  $('btnChat').classList.toggle('active', !$('app').classList.contains('chat-closed'));
  if (chatVisible()) { state.unread = 0; updateUnread(); $('chatInput').focus(); $('messages').scrollTop = 1e9; }
};
$('btnScreen').onclick = startScreen;
$('btnMic').onclick = () => toggleMic();
$('btnStop').onclick = () => stopShare();
$('btnReact').onclick = (e) => { e.stopPropagation(); togglePop('reactPop'); };
$('btnSettings').onclick = (e) => { e.stopPropagation(); togglePop('settingsPop'); };
$('btnLeave').onclick = () => { history.replaceState(null, '', `/?room=${encodeURIComponent(state.room)}`); leave(); };
$('scrim').onclick = closeSheets;
document.querySelectorAll('[data-close]').forEach((b) => { b.onclick = closeSheets; });
document.addEventListener('click', (e) => { if (!e.target.closest('.popover') && !e.target.closest('.pop-wrap')) closePops(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closePops(); closeSheets(); } });
$('roomPill').onclick = invite;
$('inviteBtn').onclick = invite;
document.querySelector('.empty-actions').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.action === 'screen') startScreen();
  else if (b.dataset.action === 'invite') invite();
});
$('quality').value = store.get('quality', isAndroidApp ? '720' : '1080');
$('priority').value = store.get('priority', 'motion');
$('shareAudio').checked = store.get('audio', true);
$('quality').onchange = async () => {
  store.set('quality', $('quality').value);
  for (const pc of state.sendPCs.values()) await applyQuality(pc);
  const vt = state.localStream?.getVideoTracks()[0];
  if (vt && state.localMedia === 'screen') {
    const { q, fps } = qualityProfile();
    try { await vt.applyConstraints({ width: { ideal: Math.round(q * 16 / 9) }, height: { ideal: q }, frameRate: { ideal: fps, max: fps } }); } catch {}
  }
};
$('priority').onchange = async () => {
  store.set('priority', $('priority').value);
  const vt = state.localStream?.getVideoTracks()[0];
  if (vt && state.localMedia === 'screen') { try { vt.contentHint = $('priority').value === 'motion' ? 'motion' : 'detail'; } catch {} }
  for (const pc of state.sendPCs.values()) await applyQuality(pc);
};
$('shareAudio').onchange = () => store.set('audio', $('shareAudio').checked);
if (!isMobileLayout()) $('btnChat').classList.add('active');

// Android back button: close sheets first; otherwise leave the room instead of closing the app.
window.addEventListener('popstate', () => {
  if ($('app').classList.contains('hide')) return;
  if ($('peoplePanel').classList.contains('open') || $('chatPanel').classList.contains('open') || !$('reactPop').classList.contains('hide') || !$('settingsPop').classList.contains('hide')) {
    closeSheets(); closePops();
    history.pushState({ inRoom: true }, '', location.href);
    return;
  }
  if (state.nativeLive) {
    // Transmitting from the phone: "back" just hides the app, the stream keeps going.
    history.pushState({ inRoom: true }, '', location.href);
    try { native.moveToBack(); } catch {}
    return;
  }
  leave();
});

/* ---------------- Wake lock ---------------- */
function needsWakeLock() { return isLive() || state.recvPCs.size > 0; }
async function requestWakeLock() {
  if (!('wakeLock' in navigator) || state.wakeLock || document.visibilityState !== 'visible') return;
  try { state.wakeLock = await navigator.wakeLock.request('screen'); state.wakeLock.addEventListener('release', () => { state.wakeLock = null; }); } catch {}
}
function releaseWakeLock() { try { state.wakeLock?.release(); } catch {} state.wakeLock = null; }

/* ---------------- PWA ---------------- */
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault(); state.installEvent = e;
  if (isAndroidApp) return;
  $('installBtn').classList.remove('hide'); $('installBtn2').classList.remove('hide');
});
async function doInstall() {
  if (!state.installEvent) return;
  state.installEvent.prompt();
  try { await state.installEvent.userChoice; } catch {}
  state.installEvent = null;
  $('installBtn').classList.add('hide'); $('installBtn2').classList.add('hide');
}
$('installBtn').onclick = doInstall; $('installBtn2').onclick = doInstall;
window.addEventListener('appinstalled', () => toast('App instalado! 🎉'));
if ('serviceWorker' in navigator && location.protocol === 'https:' || location.hostname === 'localhost') {
  navigator.serviceWorker?.register('/sw.js').catch(() => {});
}
$('appPromptClose').onclick = () => $('appPrompt').classList.add('hide');
$('appPrompt').addEventListener('click', (e) => { if (e.target === $('appPrompt')) $('appPrompt').classList.add('hide'); });
// On Android phones (browser), offer the native app right in the lobby.
if (!isAndroidApp && /Android/i.test(navigator.userAgent)) $('androidLink').classList.remove('hide');
updateDock();
