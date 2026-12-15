// Friends, direct messages, groups and calls.
// A call is just a hidden room named "CALL-<conversation id>" that only members can join;
// it reuses all the WebRTC room machinery (voice + screen share + room chat).
const MSG_MAX = 2000;
const GROUP_MAX = 25;
const RING_MS = 35_000;

module.exports = function setupSocial({ app, db, requireUser, asyncRoute, liveRooms }) {
  const sockets = new Map(); // userId -> Set<ws>  (the "/live" connection of each open app)
  const calls = new Map();   // convId -> { convId, kind, title, from, ringing:Set<userId>, timer, startedAt }
  const msgTimes = new Map(); // userId -> [timestamps] (flood protection)

  const send = (ws, m) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };
  const push = (ids, msg) => { for (const id of ids) for (const ws of sockets.get(Number(id)) || []) send(ws, msg); };
  const isOnline = (id) => (sockets.get(Number(id))?.size || 0) > 0;
  const bad = (res, code, error) => res.status(code).json({ error });
  const callCode = (convId) => 'CALL-' + convId;

  async function acceptedFriendIds(userId) {
    return (await db.listFriendships(userId)).filter((f) => f.status === 'accepted').map((f) => f.otherId);
  }
  async function areFriends(a, b) {
    const f = await db.getFriendship(a, b);
    return !!f && f.status === 'accepted';
  }
  function callCount(convId) {
    const r = liveRooms.get(callCode(convId));
    return r ? [...r.peers.values()].filter((p) => !p.companion).length : 0;
  }

  // ---------------------------------------------------------------- live socket
  function handleLive(ws) {
    ws._alive = true;
    ws.on('pong', () => { ws._alive = true; });
    ws.on('message', async (raw) => {
      let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.type === 'ping') return send(ws, { type: 'pong' });
      if (m.type === 'hello' && !ws._uid) {
        const user = await db.getSessionUser(String(m.auth || '')).catch(() => null);
        if (!user) return send(ws, { type: 'error', code: 'AUTH_REQUIRED' });
        ws._uid = user.id;
        const set = sockets.get(user.id) || new Set();
        const wasOnline = set.size > 0;
        set.add(ws); sockets.set(user.id, set);
        send(ws, { type: 'ready' });
        if (!wasOnline) push(await acceptedFriendIds(user.id), { type: 'presence', userId: user.id, online: true });
        for (const c of calls.values()) if (c.ringing.has(user.id)) send(ws, ringMsg(c));
      }
    });
    const bye = async () => {
      const uid = ws._uid; if (!uid) return;
      ws._uid = null;
      const set = sockets.get(uid); if (!set) return;
      set.delete(ws);
      if (!set.size) {
        sockets.delete(uid);
        push(await acceptedFriendIds(uid).catch(() => []), { type: 'presence', userId: uid, online: false });
      }
    };
    ws.on('close', bye);
    ws.on('error', bye);
  }

  // ---------------------------------------------------------------- views
  async function convView(c, meId, usersById, memberIds) {
    const members = memberIds.map((id) => usersById.get(id)).filter(Boolean)
      .map((u) => ({ ...u, online: isOnline(u.id) }));
    const v = {
      id: c.id, kind: c.kind, ownerId: c.ownerId, lastAt: c.lastAt,
      unread: c.unread || 0, last: c.last || null, members,
      call: { active: callCount(c.id) > 0, count: callCount(c.id) }
    };
    if (c.kind === 'dm') {
      const other = members.find((u) => u.id !== meId) || members[0];
      v.title = other?.username || 'Conversa';
      v.avatar = other?.avatar || null;
      v.other = other || null;
    } else {
      v.title = c.name || 'Grupo';
      v.avatar = null;
    }
    if (v.last) v.last.name = v.last.userId ? usersById.get(v.last.userId)?.username || '' : '';
    return v;
  }

  async function viewFor(convId, meId) {
    const c = await db.getConv(convId); if (!c) return null;
    const ids = await db.convMemberIds(convId);
    const users = new Map((await db.getUsers(ids)).map((u) => [u.id, u]));
    return convView(c, meId, users, ids);
  }

  async function memberConv(req, res, user) {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) { bad(res, 404, 'Conversa não encontrada.'); return null; }
    const c = await db.getConv(id);
    if (!c || !(await db.isMember(id, user.id))) { bad(res, 404, 'Conversa não encontrada.'); return null; }
    return c;
  }

  async function systemMessage(convId, text) {
    const msg = await db.addMessage(convId, null, text);
    push(await db.convMemberIds(convId), { type: 'message', convId, message: { ...msg, user: null } });
  }

  // ---------------------------------------------------------------- friends
  app.get('/api/friends', asyncRoute(async (req, res) => {
    const user = await requireUser(req, res); if (!user) return;
    const rows = await db.listFriendships(user.id);
    const users = new Map((await db.getUsers(rows.map((r) => r.otherId))).map((u) => [u.id, u]));
    const pick = (r) => ({ ...users.get(r.otherId), online: isOnline(r.otherId) });
    res.json({
      friends: rows.filter((r) => r.status === 'accepted').map(pick).filter((u) => u.id)
        .sort((a, b) => (b.online - a.online) || a.username.localeCompare(b.username)),
      incoming: rows.filter((r) => r.status === 'pending' && r.requester !== user.id).map(pick).filter((u) => u.id),
      outgoing: rows.filter((r) => r.status === 'pending' && r.requester === user.id).map(pick).filter((u) => u.id)
    });
  }));

  app.post('/api/friends', asyncRoute(async (req, res) => {
    const user = await requireUser(req, res); if (!user) return;
    const target = await db.findUserByName(String(req.body?.username || '').trim());
    if (!target) return bad(res, 404, 'Não existe ninguém com esse nome de usuário.');
    if (target.id === user.id) return bad(res, 400, 'Você não pode se adicionar. 😄');
    const f = await db.getFriendship(user.id, target.id);
    if (f?.status === 'accepted') return bad(res, 409, `Você e ${target.username} já são amigos.`);
    if (f?.status === 'pending' && f.requester === user.id) return bad(res, 409, 'Pedido já enviado. Aguarde a resposta.');
    if (f?.status === 'pending') {
      // They had already asked me: adding back = accepting.
      await db.setFriendship(user.id, target.id, 'accepted', f.requester);
      push([user.id, target.id], { type: 'friends-changed' });
      return res.json({ status: 'accepted', user: target });
    }
    await db.setFriendship(user.id, target.id, 'pending', user.id);
    push([target.id], { type: 'friends-changed', request: { from: user } });
    push([user.id], { type: 'friends-changed' });
    res.json({ status: 'pending', user: target });
  }));

  app.post('/api/friends/:id/accept', asyncRoute(async (req, res) => {
    const user = await requireUser(req, res); if (!user) return;
    const other = Number(req.params.id);
    const f = await db.getFriendship(user.id, other);
    if (!f || f.status !== 'pending' || f.requester === user.id) return bad(res, 404, 'Pedido não encontrado.');
    await db.setFriendship(user.id, other, 'accepted', f.requester);
    push([user.id, other], { type: 'friends-changed', accepted: { by: user } });
    res.json({ ok: true });
  }));

  // Decline a request, cancel mine, or remove a friend.
  const dropFriend = asyncRoute(async (req, res) => {
    const user = await requireUser(req, res); if (!user) return;
    const other = Number(req.params.id);
    await db.deleteFriendship(user.id, other);
    push([user.id, other], { type: 'friends-changed' });
    res.json({ ok: true });
  });
  app.post('/api/friends/:id/decline', dropFriend);
  app.delete('/api/friends/:id', dropFriend);

  // ---------------------------------------------------------------- conversations
  app.get('/api/convs', asyncRoute(async (req, res) => {
    const user = await requireUser(req, res); if (!user) return;
    const list = await db.listUserConvs(user.id);
    const ids = new Set();
    for (const c of list) { c.memberIds.forEach((i) => ids.add(i)); if (c.last?.userId) ids.add(c.last.userId); }
    const users = new Map((await db.getUsers([...ids])).map((u) => [u.id, u]));
    const out = [];
    for (const c of list) out.push(await convView(c, user.id, users, c.memberIds));
    res.json({ convs: out });
  }));

  app.post('/api/convs/dm', asyncRoute(async (req, res) => {
    const user = await requireUser(req, res); if (!user) return;
    const other = Number(req.body?.userId);
    if (!other || other === user.id) return bad(res, 400, 'Usuário inválido.');
    if (!(await areFriends(user.id, other))) return bad(res, 403, 'Vocês precisam ser amigos para conversar.');
    const key = [user.id, other].sort((a, b) => a - b).join(':');
    let c = await db.getDmByKey(key);
    if (!c) c = (await db.createConv({ kind: 'dm', dmKey: key, memberIds: [user.id, other] })) || (await db.getDmByKey(key));
    res.json({ conv: await viewFor(c.id, user.id) });
  }));

  app.post('/api/convs/group', asyncRoute(async (req, res) => {
    const user = await requireUser(req, res); if (!user) return;
    const name = String(req.body?.name || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    if (name.length < 1) return bad(res, 400, 'Dê um nome ao grupo.');
    const wanted = [...new Set((Array.isArray(req.body?.memberIds) ? req.body.memberIds : []).map(Number))].filter((x) => x && x !== user.id);
    if (wanted.length + 1 > GROUP_MAX) return bad(res, 400, `Um grupo pode ter até ${GROUP_MAX} pessoas.`);
    const friends = new Set(await acceptedFriendIds(user.id));
    if (wanted.some((id) => !friends.has(id))) return bad(res, 403, 'Só dá para adicionar amigos ao grupo.');
    const c = await db.createConv({ kind: 'group', name, ownerId: user.id, memberIds: [user.id, ...wanted] });
    await systemMessage(c.id, `${user.username} criou o grupo "${name}"`);
    push([user.id, ...wanted], { type: 'convs-changed' });
    res.json({ conv: await viewFor(c.id, user.id) });
  }));

  app.get('/api/convs/:id', asyncRoute(async (req, res) => {
    const user = await requireUser(req, res); if (!user) return;
    const c = await memberConv(req, res, user); if (!c) return;
    res.json({ conv: await viewFor(c.id, user.id) });
  }));

  app.get('/api/convs/:id/messages', asyncRoute(async (req, res) => {
    const user = await requireUser(req, res); if (!user) return;
    const c = await memberConv(req, res, user); if (!c) return;
    const before = Number(req.query.before) || null;
    const msgs = await db.getMessages(c.id, before, 60);
    const users = new Map((await db.getUsers(msgs.map((m) => m.userId).filter(Boolean))).map((u) => [u.id, u]));
    res.json({ messages: msgs.map((m) => ({ ...m, user: m.userId ? users.get(m.userId) || null : null })), more: msgs.length === 60 });
  }));

  app.post('/api/convs/:id/messages', asyncRoute(async (req, res) => {
    const user = await requireUser(req, res); if (!user) return;
    const c = await memberConv(req, res, user); if (!c) return;
    const text = String(req.body?.text || '').replace(/\s+$/g, '').slice(0, MSG_MAX);
    if (!text.trim()) return bad(res, 400, 'Mensagem vazia.');
    if (c.kind === 'dm') {
      const other = (await db.convMemberIds(c.id)).find((id) => id !== user.id);
      if (other && !(await areFriends(user.id, other))) return bad(res, 403, 'Vocês não são mais amigos.');
    }
    const now = Date.now();
    const times = (msgTimes.get(user.id) || []).filter((t) => now - t < 10_000);
    if (times.length >= 12) return bad(res, 429, 'Calma! Muitas mensagens seguidas.');
    times.push(now); msgTimes.set(user.id, times);
    const msg = await db.addMessage(c.id, user.id, text);
    push(await db.convMemberIds(c.id), { type: 'message', convId: c.id, message: { ...msg, user } });
    res.json({ message: { ...msg, user } });
  }));

  app.post('/api/convs/:id/read', asyncRoute(async (req, res) => {
    const user = await requireUser(req, res); if (!user) return;
    const c = await memberConv(req, res, user); if (!c) return;
    await db.markRead(c.id, user.id);
    res.json({ ok: true });
  }));

  app.patch('/api/convs/:id', asyncRoute(async (req, res) => {
    const user = await requireUser(req, res); if (!user) return;
    const c = await memberConv(req, res, user); if (!c) return;
    if (c.kind !== 'group') return bad(res, 400, 'Só grupos têm nome.');
    if (c.ownerId !== user.id) return bad(res, 403, 'Só o dono do grupo pode mudar o nome.');
    const name = String(req.body?.name || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    if (!name) return bad(res, 400, 'Dê um nome ao grupo.');
    await db.updateConv(c.id, { name });
    await systemMessage(c.id, `${user.username} renomeou o grupo para "${name}"`);
    push(await db.convMemberIds(c.id), { type: 'convs-changed', convId: c.id });
    res.json({ conv: await viewFor(c.id, user.id) });
  }));

  app.post('/api/convs/:id/members', asyncRoute(async (req, res) => {
    const user = await requireUser(req, res); if (!user) return;
    const c = await memberConv(req, res, user); if (!c) return;
    if (c.kind !== 'group') return bad(res, 400, 'Só dá para adicionar pessoas em grupos.');
    if (c.ownerId !== user.id) return bad(res, 403, 'Só o dono do grupo pode adicionar pessoas.');
    const target = Number(req.body?.userId);
    if (!(await areFriends(user.id, target))) return bad(res, 403, 'Só dá para adicionar amigos ao grupo.');
    const ids = await db.convMemberIds(c.id);
    if (ids.includes(target)) return bad(res, 409, 'Essa pessoa já está no grupo.');
    if (ids.length >= GROUP_MAX) return bad(res, 400, `Um grupo pode ter até ${GROUP_MAX} pessoas.`);
    await db.addMember(c.id, target);
    const [t] = await db.getUsers([target]);
    await systemMessage(c.id, `${user.username} adicionou ${t?.username || 'alguém'}`);
    push([...ids, target], { type: 'convs-changed', convId: c.id });
    res.json({ conv: await viewFor(c.id, user.id) });
  }));

  app.delete('/api/convs/:id/members/:userId', asyncRoute(async (req, res) => {
    const user = await requireUser(req, res); if (!user) return;
    const c = await memberConv(req, res, user); if (!c) return;
    if (c.kind !== 'group') return bad(res, 400, 'Não dá para sair de uma conversa privada.');
    const target = Number(req.params.userId);
    const leaving = target === user.id;
    if (!leaving && c.ownerId !== user.id) return bad(res, 403, 'Só o dono do grupo pode remover pessoas.');
    const ids = await db.convMemberIds(c.id);
    if (!ids.includes(target)) return bad(res, 404, 'Essa pessoa não está no grupo.');
    await db.removeMember(c.id, target);
    const remaining = ids.filter((id) => id !== target);
    push([target], { type: 'conv-removed', convId: c.id, reason: leaving ? 'left' : 'removed' });
    kickFromCall(c.id, target);
    if (!remaining.length) { await db.deleteConv(c.id); return res.json({ ok: true, deleted: true }); }
    const [t] = await db.getUsers([target]);
    if (c.ownerId === target) {
      await db.updateConv(c.id, { ownerId: remaining[0] });
      const [o] = await db.getUsers([remaining[0]]);
      await systemMessage(c.id, `${t?.username} saiu. Agora ${o?.username} é o dono do grupo.`);
    } else {
      await systemMessage(c.id, leaving ? `${t?.username} saiu do grupo` : `${user.username} removeu ${t?.username}`);
    }
    push(remaining, { type: 'convs-changed', convId: c.id });
    res.json({ ok: true });
  }));

  app.delete('/api/convs/:id', asyncRoute(async (req, res) => {
    const user = await requireUser(req, res); if (!user) return;
    const c = await memberConv(req, res, user); if (!c) return;
    if (c.kind !== 'group' || c.ownerId !== user.id) return bad(res, 403, 'Só o dono pode apagar o grupo.');
    const ids = await db.convMemberIds(c.id);
    await db.deleteConv(c.id);
    for (const id of ids) kickFromCall(c.id, id);
    push(ids, { type: 'conv-removed', convId: c.id, reason: 'deleted' });
    res.json({ ok: true });
  }));

  // ---------------------------------------------------------------- calls
  function ringMsg(c) {
    return { type: 'call-ring', convId: c.convId, kind: c.kind, title: c.title, from: c.from };
  }

  async function pushCallState(convId) {
    const ids = await db.convMemberIds(convId).catch(() => []);
    push(ids, { type: 'call-state', convId, active: callCount(convId) > 0, count: callCount(convId) });
  }

  app.post('/api/convs/:id/call', asyncRoute(async (req, res) => {
    const user = await requireUser(req, res); if (!user) return;
    const c = await memberConv(req, res, user); if (!c) return;
    const ids = await db.convMemberIds(c.id);
    if (c.kind === 'dm') {
      const other = ids.find((id) => id !== user.id);
      if (!(await areFriends(user.id, other))) return bad(res, 403, 'Vocês não são mais amigos.');
    }
    const room = callCode(c.id);
    if (callCount(c.id) > 0 || calls.has(c.id)) return res.json({ room, ringing: false });
    const others = ids.filter((id) => id !== user.id);
    const call = {
      convId: c.id, kind: c.kind, title: c.kind === 'group' ? (c.name || 'Grupo') : user.username,
      from: user, ringing: new Set(others), startedAt: Date.now(), timer: null
    };
    call.timer = setTimeout(() => {
      const still = [...call.ringing];
      call.ringing.clear();
      push(still, { type: 'call-cancel', convId: c.id, reason: 'timeout' });
      if (c.kind === 'dm' && still.length) push([user.id], { type: 'call-declined', convId: c.id, reason: 'timeout' });
      if (callCount(c.id) === 0) calls.delete(c.id);
    }, RING_MS);
    calls.set(c.id, call);
    push(others, ringMsg(call));
    systemMessage(c.id, `📞 ${user.username} iniciou uma chamada`).catch(() => {});
    res.json({ room, ringing: true });
  }));

  app.post('/api/convs/:id/call/decline', asyncRoute(async (req, res) => {
    const user = await requireUser(req, res); if (!user) return;
    const c = await memberConv(req, res, user); if (!c) return;
    const call = calls.get(c.id);
    if (call) {
      call.ringing.delete(user.id);
      if (c.kind === 'dm') push([call.from.id], { type: 'call-declined', convId: c.id, by: user, reason: 'declined' });
    }
    push([user.id], { type: 'call-cancel', convId: c.id, reason: 'declined' });
    res.json({ ok: true });
  }));

  function kickFromCall(convId, userId) {
    const r = liveRooms.get(callCode(convId)); if (!r) return;
    for (const [, p] of r.peers) {
      if (p.userId === userId) send(p.ws, { type: 'room-closed', message: 'Você não faz mais parte desta conversa.' });
    }
  }

  // Hooks called by the room server
  return {
    handleLive,
    isOnline,
    pushToUsers: push,
    async notifyFriends(userId, msg) { push(await acceptedFriendIds(userId), msg); },
    isCallRoom: (code) => /^CALL-\d+$/.test(code),
    async canJoinCall(code, user) {
      const convId = Number(code.slice(5));
      const c = await db.getConv(convId);
      if (!c || !(await db.isMember(convId, user.id))) return false;
      if (c.kind === 'dm') {
        const other = (await db.convMemberIds(convId)).find((id) => id !== user.id);
        if (other && !(await areFriends(user.id, other))) return false;
      }
      return true;
    },
    async callTitle(code, user) {
      const convId = Number(code.slice(5));
      const v = await viewFor(convId, user.id);
      return v ? { convId, title: v.title, kind: v.kind } : null;
    },
    onCallJoin(code, userId) {
      const convId = Number(code.slice(5));
      const call = calls.get(convId);
      if (call && call.ringing.delete(userId)) push([userId], { type: 'call-cancel', convId, reason: 'answered' });
      pushCallState(convId);
    },
    onCallLeave(code) {
      const convId = Number(code.slice(5));
      if (callCount(convId) > 0) { pushCallState(convId); return; }
      const call = calls.get(convId);
      if (call) {
        clearTimeout(call.timer);
        push([...call.ringing], { type: 'call-cancel', convId, reason: 'ended' });
        calls.delete(convId);
        const mins = Math.max(1, Math.round((Date.now() - call.startedAt) / 60000));
        systemMessage(convId, `📞 Chamada encerrada (${mins} min)`).catch(() => {});
      }
      pushCallState(convId);
    },
    liveClients: () => [...sockets.values()].flatMap((s) => [...s])
  };
};
