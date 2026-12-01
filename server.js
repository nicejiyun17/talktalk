// 톡톡 — 카카오톡 스타일 로컬 메신저 서버 (외부 패키지 없음, Node 16+)
// 실행: node server.js  →  http://localhost
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const PORT = Number(process.env.PORT) || 80;
const DATA = path.join(__dirname, 'data.json');
const PUBLIC = path.join(__dirname, 'public');
const COLORS = ['#f6a5a5', '#9fc5f8', '#b6d7a8', '#ffd966', '#d5a6bd', '#a2c4c9', '#f9cb9c', '#b4a7d6', '#93c47d', '#e06666'];

// ───────── 데이터 ─────────
let db = { users: {}, rooms: {} };
try { db = JSON.parse(fs.readFileSync(DATA, 'utf8')); } catch { /* 첫 실행 */ }
if (!db.rooms.lobby) {
  db.rooms.lobby = { id: 'lobby', name: '전체 채팅방', type: 'group', members: [], messages: [], reads: {}, createdAt: Date.now() };
}
const tokens = {};
for (const u of Object.values(db.users)) tokens[u.token] = u.id;

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFile(DATA, JSON.stringify(db), () => {}), 300);
}

// ───────── 실시간 전송 (Server-Sent Events) ─────────
const clients = new Map(); // uid -> Set<res>
function sendEvt(res, event, data) { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }
function toUser(uid, event, data) { const s = clients.get(uid); if (s) for (const r of s) sendEvt(r, event, data); }
function toRoom(room, event, data, except) { for (const m of room.members) if (m !== except) toUser(m, event, data); }
function toAll(event, data) { for (const uid of clients.keys()) toUser(uid, event, data); }
setInterval(() => { for (const s of clients.values()) for (const r of s) r.write(':\n\n'); }, 25000);

const publicUser = u => ({ id: u.id, name: u.name, status: u.status || '', color: u.color, online: clients.has(u.id), lastSeen: u.lastSeen || null });
const roomView = r => ({ id: r.id, name: r.name, type: r.type, members: r.members, reads: r.reads, createdAt: r.createdAt, messages: r.messages.slice(-300) });
const lastN = r => (r.messages.length ? r.messages[r.messages.length - 1].n : -1);

function addMessage(room, from, text, kind = 'text') {
  const msg = { n: lastN(room) + 1, id: crypto.randomUUID(), from, text, ts: Date.now(), kind };
  room.messages.push(msg);
  if (room.messages.length > 3000) room.messages.splice(0, room.messages.length - 3000);
  let reads = null;
  if (kind === 'text' && from) { room.reads[from] = msg.n; reads = { [from]: msg.n }; }
  toRoom(room, 'message', { roomId: room.id, msg, reads });
  save();
  return msg;
}
function join(room, uid) {
  if (room.members.includes(uid)) return false;
  room.members.push(uid);
  room.reads[uid] = lastN(room); // 들어오기 전 메시지는 읽은 것으로
  return true;
}
const pushRoom = room => toRoom(room, 'room', roomView(room));
const nameOf = uid => (db.users[uid] ? db.users[uid].name : '알 수 없음');

// ───────── API ─────────
const api = {
  login(b) {
    const name = String(b.name || '').trim().slice(0, 20);
    if (!name) return [400, { error: '이름을 입력하세요' }];
    let u = Object.values(db.users).find(x => x.name === name);
    if (!u) {
      u = { id: crypto.randomBytes(4).toString('hex'), name, token: crypto.randomBytes(16).toString('hex'),
        color: COLORS[Object.keys(db.users).length % COLORS.length], status: '', createdAt: Date.now() };
      db.users[u.id] = u; tokens[u.token] = u.id;
      toAll('user', publicUser(u));
    }
    const lobby = db.rooms.lobby;
    if (join(lobby, u.id)) { pushRoom(lobby); addMessage(lobby, null, `${u.name}님이 들어왔습니다.`, 'system'); }
    save();
    return [200, { token: u.token }];
  },
  me(b, uid) { return [200, { user: publicUser(db.users[uid]) }]; },

  send(b, uid) {
    const room = db.rooms[b.roomId];
    if (!room || !room.members.includes(uid)) return [403, { error: '채팅방이 없습니다' }];
    const text = String(b.text || '').slice(0, 2000);
    if (!text.trim()) return [400, { error: '빈 메시지' }];
    // 1:1 방에서 상대가 나갔다면 다시 초대
    if (room.type === 'dm') {
      let changed = false;
      for (const id of room.id.split(':').slice(1)) if (db.users[id] && join(room, id)) changed = true;
      if (changed) pushRoom(room);
    }
    return [200, { msg: addMessage(room, uid, text) }];
  },
  read(b, uid) {
    const room = db.rooms[b.roomId];
    if (!room || !room.members.includes(uid)) return [403, {}];
    const n = Math.min(Number(b.n), lastN(room));
    if (n > (room.reads[uid] ?? -1)) { room.reads[uid] = n; toRoom(room, 'read', { roomId: room.id, uid, n }); save(); }
    return [200, {}];
  },
  dm(b, uid) {
    const target = db.users[b.target] ? b.target : null;
    if (!target) return [404, { error: '사용자가 없습니다' }];
    const id = 'dm:' + [uid, target].sort().join(':');
    let room = db.rooms[id];
    if (!room) {
      room = db.rooms[id] = { id, name: null, type: 'dm', members: [], messages: [], reads: {}, createdAt: Date.now() };
      join(room, uid); if (target !== uid) join(room, target);
    } else join(room, uid);
    pushRoom(room); save();
    return [200, { roomId: id }];
  },
  group(b, uid) {
    const invite = [...new Set((b.members || []).filter(m => db.users[m] && m !== uid))];
    if (!invite.length) return [400, { error: '대화상대를 선택하세요' }];
    const id = 'g' + crypto.randomBytes(5).toString('hex');
    const room = db.rooms[id] = { id, name: String(b.name || '').trim().slice(0, 30) || null, type: 'group', members: [], messages: [], reads: {}, createdAt: Date.now() };
    join(room, uid); invite.forEach(m => join(room, m));
    pushRoom(room);
    addMessage(room, null, `${nameOf(uid)}님이 ${invite.map(nameOf).join(', ')}님을 초대했습니다.`, 'system');
    return [200, { roomId: id }];
  },
  invite(b, uid) {
    const room = db.rooms[b.roomId];
    if (!room || room.type !== 'group' || !room.members.includes(uid)) return [403, { error: '초대할 수 없습니다' }];
    const added = (b.members || []).filter(m => db.users[m] && join(room, m));
    if (!added.length) return [400, { error: '새로 초대할 사람이 없습니다' }];
    pushRoom(room);
    addMessage(room, null, `${nameOf(uid)}님이 ${added.map(nameOf).join(', ')}님을 초대했습니다.`, 'system');
    return [200, {}];
  },
  leave(b, uid) {
    const room = db.rooms[b.roomId];
    if (!room || !room.members.includes(uid)) return [404, {}];
    room.members = room.members.filter(m => m !== uid);
    delete room.reads[uid];
    toUser(uid, 'roomRemoved', { roomId: room.id });
    if (!room.members.length && room.id !== 'lobby') delete db.rooms[room.id];
    else { pushRoom(room); addMessage(room, null, `${nameOf(uid)}님이 나갔습니다.`, 'system'); }
    save();
    return [200, {}];
  },
  typing(b, uid) {
    const room = db.rooms[b.roomId];
    if (room && room.members.includes(uid)) toRoom(room, 'typing', { roomId: room.id, uid }, uid);
    return [200, {}];
  },
  profile(b, uid) {
    const u = db.users[uid];
    u.status = String(b.status || '').slice(0, 60);
    toAll('user', publicUser(u)); save();
    return [200, {}];
  },
};

// ───────── HTTP ─────────
function readBody(req) {
  return new Promise(resolve => {
    let d = '';
    req.on('data', c => { d += c; if (d.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/events') {
    const uid = tokens[url.searchParams.get('token')];
    if (!uid) { res.writeHead(401); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 2000\n\n');
    const first = !clients.has(uid);
    if (first) clients.set(uid, new Set());
    clients.get(uid).add(res);
    sendEvt(res, 'init', {
      me: uid,
      users: Object.values(db.users).map(publicUser),
      rooms: Object.values(db.rooms).filter(r => r.members.includes(uid)).map(roomView),
    });
    if (first) toAll('presence', { id: uid, online: true });
    req.on('close', () => {
      const s = clients.get(uid); if (!s) return;
      s.delete(res);
      if (!s.size) {
        clients.delete(uid);
        db.users[uid].lastSeen = Date.now(); save();
        toAll('presence', { id: uid, online: false, lastSeen: db.users[uid].lastSeen });
      }
    });
    return;
  }

  if (url.pathname.startsWith('/api/') && req.method === 'POST') {
    const name = url.pathname.slice(5);
    const fn = Object.prototype.hasOwnProperty.call(api, name) && api[name];
    if (!fn) return json(res, 404, { error: 'not found' });
    const b = await readBody(req);
    const uid = tokens[b.token];
    if (name !== 'login' && !uid) return json(res, 401, { error: '로그인이 필요합니다' });
    try { const [code, out] = fn(b, uid); return json(res, code, out); }
    catch (e) { console.error(e); return json(res, 500, { error: '서버 오류' }); }
  }

  // 정적 파일
  const file = path.normalize(path.join(PUBLIC, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname)));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  톡톡 서버 실행 중\n  ▸ 이 컴퓨터:  http://localhost:${PORT}`);
  for (const list of Object.values(os.networkInterfaces()))
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) console.log(`  ▸ 같은 와이파이: http://${a.address}:${PORT}`);
  console.log('');
});
