/* Screen Room — home: friends, conversations (DM + groups), calls, theme.
   Uses helpers from app.js ($, state, api, toast, avatarSrc, escapeHtml, linkify, timeStr, enterRoom, leave…). */
'use strict';

const home = {
  tab: 'rooms', friends: [], incoming: [], outgoing: [], convs: [], open: null, // open conversation view
  messages: [], more: false, live: null, liveDelay: 1000, liveTimer: null, ring: null, ringTone: null,
  readTimer: null
};
const isPhoneLayout = () => matchMedia('(max-width:860px)').matches;

/* ======================= theme ======================= */
function applyTheme() {
  const pref = store.get('theme', 'light');
  const dark = pref === 'dark' || (pref === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#071a33' : '#1b8fd6');
  document.querySelectorAll('[data-theme-opt]').forEach((b) => b.classList.toggle('on', b.dataset.themeOpt === pref));
  try { native?.setDarkTheme?.(dark); } catch {}
}
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', applyTheme);
applyTheme();
document.querySelectorAll('[data-theme-opt]').forEach((b) => { b.onclick = () => { store.set('theme', b.dataset.themeOpt); applyTheme(); }; });
$('themeQuick').onclick = () => {
  const dark = document.documentElement.dataset.theme === 'dark';
  store.set('theme', dark ? 'light' : 'dark'); applyTheme();
};
$('settingsBtn').onclick = () => {
  $('soundsToggle').checked = store.get('sounds', true);
  applyTheme();
  $('settingsModal').classList.remove('hide');
};
$('settingsClose').onclick = () => $('settingsModal').classList.add('hide');
$('settingsModal').addEventListener('click', (e) => { if (e.target === $('settingsModal')) $('settingsModal').classList.add('hide'); });
$('soundsToggle').onchange = () => store.set('sounds', $('soundsToggle').checked);

/* ======================= sounds (generated, no files) ======================= */
function beep(freqs, dur = 0.12, gap = 0.04, vol = 0.12) {
  if (!store.get('sounds', true)) return;
  const ctx = audioCtx(); if (!ctx) return;
  let t = ctx.currentTime;
  for (const f of freqs) {
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = 'sine'; o.frequency.value = f;
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(vol, t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(ctx.destination); o.start(t); o.stop(t + dur + 0.02);
    t += dur + gap;
  }
}
const sounds = {
  message: () => beep([880, 1320], 0.09, 0.03, 0.08),
  startRing() { this.stopRing(); const play = () => beep([660, 880, 660, 880], 0.16, 0.05, 0.14); play(); home.ringTone = setInterval(play, 2200); },
  stopRing() { clearInterval(home.ringTone); home.ringTone = null; }
};

function notify(title, body) {
  try { if (isAndroidApp) { native.showNotification?.(title, body); return; } } catch {}
  if (document.visibilityState === 'visible' || !('Notification' in window)) return;
  if (Notification.permission === 'granted') { try { new Notification(title, { body, icon: '/icons/icon-192.png' }); } catch {} }
}
function askNotifyPermission() {
  try { if (!isAndroidApp && 'Notification' in window && Notification.permission === 'default') Notification.requestPermission(); } catch {}
}

/* ======================= tabs ======================= */
function setTab(tab) {
  home.tab = tab;
  document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  ['rooms', 'friends', 'convs'].forEach((t) => $('tab-' + t).classList.toggle('hide', t !== tab));
  if (tab === 'friends') loadFriends();
  if (tab === 'convs') loadConvs();
  if (isPhoneLayout()) closeConv(false);
}
document.querySelectorAll('.nav-btn').forEach((b) => { b.onclick = () => setTab(b.dataset.tab); });

// Called by app.js whenever the home screen is shown.
const _showLobby = showLobby;
showLobby = function () { // eslint-disable-line no-global-assign
  _showLobby();
  connectLive();
  loadFriends(); loadConvs();
  askNotifyPermission();
};
// After hanging up a call, return to that conversation.
window.homeAfterCall = (call) => { if (call?.convId) { setTab('convs'); openConv(call.convId); } };

/* ======================= live channel ======================= */
function connectLive() {
  if (!state.auth?.token) return;
  if (home.live && home.live.readyState <= 1) return;
  clearTimeout(home.liveTimer);
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/live`);
  home.live = ws;
  ws.onopen = () => { home.liveDelay = 1000; ws.send(JSON.stringify({ type: 'hello', auth: state.auth.token })); };
  ws.onmessage = (e) => { let m; try { m = JSON.parse(e.data); } catch { return; } onLive(m); };
  ws.onclose = () => {
    if (home.live !== ws) return;
    home.live = null;
    if (!state.auth) return;
    home.liveTimer = setTimeout(connectLive, home.liveDelay);
    home.liveDelay = Math.min(home.liveDelay * 1.7, 15000);
  };
}
setInterval(() => { if (home.live?.readyState === 1) home.live.send('{"type":"ping"}'); }, 25000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && state.auth) { connectLive(); loadConvs(); } });

function onLive(m) {
  switch (m.type) {
    case 'ready': loadFriends(); loadConvs(); break;
    case 'error': if (m.code === 'AUTH_REQUIRED') { try { home.live?.close(); } catch {} } break;
    case 'presence': {
      const f = home.friends.find((x) => x.id === m.userId);
      if (f) { f.online = m.online; renderFriends(); }
      for (const c of home.convs) for (const u of c.members) if (u.id === m.userId) u.online = m.online;
      renderConvs(); if (home.open) renderChatHead();
      break;
    }
    case 'friends-changed':
      if (m.request) { toast(`👋 ${m.request.from.username} quer ser seu amigo`); sounds.message(); notify('Pedido de amizade', `${m.request.from.username} quer ser seu amigo`); }
      if (m.accepted) toast(`🎉 ${m.accepted.by.username} aceitou seu pedido`);
      loadFriends();
      break;
    case 'convs-changed': loadConvs(); if (home.open && m.convId === home.open.id) refreshOpen(); break;
    case 'conv-removed':
      if (home.open?.id === m.convId) { closeConv(); toast(m.reason === 'deleted' ? 'O grupo foi apagado.' : m.reason === 'removed' ? 'Você foi removido do grupo.' : 'Você saiu do grupo.'); }
      loadConvs();
      break;
    case 'message': onMessage(m.convId, m.message); break;
    case 'call-ring': onRing(m); break;
    case 'call-cancel': if (home.ring?.convId === m.convId) stopRingUI(m.reason === 'timeout' ? 'Chamada perdida' : null); break;
    case 'call-declined':
      if (state.call?.convId === m.convId) {
        toast(m.reason === 'timeout' ? 'Ninguém atendeu.' : `${m.by?.username || 'A pessoa'} recusou a chamada.`, 3200);
        if (state.peers.size === 0) leave();
      }
      break;
    case 'call-state': {
      const c = home.convs.find((x) => x.id === m.convId);
      if (c) { c.call = { active: m.active, count: m.count }; renderConvs(); }
      if (home.open?.id === m.convId) { home.open.call = { active: m.active, count: m.count }; renderCallBanner(); }
      break;
    }
  }
}

/* ======================= friends ======================= */
async function loadFriends() {
  try {
    const d = await api('/friends');
    home.friends = d.friends; home.incoming = d.incoming; home.outgoing = d.outgoing;
    renderFriends();
  } catch {}
}

function personRow(u, actions) {
  const row = document.createElement('div');
  row.className = 'person';
  row.innerHTML = `<div class="pav">${avatarHtml(u.username, u.avatar)}${u.online === undefined ? '' : `<i class="presence ${u.online ? 'on' : ''}"></i>`}</div>
    <div class="pinfo"><b>${escapeHtml(u.username)}</b><small>${u.sub ?? (u.online ? 'Online' : 'Offline')}</small></div><div class="pact"></div>`;
  const box = row.querySelector('.pact');
  for (const a of actions) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'icon-round sm ' + (a.cls || ''); b.title = a.title; b.setAttribute('aria-label', a.title);
    b.innerHTML = `<svg><use href="#i-${a.icon}"/></svg>`;
    b.onclick = (e) => { e.stopPropagation(); a.run(b); };
    box.appendChild(b);
  }
  return row;
}

function renderFriends() {
  $('friendsBadge').textContent = String(home.incoming.length);
  $('friendsBadge').classList.toggle('hide', !home.incoming.length);
  $('incomingWrap').classList.toggle('hide', !home.incoming.length);
  $('outgoingWrap').classList.toggle('hide', !home.outgoing.length);
  const inc = $('incomingList'); inc.innerHTML = '';
  for (const u of home.incoming) inc.appendChild(personRow({ ...u, sub: 'quer ser seu amigo' }, [
    { icon: 'check', cls: 'ok', title: 'Aceitar', run: () => friendAction(`/friends/${u.id}/accept`, 'POST', `Agora você e ${u.username} são amigos!`) },
    { icon: 'close', cls: 'no', title: 'Recusar', run: () => friendAction(`/friends/${u.id}/decline`, 'POST') }
  ]));
  const out = $('outgoingList'); out.innerHTML = '';
  for (const u of home.outgoing) out.appendChild(personRow({ ...u, online: undefined, sub: 'aguardando resposta' }, [
    { icon: 'close', cls: 'no', title: 'Cancelar pedido', run: () => friendAction(`/friends/${u.id}/decline`, 'POST') }
  ]));
  const list = $('friendsList'); list.innerHTML = '';
  $('friendsCount').textContent = home.friends.length ? `(${home.friends.length})` : '';
  if (!home.friends.length) list.innerHTML = '<p class="muted small">Você ainda não tem amigos aqui. Adicione pelo nome de usuário acima.</p>';
  for (const u of home.friends) {
    const row = personRow(u, [
      { icon: 'chat', title: 'Mensagem', run: () => openDm(u.id) },
      { icon: 'phone', cls: 'ok', title: 'Ligar', run: () => callFriend(u.id) },
      { icon: 'close', cls: 'no', title: 'Remover amigo', run: (b) => armThen(b, () => friendAction(`/friends/${u.id}`, 'DELETE', `${u.username} foi removido dos amigos.`)) }
    ]);
    row.onclick = () => openDm(u.id);
    list.appendChild(row);
  }
}

// Two taps to confirm destructive actions (no browser dialogs).
function armThen(btn, fn) {
  if (btn.dataset.armed) { fn(); return; }
  btn.dataset.armed = '1'; btn.classList.add('armed'); toast('Toque de novo para confirmar.');
  setTimeout(() => { delete btn.dataset.armed; btn.classList.remove('armed'); }, 3000);
}

async function friendAction(path, method, okMsg) {
  try { await api(path, { method }); if (okMsg) toast(okMsg); loadFriends(); }
  catch (e) { toast(e.message); }
}

$('addFriendForm').onsubmit = async (e) => {
  e.preventDefault();
  const username = $('addFriendInput').value.trim();
  if (!username) return;
  const msg = $('addFriendMsg');
  try {
    const r = await api('/friends', { method: 'POST', body: { username } });
    msg.textContent = r.status === 'accepted' ? `Agora você e ${r.user.username} são amigos! 🎉` : `Pedido enviado para ${r.user.username}.`;
    msg.className = 'form-hint ok'; $('addFriendInput').value = '';
    loadFriends();
  } catch (err) { msg.textContent = err.message; msg.className = 'form-error'; }
  msg.classList.remove('hide');
  setTimeout(() => msg.classList.add('hide'), 4000);
};

/* ======================= conversations list ======================= */
async function loadConvs() {
  try { const d = await api('/convs'); home.convs = d.convs; renderConvs(); } catch {}
}

function convAvatarHtml(c) {
  if (c.kind === 'dm') return `<div class="pav">${avatarHtml(c.title, c.avatar)}<i class="presence ${c.other?.online ? 'on' : ''}"></i></div>`;
  const ms = c.members.slice(0, 3);
  return `<div class="pav group-av">${ms.map((u) => `<img class="avatar-img" src="${avatarSrc(u.avatar)}" alt="" />`).join('')}</div>`;
}

function renderConvs() {
  const total = home.convs.reduce((n, c) => n + (home.open?.id === c.id ? 0 : c.unread), 0);
  $('convsBadge').textContent = total > 99 ? '99+' : String(total);
  $('convsBadge').classList.toggle('hide', !total);
  const list = $('convList'); list.innerHTML = '';
  if (!home.convs.length) { list.innerHTML = '<p class="muted small">Nenhuma conversa ainda. Abra um amigo na aba <b>Amigos</b> ou crie um grupo.</p>'; return; }
  for (const c of home.convs) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'conv-row' + (home.open?.id === c.id ? ' on' : '');
    const last = c.last ? (c.last.userId === state.auth?.user?.id ? 'Você: ' : (c.kind === 'group' && c.last.name ? c.last.name + ': ' : '')) + c.last.text : (c.kind === 'group' ? `${c.members.length} membros` : 'Diga oi! 👋');
    row.innerHTML = `${convAvatarHtml(c)}
      <div class="cinfo"><b>${escapeHtml(c.title)}</b><small>${escapeHtml(last)}</small></div>
      <div class="cmeta">${c.call?.active ? '<span class="call-dot" title="Chamada em andamento">📞</span>' : ''}${c.unread && home.open?.id !== c.id ? `<i class="badge-count">${c.unread > 99 ? '99+' : c.unread}</i>` : `<small>${c.last ? timeStr(c.last.created) : ''}</small>`}</div>`;
    row.onclick = () => openConv(c.id);
    list.appendChild(row);
  }
}

/* ======================= open conversation ======================= */
async function openDm(userId) {
  try { const { conv } = await api('/convs/dm', { method: 'POST', body: { userId } }); setTab('convs'); openConv(conv.id, conv); }
  catch (e) { toast(e.message); }
}

async function openConv(id, preset) {
  try {
    const conv = preset || (await api('/convs/' + id)).conv;
    home.open = conv;
    $('detailEmpty').classList.add('hide');
    $('chatView').classList.remove('hide');
    $('lobby').classList.add('show-detail');
    renderChatHead(); renderCallBanner();
    $('dmMessages').innerHTML = '<div class="msg-empty">Carregando…</div>';
    const d = await api(`/convs/${id}/messages`);
    if (home.open?.id !== id) return;
    home.messages = d.messages; home.more = d.more;
    renderMessages(true);
    markRead();
    const c = home.convs.find((x) => x.id === id); if (c) c.unread = 0;
    renderConvs();
    if (!isPhoneLayout()) $('dmInput').focus();
  } catch (e) { toast(e.message); }
}

async function refreshOpen() {
  if (!home.open) return;
  try { home.open = (await api('/convs/' + home.open.id)).conv; renderChatHead(); renderCallBanner(); if (!$('membersModal').classList.contains('hide')) renderMembers(); } catch {}
}

function closeConv(clear = true) {
  $('lobby').classList.remove('show-detail');
  if (clear) {
    home.open = null;
    $('chatView').classList.add('hide'); $('detailEmpty').classList.remove('hide');
    renderConvs();
  }
}
$('chatBack').onclick = () => closeConv(true);

function renderChatHead() {
  const c = home.open; if (!c) return;
  $('chatTitle').textContent = c.title;
  if (c.kind === 'dm') {
    const fresh = home.friends.find((f) => f.id === c.other?.id);
    const online = fresh ? fresh.online : c.other?.online;
    $('chatSub').textContent = online ? 'Online' : 'Offline';
    $('chatAvatar').innerHTML = `${avatarHtml(c.title, c.avatar)}<i class="presence ${online ? 'on' : ''}"></i>`;
  } else {
    const on = c.members.filter((u) => u.online).length;
    $('chatSub').textContent = `${c.members.length} membros · ${on} online`;
    $('chatAvatar').innerHTML = convAvatarHtml(c).replace('class="pav', 'class="pav big');
  }
  $('chatMembers').classList.toggle('hide', c.kind !== 'group');
}

function renderCallBanner() {
  const c = home.open; if (!c) return;
  const active = !!c.call?.active && state.call?.convId !== c.id;
  $('callBanner').classList.toggle('hide', !active);
  $('callBannerCount').textContent = active ? `(${c.call.count} na chamada)` : '';
}

function msgHtml(m, prev) {
  if (!m.userId) return `<div class="msg system"><div class="bubble-txt">${escapeHtml(m.text)}</div></div>`;
  const mine = m.userId === state.auth?.user?.id;
  const group = home.open?.kind === 'group';
  const showName = !mine && group && (!prev || prev.userId !== m.userId);
  return `<div class="msg${mine ? ' mine' : ''}">
    ${showName ? `<div class="meta">${avatarHtml(m.user?.username, m.user?.avatar)}${escapeHtml(m.user?.username || '')}</div>` : ''}
    <div class="bubble-txt">${linkify(m.text)}<span class="time">${timeStr(m.created)}</span></div></div>`;
}

function renderMessages(scrollBottom) {
  const box = $('dmMessages');
  if (!home.messages.length) { box.innerHTML = '<div class="msg-empty">Nenhuma mensagem ainda. Diga oi! 👋</div>'; return; }
  let html = home.more ? '<button id="loadOlder" class="link-btn small" type="button">Carregar mensagens antigas</button>' : '';
  let lastDay = '';
  home.messages.forEach((m, i) => {
    const day = new Date(m.created).toLocaleDateString('pt-BR', { day: '2-digit', month: 'long' });
    if (day !== lastDay) { html += `<div class="day-sep"><span>${day}</span></div>`; lastDay = day; }
    html += msgHtml(m, home.messages[i - 1]);
  });
  const prevH = box.scrollHeight, prevTop = box.scrollTop;
  box.innerHTML = html;
  if (scrollBottom) box.scrollTop = box.scrollHeight;
  else box.scrollTop = box.scrollHeight - prevH + prevTop;
  $('loadOlder')?.addEventListener('click', loadOlder);
}

async function loadOlder() {
  const c = home.open; if (!c || !home.messages.length) return;
  try {
    const d = await api(`/convs/${c.id}/messages?before=${home.messages[0].id}`);
    if (home.open?.id !== c.id) return;
    home.messages = d.messages.concat(home.messages); home.more = d.more;
    renderMessages(false);
  } catch (e) { toast(e.message); }
}

function onMessage(convId, msg) {
  const mine = msg.userId === state.auth?.user?.id;
  const viewing = home.open?.id === convId && !$('lobby').classList.contains('hide') && document.visibilityState === 'visible';
  if (home.open?.id === convId) {
    if (!home.messages.some((x) => x.id === msg.id)) {
      const box = $('dmMessages');
      const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
      home.messages.push(msg);
      renderMessages(atBottom || mine);
    }
    if (viewing) markRead();
  }
  const c = home.convs.find((x) => x.id === convId);
  if (c) {
    c.last = { ...msg, name: msg.user?.username || '' }; c.lastAt = msg.created;
    if (!mine && !viewing && msg.userId) c.unread++;
    home.convs.sort((a, b) => b.lastAt - a.lastAt);
    renderConvs();
  } else loadConvs();
  if (!mine && msg.userId && !viewing) {
    sounds.message();
    const title = c ? (c.kind === 'group' ? `${msg.user.username} em ${c.title}` : msg.user.username) : msg.user.username;
    toast(`💬 ${title}: ${msg.text.slice(0, 60)}`);
    notify(title, msg.text.slice(0, 120));
  }
}

function markRead() {
  clearTimeout(home.readTimer);
  const id = home.open?.id; if (!id) return;
  home.readTimer = setTimeout(() => api(`/convs/${id}/read`, { method: 'POST' }).catch(() => {}), 400);
}

$('dmForm').onsubmit = async (e) => {
  e.preventDefault();
  const text = $('dmInput').value.trim();
  const c = home.open;
  if (!text || !c) return;
  $('dmInput').value = '';
  try {
    const { message } = await api(`/convs/${c.id}/messages`, { method: 'POST', body: { text } });
    onMessage(c.id, message);
  } catch (err) { toast(err.message); $('dmInput').value = text; }
};

/* ======================= groups ======================= */
$('newGroupBtn').onclick = async () => {
  await loadFriends();
  $('groupName').value = ''; $('groupError').classList.add('hide');
  const box = $('groupPick'); box.innerHTML = '';
  if (!home.friends.length) box.innerHTML = '<p class="muted small">Adicione amigos primeiro (aba Amigos).</p>';
  for (const u of home.friends) {
    const l = document.createElement('label'); l.className = 'pick';
    l.innerHTML = `<input type="checkbox" value="${u.id}" />${avatarHtml(u.username, u.avatar)}<span>${escapeHtml(u.username)}</span>`;
    box.appendChild(l);
  }
  $('groupModal').classList.remove('hide');
  setTimeout(() => $('groupName').focus(), 50);
};
$('groupCancel').onclick = () => $('groupModal').classList.add('hide');
$('groupCreate').onclick = async () => {
  const memberIds = [...$('groupPick').querySelectorAll('input:checked')].map((i) => Number(i.value));
  try {
    const { conv } = await api('/convs/group', { method: 'POST', body: { name: $('groupName').value, memberIds } });
    $('groupModal').classList.add('hide');
    await loadConvs(); setTab('convs'); openConv(conv.id);
  } catch (e) { $('groupError').textContent = e.message; $('groupError').classList.remove('hide'); }
};

$('chatMembers').onclick = async () => { await Promise.all([refreshOpen(), loadFriends()]); renderMembers(); $('membersModal').classList.remove('hide'); };
$('membersClose').onclick = () => $('membersModal').classList.add('hide');
$('membersModal').addEventListener('click', (e) => { if (e.target === $('membersModal')) $('membersModal').classList.add('hide'); });

function renderMembers() {
  const c = home.open; if (!c || c.kind !== 'group') return;
  const me = state.auth.user.id, owner = c.ownerId === me;
  $('membersTitle').textContent = c.title;
  $('membersCount').textContent = `(${c.members.length})`;
  $('renameRow').classList.toggle('hide', !owner);
  $('renameInput').value = c.title;
  $('deleteGroupBtn').classList.toggle('hide', !owner);
  $('membersError').classList.add('hide');
  const list = $('membersList'); list.innerHTML = '';
  for (const u of c.members) {
    const acts = [];
    if (owner && u.id !== me) acts.push({ icon: 'close', cls: 'no', title: 'Remover do grupo', run: (b) => armThen(b, () => groupCall(`/convs/${c.id}/members/${u.id}`, 'DELETE', null, `${u.username} foi removido.`)) });
    const row = personRow({ ...u, sub: (u.id === c.ownerId ? '👑 Dono · ' : '') + (u.online ? 'Online' : 'Offline') + (u.id === me ? ' · você' : '') }, acts);
    list.appendChild(row);
  }
  const addable = home.friends.filter((f) => !c.members.some((m) => m.id === f.id));
  $('addMemberWrap').classList.toggle('hide', !owner || !addable.length);
  const add = $('addMemberList'); add.innerHTML = '';
  for (const u of addable) add.appendChild(personRow(u, [{ icon: 'plus', cls: 'ok', title: 'Adicionar ao grupo', run: () => groupCall(`/convs/${c.id}/members`, 'POST', { userId: u.id }, `${u.username} entrou no grupo.`) }]));
}

async function groupCall(path, method, body, okMsg) {
  try {
    const r = await api(path, { method, body });
    if (r.conv) home.open = r.conv; else await refreshOpen();
    if (okMsg) toast(okMsg);
    renderMembers(); renderChatHead(); loadConvs();
  } catch (e) { $('membersError').textContent = e.message; $('membersError').classList.remove('hide'); }
}
$('renameBtn').onclick = () => groupCall(`/convs/${home.open.id}`, 'PATCH', { name: $('renameInput').value }, 'Nome do grupo atualizado.');
$('leaveGroupBtn').onclick = (e) => armThen(e.currentTarget, async () => {
  try { await api(`/convs/${home.open.id}/members/${state.auth.user.id}`, { method: 'DELETE' }); $('membersModal').classList.add('hide'); closeConv(); loadConvs(); toast('Você saiu do grupo.'); }
  catch (err) { toast(err.message); }
});
$('deleteGroupBtn').onclick = (e) => armThen(e.currentTarget, async () => {
  try { await api(`/convs/${home.open.id}`, { method: 'DELETE' }); $('membersModal').classList.add('hide'); closeConv(); loadConvs(); toast('Grupo apagado.'); }
  catch (err) { toast(err.message); }
});

/* ======================= calls ======================= */
async function startCall(conv) {
  try {
    const r = await api(`/convs/${conv.id}/call`, { method: 'POST' });
    enterRoom(r.room, { call: { convId: conv.id, title: conv.title, kind: conv.kind } });
  } catch (e) { toast(e.message); }
}
async function callFriend(userId) {
  try { const { conv } = await api('/convs/dm', { method: 'POST', body: { userId } }); startCall(conv); }
  catch (e) { toast(e.message); }
}
$('chatCall').onclick = () => { if (home.open) startCall(home.open); };
$('callBannerJoin').onclick = () => { if (home.open) startCall(home.open); };

function onRing(m) {
  if (state.call?.convId === m.convId) return; // already in it
  home.ring = m;
  $('ringAvatar').src = avatarSrc(m.from.avatar);
  $('ringTitle').textContent = m.kind === 'group' ? m.title : m.from.username;
  $('ringSub').textContent = m.kind === 'group' ? `${m.from.username} está chamando o grupo…` : 'está te ligando…';
  $('ringModal').classList.remove('hide');
  sounds.startRing();
  notify(m.kind === 'group' ? `Chamada em ${m.title}` : `${m.from.username} está te ligando`, 'Abra o Screen Room para atender.');
  try { navigator.vibrate?.([400, 200, 400, 200, 400]); } catch {}
}
function stopRingUI(msg) {
  sounds.stopRing();
  $('ringModal').classList.add('hide');
  if (msg && home.ring) toast(`${msg} de ${home.ring.from.username}`);
  home.ring = null;
}
$('ringAccept').onclick = () => {
  const m = home.ring; if (!m) return;
  stopRingUI();
  if (state.room && !$('app').classList.contains('hide')) leave();
  enterRoom('CALL-' + m.convId, { call: { convId: m.convId, title: m.kind === 'group' ? m.title : m.from.username, kind: m.kind } });
};
$('ringDecline').onclick = () => {
  const m = home.ring; if (!m) return;
  stopRingUI();
  api(`/convs/${m.convId}/call/decline`, { method: 'POST' }).catch(() => {});
};

// Logout also closes the live channel.
const _logoutClick = $('logoutBtn').onclick;
$('logoutBtn').onclick = async (e) => {
  try { home.live?.close(); } catch {}
  home.live = null; home.friends = []; home.convs = []; closeConv();
  return _logoutClick?.(e);
};

// app.js already showed the home screen before this file loaded: start the live parts now.
if (state.auth?.token) { connectLive(); loadFriends(); loadConvs(); }
