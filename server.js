// Сервер мультиплеера «Монета смерти», версия 3.4.
// Комнаты до 30 игроков, видимость по расстоянию, чат, общий урон по мобам и боссам,
// вызов боссов, ПВП, кланы.
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const ROOM_MAX = 30;      // игроков в одной комнате
const NEAR = 300;         // игроки дальше этого расстояния не передаются
const MAX_KEYS = 600;     // мобов и боссов с общим здоровьем в одной комнате
const CLAN_MAKE = 250, CLAN_JOIN = 200, CLAN_CAP = 10, CLAN_CAP_UP = 15, CLAN_MAX = 300;

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Монета смерти: сервер работает. Игроков: ' + wss.clients.size + ', комнат: ' + rooms.length + ', кланов: ' + clans.size);
});
const wss = new WebSocketServer({ server, maxPayload: 4096 });
const players = new Map(); // ws -> { id, uid, s, lvl, clan, tokens, tt, chatAt }
const rooms = [];          // { n, set, dealt, seen, changed, godAt, act }
const clans = new Map();   // имя в нижнем регистре -> { name, leader, cap, members: Map(uid -> {name, lvl}), kicked: Set }
const online = new Map();  // uid -> ws

const num = (v) => (typeof v === 'number' && isFinite(v) && Math.abs(v) < 1e6 ? v : 0);
const big = (v) => (typeof v === 'number' && isFinite(v) && v >= 0 && v < 1e15 ? v : 0);
const str = (v, n, d) => (typeof v === 'string' ? v.slice(0, n) : d);
const send = (c, o) => { if (c && c.readyState === 1) c.send(JSON.stringify(o)); };

function joinRoom(ws) {
  let r = rooms.find((x) => x.set.size < ROOM_MAX);
  if (!r) { r = { n: rooms.length + 1, set: new Set(), dealt: {}, seen: {}, changed: {}, godAt: 0, act: {} }; rooms.push(r); }
  r.set.add(ws);
  return r;
}
function sendRoom(r, msg, except) {
  r.set.forEach((c) => { if (c !== except && c.readyState === 1) c.send(msg); });
}

/* ---------- кланы ---------- */
const clanLvl = (c) => { let s = 0; c.members.forEach((m) => { s += m.lvl; }); return s; };
function clanView(c) {
  const members = [];
  c.members.forEach((m, u) => members.push({ u, name: m.name, lvl: m.lvl, on: online.has(u), leader: u === c.leader }));
  members.sort((a, b) => (b.leader - a.leader) || (b.on - a.on) || (b.lvl - a.lvl));
  return { n: c.name, leader: c.leader, cap: c.cap, lvl: clanLvl(c), members };
}
function clanList() {
  return [...clans.values()].map((c) => ({ n: c.name, lvl: clanLvl(c), c: c.members.size, cap: c.cap }))
    .sort((a, b) => b.lvl - a.lvl).slice(0, 30);
}
function clanState(ws, extra) {
  const p = players.get(ws);
  const c = p && p.clan ? clans.get(p.clan) : null;
  send(ws, Object.assign({ type: 'clan', mine: c ? clanView(c) : null, list: clanList() }, extra || {}));
}
function clanPush(c, extra) {
  c.members.forEach((m, u) => { const w = online.get(u); if (w) clanState(w, extra); });
}
function clanDrop(c, uid) {
  c.members.delete(uid);
  const w = online.get(uid); const p = w && players.get(w);
  if (p) p.clan = null;
  if (!c.members.size) clans.delete(c.name.toLowerCase());
  else if (uid === c.leader) c.leader = c.members.keys().next().value;
}
const clanOk = (name) => /^[\p{L}\p{N}][\p{L}\p{N} _\-]{1,12}[\p{L}\p{N}]$/u.test(name);

function clanMsg(ws, p, d) {
  const t = d.type;
  if (!p.uid) return send(ws, { type: 'clan', err: 'Подожди секунду и повтори', mine: null, list: [] });
  const mine = p.clan ? clans.get(p.clan) : null;
  if (t === 'c_get') return clanState(ws);
  if (t === 'c_create') {
    const name = str(d.name, 14, '').trim();
    if (mine) return clanState(ws, { err: 'Ты уже в клане' });
    if (p.lvl < CLAN_MAKE) return clanState(ws, { err: 'Нужен ' + CLAN_MAKE + ' уровень' });
    if (!clanOk(name)) return clanState(ws, { err: 'Имя: 3–14 символов, буквы и цифры' });
    if (clans.has(name.toLowerCase())) return clanState(ws, { err: 'Такое имя уже занято' });
    if (clans.size >= CLAN_MAX) return clanState(ws, { err: 'Слишком много кланов' });
    const c = { name, leader: p.uid, cap: CLAN_CAP, members: new Map(), kicked: new Set() };
    c.members.set(p.uid, { name: p.name, lvl: p.lvl });
    clans.set(name.toLowerCase(), c); p.clan = name.toLowerCase();
    return clanPush(c, { ok: 'Клан «' + name + '» создан' });
  }
  if (t === 'c_join') {
    const c = clans.get(str(d.name, 14, '').toLowerCase());
    if (mine) return clanState(ws, { err: 'Ты уже в клане' });
    if (!c) return clanState(ws, { err: 'Клан не найден' });
    if (p.lvl < CLAN_JOIN) return clanState(ws, { err: 'Нужен ' + CLAN_JOIN + ' уровень' });
    if (c.kicked.has(p.uid)) return clanState(ws, { err: 'Тебя выгнали из этого клана' });
    if (c.members.size >= c.cap) return clanState(ws, { err: 'В клане нет мест' });
    c.members.set(p.uid, { name: p.name, lvl: p.lvl }); p.clan = c.name.toLowerCase();
    return clanPush(c, { ok: p.name + ' вступил в клан' });
  }
  if (t === 'c_hello') {            // восстановление клана после перезапуска сервера
    const cl = d.clan && typeof d.clan === 'object' ? d.clan : null;
    if (!cl) return;
    const name = str(cl.n, 14, ''), key = name.toLowerCase();
    if (!clanOk(name)) return clanState(ws, { kicked: 1 });
    let c = clans.get(key);
    if (!c) {
      const leader = str(cl.leader, 24, p.uid);
      c = { name, leader, cap: cl.cap === CLAN_CAP_UP && leader === p.uid ? CLAN_CAP_UP : CLAN_CAP, members: new Map(), kicked: new Set() };
      clans.set(key, c);
    }
    if (c.kicked.has(p.uid)) return clanState(ws, { kicked: 1 });
    if (!c.members.has(p.uid)) {
      if (c.members.size >= c.cap) return clanState(ws, { kicked: 1 });
      if (str(cl.leader, 24, '') !== c.leader) return clanState(ws, { kicked: 1 });
      c.members.set(p.uid, { name: p.name, lvl: p.lvl });
    }
    if (p.uid === c.leader && cl.cap === CLAN_CAP_UP) c.cap = CLAN_CAP_UP;
    p.clan = key;
    return clanPush(c);
  }
  if (!mine) return clanState(ws);
  const lead = mine.leader === p.uid;
  if (t === 'c_who') {              // игроки комнаты без клана, для приглашения
    if (!lead) return;
    const r = rooms.find((x) => x.set.has(ws)), out = [];
    if (r) r.set.forEach((c) => { const q = players.get(c); if (q && q.uid && q.uid !== p.uid && !q.clan) out.push({ u: q.uid, name: q.name, lvl: q.lvl }); });
    return send(ws, { type: 'cwho', list: out.slice(0, 30) });
  }
  if (t === 'c_leave') {
    if (lead && mine.members.size > 1) return clanState(ws, { err: 'Лидер не может уйти. Распусти клан или выгони участников' });
    clanDrop(mine, p.uid); clanState(ws, { ok: 'Ты вышел из клана' }); if (clans.has(mine.name.toLowerCase())) clanPush(mine);
  } else if (t === 'c_disband') {
    if (!lead) return clanState(ws, { err: 'Только лидер' });
    const ms = [...mine.members.keys()];
    clans.delete(mine.name.toLowerCase());
    ms.forEach((u) => { const w = online.get(u), q = w && players.get(w); if (q) { q.clan = null; clanState(w, { ok: 'Клан распущен' }); } });
  } else if (t === 'c_kick') {
    const u = str(d.u, 24, '');
    if (!lead) return clanState(ws, { err: 'Только лидер' });
    if (u === p.uid || !mine.members.has(u)) return;
    mine.kicked.add(u); const w = online.get(u); clanDrop(mine, u);
    if (w) clanState(w, { kicked: 1 });
    clanPush(mine);
  } else if (t === 'c_inv') {
    const u = str(d.u, 24, '');
    if (!lead) return clanState(ws, { err: 'Только лидер' });
    const w = online.get(u);
    if (!w) return clanState(ws, { err: 'Игрок не в сети' });
    if (mine.members.size >= mine.cap) return clanState(ws, { err: 'В клане нет мест' });
    mine.kicked.delete(u);
    send(w, { type: 'cinv', n: mine.name, from: p.name });
    clanState(ws, { ok: 'Приглашение отправлено' });
  } else if (t === 'c_up') {
    if (!lead) return clanState(ws, { err: 'Только лидер' });
    mine.cap = CLAN_CAP_UP; clanPush(mine, { ok: 'В клане теперь ' + CLAN_CAP_UP + ' мест' });
  } else if (t === 'c_chat') {
    if (Date.now() - p.chatAt < 800) return;
    const text = str(d.text, 80, '').replace(/[\u0000-\u001f]/g, ' ').trim();
    if (!text) return;
    p.chatAt = Date.now();
    mine.members.forEach((m, u) => send(online.get(u), { type: 'cchat', name: p.name, text }));
  }
}

wss.on('connection', (ws) => {
  const id = crypto.randomBytes(4).toString('hex');
  const room = joinRoom(ws);
  const p = { id, uid: '', s: null, name: 'Игрок', lvl: 1, clan: null, tokens: 40, tt: Date.now(), chatAt: 0 };
  players.set(ws, p);
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  send(ws, { type: 'welcome', id, room: room.n, count: room.set.size });
  send(ws, { type: 'bosses', b: room.dealt });
  // новичок сразу получает активные вызовы боссов этой комнаты
  Object.keys(room.act).forEach((k) => send(ws, room.act[k].msg));

  ws.on('message', (raw) => {
    const now = Date.now();
    p.tokens = Math.min(40, p.tokens + (now - p.tt) / 25); p.tt = now;   // до 40 сообщений в секунду
    if (p.tokens < 1) return;
    p.tokens -= 1;
    let d;
    try { d = JSON.parse(raw.toString()); } catch (e) { return; }
    if (!d || typeof d !== 'object') return;

    if (d.type === 'state') {
      const ex = d.ex && typeof d.ex === 'object' ? d.ex : null;
      p.name = str(d.name, 16, 'Игрок');
      if (ex) {
        const uid = str(ex.id, 24, '').replace(/[^\w-]/g, '');
        if (uid && uid !== p.uid) {
          if (p.uid && online.get(p.uid) === ws) online.delete(p.uid);
          p.uid = uid; online.set(uid, ws);
        }
        p.lvl = big(ex.l) || 1;
        if (p.clan) { const c = clans.get(p.clan), m = c && c.members.get(p.uid); if (m) { m.lvl = p.lvl; m.name = p.name; } }
      }
      p.s = {
        name: p.name,
        x: num(d.x), y: num(d.y), z: num(d.z), ry: num(d.ry),
        hair: str(d.hair, 9, '#222222'), shirt: str(d.shirt, 9, '#c33333'), pants: str(d.pants, 9, '#333333'),
        sea: typeof d.sea === 'number' ? d.sea : 1,
        ex: ex ? {
          a: str(ex.a, 16, ''), r: str(ex.r, 12, ''),
          t: typeof ex.t === 'number' ? Math.max(-1, Math.min(200, ex.t | 0)) : -1,
          p: Array.isArray(ex.p) ? ex.p.slice(0, 3).map((q) => str(q, 8, '')) : [],
          s: Math.min(6, Math.max(0.3, num(ex.s) || 1)), u: str(ex.u, 10, ''),
          l: p.lvl, tt: str(ex.tt, 24, ''), pv: ex.pv ? 1 : 0, id: p.uid
        } : null
      };
    } else if (d.type === 'chat') {
      if (now - p.chatAt < 1200) return;
      const text = str(d.text, 80, '').replace(/[\u0000-\u001f]/g, ' ').trim();
      if (!text) return;
      p.chatAt = now;
      sendRoom(room, JSON.stringify({ type: 'chat', id, name: p.name, text }));
    } else if (d.type === 'dmg') {
      const k = str(d.k, 40, '');
      const dm = typeof d.d === 'number' && isFinite(d.d) && d.d > 0 ? Math.min(d.d, 5e7) : 0;
      if (!k || !dm) return;
      if (!(k in room.dealt) && Object.keys(room.dealt).length >= MAX_KEYS) return;
      room.dealt[k] = (room.dealt[k] || 0) + dm;
      room.seen[k] = now;
      room.changed[k] = room.dealt[k];
    } else if (d.type === 'mkill') {
      const k = str(d.k, 40, '');
      if (!k) return;
      delete room.dealt[k]; delete room.seen[k]; delete room.act[k];
      room.changed[k] = 0;
      sendRoom(room, JSON.stringify({ type: 'mkill', k }), ws);
    } else if (d.type === 'summon') {
      if (d.k !== 'god' || now - room.godAt < 600000) return;   // Бога можно звать раз в 10 минут
      room.godAt = now;
      const msg = { type: 'summon', k: 'god', id, sid: big(d.sid), x: num(d.x), z: num(d.z) };
      room.act['god:' + msg.sid] = { at: now, msg };
      sendRoom(room, JSON.stringify(msg), ws);
    } else if (d.type === 'adm') {
      if (!ADMIN_KEY || d.key !== ADMIN_KEY) return send(ws, { type: 'err', e: 'key' });   // только с ключом админа
      const msg = {
        type: 'adm', id, cmd: str(d.cmd, 12, ''), k: str(d.k, 12, ''), v: str(d.v, 8, ''),
        t: num(d.t), x: num(d.x), z: num(d.z), f: num(d.f), sid: big(d.sid)
      };
      if (msg.cmd === 'boss' && msg.sid) room.act[msg.k + ':' + msg.sid] = { at: now, msg };
      sendRoom(room, JSON.stringify(msg), ws);
    } else if (d.type === 'list') {
      if (!ADMIN_KEY || d.key !== ADMIN_KEY) return send(ws, { type: 'err', e: 'key' });   // список игроков только для админа
      const list = [];
      room.set.forEach((c) => { const q = players.get(c); if (q && q.s) list.push({ id: q.id, name: q.name, x: Math.round(q.s.x), z: Math.round(q.s.z), sea: q.s.sea, me: c === ws }); });
      send(ws, { type: 'list', room: room.n, total: wss.clients.size, rooms: rooms.map((r) => ({ n: r.n, c: r.set.size })), players: list });
    } else if (d.type === 'pvph' || d.type === 'pvpk') {
      const to = str(d.to, 12, '');
      let tw = null;
      room.set.forEach((c) => { const q = players.get(c); if (q && q.id === to) tw = c; });
      if (!tw) return;
      if (d.type === 'pvph') send(tw, { type: 'pvph', from: id, name: p.name, d: Math.min(big(d.d), 1e12), w: d.w ? 1 : 0 });
      else send(tw, { type: 'pvpk', from: id, name: p.name });
    } else if (typeof d.type === 'string' && d.type.slice(0, 2) === 'c_') {
      clanMsg(ws, p, d);
    }
  });

  const leave = () => {
    players.delete(ws);
    room.set.delete(ws);
    if (p.uid && online.get(p.uid) === ws) {
      online.delete(p.uid);
      const c = p.clan && clans.get(p.clan);
      if (c) clanPush(c);                              // участники видят, что игрок вышел
    }
    if (!room.set.size) { room.dealt = {}; room.seen = {}; room.changed = {}; room.act = {}; }
  };
  ws.on('close', leave);
  ws.on('error', leave);
});

// игроки рядом: 10 раз в секунду
setInterval(() => {
  rooms.forEach((r) => {
    if (!r.set.size) return;
    const list = [];
    r.set.forEach((c) => { const p = players.get(c); if (p && p.s) list.push(Object.assign({ id: p.id }, p.s)); });
    r.set.forEach((c) => {
      if (c.readyState !== 1) return;
      const me = players.get(c);
      const mine = me && me.s;
      const near = mine ? list.filter((o) => o.id === me.id || Math.hypot(o.x - mine.x, o.z - mine.z) < NEAR) : list.slice(0, 20);
      c.send(JSON.stringify({ type: 'players', players: near, n: r.set.size, t: wss.clients.size }));
    });
  });
}, 100);

// общий урон по мобам и боссам: 5 раз в секунду, если что-то изменилось
setInterval(() => {
  const now = Date.now();
  rooms.forEach((r) => {
    Object.keys(r.seen).forEach((k) => { if (now - r.seen[k] > 40 * 60000) { delete r.seen[k]; delete r.dealt[k]; r.changed[k] = 0; } });
    Object.keys(r.act).forEach((k) => { if (now - r.act[k].at > 40 * 60000) delete r.act[k]; });
    if (r.set.size && Object.keys(r.changed).length) { sendRoom(r, JSON.stringify({ type: 'bosses', b: r.changed })); r.changed = {}; }
  });
}, 200);

// отключаем «мёртвые» соединения
setInterval(() => {
  wss.clients.forEach((c) => {
    if (!c.alive) { return c.terminate(); }
    c.alive = false;
    try { c.ping(); } catch (e) {}
  });
}, 30000);

server.listen(PORT, () => console.log('Сервер запущен на порту ' + PORT));
