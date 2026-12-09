// Stockjack server: static files + WebSocket rooms. Run: node server.mjs (PORT env, default 8820)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import * as G from './server/game.mjs';
import { initChain } from './server/chain.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const PORT = +process.env.PORT || 8820;
const rooms = new Map(); // code -> { room, socks:Set }
const CHAIN = await initChain({ dir: path.dirname(ROOT) }).catch(e => { console.log('chain: off (' + e.message + ')'); return null; });
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.webp': 'image/webp', '.ico': 'image/x-icon' };

const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode() { let c; do { c = Array.from({ length: 4 }, () => LETTERS[crypto.randomInt(LETTERS.length)]).join(''); } while (rooms.has(c)); return c; }
const uid = () => crypto.randomBytes(9).toString('base64url');

// G.view plus claim receipts (kept outside the pure game core)
function viewOf(room) {
  const v = G.view(room);
  if (room.claims) for (const p of v.players) { const c = room.claims[p.id]; if (c) p.claim = c; }
  return v;
}
function broadcast(entry) {
  const v = JSON.stringify({ t: 'state', s: viewOf(entry.room) });
  for (const ws of entry.socks) if (ws.readyState === 1) ws.send(v);
}

function json(res, code, obj) { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); }

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  // API
  if (u.pathname.startsWith('/api/room/')) {
    const code = u.pathname.split('/')[3]?.toUpperCase();
    const e = rooms.get(code);
    return e ? json(res, 200, { ok: true, code, phase: e.room.phase, players: e.room.players.length }) : json(res, 404, { ok: false, err: 'No room with that code' });
  }
  if (u.pathname === '/api/claim') return apiClaim(req, res);
  if (u.pathname === '/api/health') return json(res, 200, { ok: true, rooms: rooms.size });
  // pretty join links: /j/CODE -> phone
  let p = u.pathname;
  if (/^\/j\/[A-Za-z0-9]{4}$/.test(p)) { res.writeHead(302, { location: '/phone.html?code=' + p.slice(3).toUpperCase() }); return res.end(); }
  if (p === '/') p = '/index.html';
  const f = path.join(ROOT, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
  if (!f.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
  fs.readFile(f, (err, buf) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(buf);
  });
});

const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', (ws, req) => {
  const q = new URL(req.url, 'http://x').searchParams;
  const role = q.get('role');
  let entry, pid;
  const send = o => ws.readyState === 1 && ws.send(JSON.stringify(o));

  if (role === 'tv') {
    const want = (q.get('code') || '').toUpperCase();
    entry = rooms.get(want);
    if (!entry) { const code = newCode(); entry = { room: G.createRoom(code), socks: new Set(), tvs: 0 }; rooms.set(code, entry); }
    entry.tvs++; ws.isTv = true;
    entry.socks.add(ws);
    send({ t: 'hello', role: 'tv', code: entry.room.code });
    broadcast(entry);
  } else if (role === 'phone') {
    let code = (q.get('code') || '').toUpperCase();
    entry = rooms.get(code);
    if (!entry && q.get('create') === '1') { code = newCode(); entry = { room: G.createRoom(code), socks: new Set(), tvs: 0 }; rooms.set(code, entry); entry.creating = true; }
    if (!entry) { send({ t: 'error', err: 'No room with that code', fatal: true }); return ws.close(); }
    pid = q.get('pid');
    let p = pid && entry.room.players.find(x => x.id === pid);
    if (p) { p.connected = true; }
    else {
      if (entry.room.phase !== 'lobby') { send({ t: 'error', err: 'This game already started. Ask the host for the next round.', fatal: true }); return ws.close(); }
      pid = uid();
      const r = G.addPlayer(entry.room, { id: pid, name: q.get('name'), us: q.get('us') === '1' });
      if (r.err) { send({ t: 'error', err: r.err, fatal: true }); return ws.close(); }
      if (entry.creating) { entry.room.hostPid = pid; entry.room.host.name = r.player.name; entry.creating = false; }
    }
    ws.pid = pid;
    entry.socks.add(ws);
    send({ t: 'hello', role: 'phone', code, pid });
    broadcast(entry);
  } else { ws.close(); return; }

  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const room = entry.room; const now = Date.now(); let r = { ok: true };
    const isHost = ws.isTv || (pid && pid === room.hostPid);
    if (isHost && ['addBot', 'fillBots', 'kick', 'start', 'host', 'fund', 'speed', 'again'].includes(m.t)) {
      if (m.t === 'addBot') r = G.addBot(room, now);
      else if (m.t === 'fillBots') { while (room.players.length < (m.n || 8) && !r.err) r = G.addBot(room, now); }
      else if (m.t === 'kick') G.removePlayer(room, m.pid);
      else if (m.t === 'start') { r = G.start(room, now); if (r.ok && CHAIN && CHAIN.isReady()) { try { CHAIN.fundRoom(room, () => broadcast(entry)); } catch (e) { console.log('chain: fund error', e.message); } } }
      else if (m.t === 'host') { Object.assign(room.host, { name: String(m.name || room.host.name).slice(0, 20), perGift: Math.max(1, Math.min(100, +m.perGift || room.host.perGift)) }); }
      else if (m.t === 'fund') { room.host.funded = true; room.host.tx = m.tx || null; }
      else if (m.t === 'speed') room.botDelay = Math.max(300, +m.ms || 2600);
      else if (m.t === 'again') { const old = room; const fresh = G.createRoom(old.code); fresh.host = { ...old.host, funded: false, tx: null, fundTx: null, chain: G.createRoom('x').host.chain }; for (const p of old.players.filter(p => p.bot || p.connected || p.id === old.hostPid)) G.addPlayer(fresh, p); fresh.hostPid = old.hostPid; entry.room = fresh; }
    } else if (!ws.isTv) {
      if (m.t === 'unwrap' || m.t === 'steal') r = G.act(room, pid, { type: m.t, gift: m.gift }, now);
      else if (m.t === 'emote') { room.events.push({ id: ++room.evId, type: 'emote', pid, e: String(m.e).slice(0, 8) }); }
      else if (m.t === 'leave') { G.removePlayer(room, pid); }
    }
    if (r && r.err) send({ t: 'error', err: r.err });
    broadcast(entry);
  });

  ws.on('close', () => {
    entry.socks.delete(ws);
    if (ws.isTv) entry.tvs--;
    else if (pid) { const p = entry.room.players.find(x => x.id === pid); if (p) { if (entry.room.phase === 'lobby' && pid !== entry.room.hostPid) G.removePlayer(entry.room, pid); else p.connected = false; } }
    broadcast(entry);
  });
});

// POST /api/claim {code, pid, address}: gasless claim to the player's wallet (chain mode only)
const claimHits = new Map(); // ip -> [timestamps]
function readBody(req, max = 4096) {
  return new Promise((resolve, reject) => { let b = ''; req.on('data', c => { b += c; if (b.length > max) { reject(new Error('too big')); req.destroy(); } }); req.on('end', () => resolve(b)); req.on('error', reject); });
}
async function apiClaim(req, res) {
  if (req.method !== 'POST') return json(res, 405, { ok: false, err: 'Use POST' });
  const ip = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();
  const now = Date.now(); const hits = (claimHits.get(ip) || []).filter(t => now - t < 60e3); hits.push(now); claimHits.set(ip, hits);
  if (hits.length > 12) return json(res, 429, { ok: false, err: 'Too many tries. Wait a minute.' });
  let body; try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { ok: false, err: 'Bad request' }); }
  const e = rooms.get(String(body.code || '').toUpperCase());
  if (!e) return json(res, 404, { ok: false, err: 'No room with that code' });
  const room = e.room;
  if (room.phase !== 'end') return json(res, 409, { ok: false, err: 'The game is not over yet' });
  const p = room.players.find(x => x.id === body.pid && !x.bot);
  if (!p) return json(res, 404, { ok: false, err: 'Player not found' });
  if (p.us) return json(res, 403, { ok: false, err: 'Claims are not available to US persons' });
  const giftIdx = room.gifts.findIndex(g => g.owner === p.id);
  if (giftIdx < 0) return json(res, 409, { ok: false, err: 'You do not hold a gift' });
  if (!CHAIN || !CHAIN.isFunding(room)) return json(res, 409, { ok: false, err: 'This game is not on chain. Use the demo claim.', demo: true });
  if (!CHAIN.isAddress(body.address)) return json(res, 400, { ok: false, err: 'That does not look like a wallet address' });
  room.claims ||= {};
  const prev = room.claims[p.id];
  if (prev) return json(res, 409, { ok: false, err: prev.status === 'pending' ? 'Your claim is already on its way' : 'Already claimed', claim: prev });
  const c = room.claims[p.id] = { status: 'pending', to: body.address };
  broadcast(e);
  try {
    const r = await CHAIN.claim(room, giftIdx, body.address);
    Object.assign(c, { status: 'done', to: r.to, tx: r.tx, url: r.url, symbol: r.symbol, amount: r.amount });
    broadcast(e);
    return json(res, 200, { ok: true, tx: r.tx, url: r.url, to: r.to, symbol: r.symbol, amount: r.amount });
  } catch (err) {
    if (room.claims[p.id] === c) delete room.claims[p.id];
    broadcast(e);
    const msg = /already claimed|AlreadyClaimed/i.test(String(err.message)) ? 'Already claimed' : err.shortMessage ? 'The claim transaction failed. Try again.' : err.message;
    console.log('claim failed', room.code, p.id, err.shortMessage || err.message);
    return json(res, 502, { ok: false, err: msg });
  }
}

// game clock: bots + turn timeouts; GC idle rooms
setInterval(() => {
  const now = Date.now();
  for (const [code, e] of rooms) {
    if (G.tick(e.room, now)) broadcast(e);
    if (e.socks.size === 0 && now - (e.idleSince ||= now) > 30 * 60e3) rooms.delete(code);
    if (e.socks.size) e.idleSince = 0;
  }
}, 250);
// heartbeat keeps proxies from dropping idle sockets
setInterval(() => { for (const ws of wss.clients) if (ws.readyState === 1) ws.ping(); }, 20000);

server.listen(PORT, () => console.log('Stockjack on http://localhost:' + PORT));
