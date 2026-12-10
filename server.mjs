// Stockjack server: static files + WebSocket rooms. Run: node server.mjs (PORT env, default 8820)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import * as G from './server/game.mjs';
import { initChain } from './server/chain.mjs';
import { createStore } from './server/store.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const PORT = +process.env.PORT || 8820;
const rooms = new Map(); // code -> { room, socks:Set }
const IDLE_MS = +process.env.ROOM_IDLE_MS || 30 * 60e3; // drop idle rooms from memory (they stay on disk)
const KEEP_MS = 15 * 864e5; // keep played rooms on disk 15 days so players can still claim
const store = createStore(process.env.DATA_DIR || path.join(path.dirname(ROOT), 'data'), { keepMs: KEEP_MS });
const CHAIN = await initChain({ dir: path.dirname(ROOT) }).catch(e => { console.log('chain: off (' + e.message + ')'); return null; });
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.webp': 'image/webp', '.ico': 'image/x-icon' };

const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode() { let c; do { c = Array.from({ length: 4 }, () => LETTERS[crypto.randomInt(LETTERS.length)]).join(''); } while (rooms.has(c) || store.exists(c)); return c; }
const uid = () => crypto.randomBytes(9).toString('base64url');

// G.view plus claim receipts (kept outside the pure game core)
function viewOf(room) {
  const v = G.view(room);
  if (room.claims) for (const p of v.players) { const c = room.claims[p.id]; if (c) { const { status, to, tx, url, symbol, amount, note } = c; p.claim = { status, to, tx, url, symbol, amount, note }; } }
  return v;
}
function broadcast(entry) {
  if (entry.closed) return;
  maybeReturnLeftovers(entry);
  store.save(entry.room); // debounced, every state change
  const v = JSON.stringify({ t: 'state', s: viewOf(entry.room) });
  for (const ws of entry.socks) if (ws.readyState === 1) ws.send(v);
}
const newEntry = room => { const e = { room, socks: new Set(), tvs: 0 }; rooms.set(room.code, e); return e; };
// chain callbacks for a room: ignore updates for a room object that was replaced ('again')
const onChain = (entry, room) => urgent => { if (entry.room !== room) return; broadcast(entry); if (urgent) store.flush(room); };
const chainBusy = room => room.host?.chain?.status === 'funding' || room.host?.returned?.status === 'pending' || Object.values(room.claims || {}).some(c => c.status === 'pending');
// Game over on a funded pot: unopened gifts go back to the host on chain (once per room object; reruns after a restart).
const returning = new WeakSet();
function maybeReturnLeftovers(entry) {
  const room = entry.room;
  if (!CHAIN || returning.has(room) || room.phase !== 'end' || room.host?.chain?.potId == null) return;
  const st = room.host.returned?.status;
  if (st === 'done' || !room.gifts.some(g => !g.open)) return;
  returning.add(room);
  const up = onChain(entry, room);
  CHAIN.returnLeftovers(room, up).catch(e => {
    console.log('chain: returning leftovers failed for ' + room.code + ': ' + (e.shortMessage || e.message));
    room.host.returned = { ...(room.host.returned || {}), status: 'error' }; up(true);
  });
}

// Room from memory, or lazily restored from disk (ended rooms stay claimable for 15 days).
function getEntry(code) {
  code = String(code || '').toUpperCase();
  let e = rooms.get(code);
  if (e) return e;
  const room = store.load(code);
  if (!room || room.code !== code) return null;
  for (const p of room.players) if (!p.bot) p.connected = false;
  if (room.phase === 'play') room.deadline = Date.now() + G.TURN_MS; // fresh turn for whoever was choosing
  e = newEntry(room);
  console.log(`restored room ${code} (${room.phase}${room.host?.chain?.potId != null ? ', pot ' + room.host.chain.potId : ''})`);
  recoverChain(e);
  return e;
}
// Finish chain work that was in flight when the server stopped: funding, pending claims.
function recoverChain(entry) {
  const room = entry.room;
  if (!CHAIN || typeof room.host?.chain !== 'object') return;
  try { if (CHAIN.recoverFunding(room, onChain(entry, room))) console.log('chain: recovering funding for ' + room.code); } catch (e) { console.log('chain: recover error', e.message); }
  for (const [pid, c] of Object.entries(room.claims || {})) if (c.status === 'pending') reconcileClaim(entry, room, pid);
}

function json(res, code, obj) { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); }

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  // API
  if (u.pathname.startsWith('/api/room/')) {
    const code = u.pathname.split('/')[3]?.toUpperCase();
    const e = getEntry(code);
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
    entry = want && getEntry(want);
    if (!entry) entry = newEntry(G.createRoom(newCode()));
    entry.tvs++; ws.isTv = true;
    entry.socks.add(ws);
    send({ t: 'hello', role: 'tv', code: entry.room.code });
    broadcast(entry);
  } else if (role === 'phone') {
    let code = (q.get('code') || '').toUpperCase();
    entry = code && getEntry(code);
    if (!entry && q.get('create') === '1') { code = newCode(); entry = newEntry(G.createRoom(code)); entry.creating = true; }
    if (!entry) { send({ t: 'error', err: 'No room with that code', fatal: true }); return ws.close(); }
    pid = q.get('pid');
    let p = pid && entry.room.players.find(x => x.id === pid);
    if (p) { p.connected = true; }
    else {
      if (entry.room.phase !== 'lobby') { send({ t: 'error', err: 'This game already started. Ask the host for the next round.', fatal: true }); return ws.close(); }
      pid = uid();
      const r = G.addPlayer(entry.room, { id: pid, name: q.get('name'), us: false });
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
      else if (m.t === 'start') { r = G.start(room, now); if (r.ok && CHAIN && CHAIN.isReady()) { try { CHAIN.fundRoom(room, onChain(entry, room)); } catch (e) { console.log('chain: fund error', e.message); } } }
      else if (m.t === 'host') r = G.setHost(room, m);
      else if (m.t === 'fund') { room.host.funded = true; room.host.tx = m.tx || null; }
      else if (m.t === 'speed') room.botDelay = Math.max(300, +m.ms || 2600);
      else if (m.t === 'again') { const old = room; const fresh = G.createRoom(old.code); fresh.host = { ...old.host, funded: false, tx: null, fundTx: null, returned: undefined, chain: G.createRoom('x').host.chain }; for (const p of old.players.filter(p => p.bot || p.connected || p.id === old.hostPid)) G.addPlayer(fresh, p); fresh.hostPid = old.hostPid; entry.room = fresh; }
    } else if (!ws.isTv) {
      if (m.t === 'unwrap' || m.t === 'steal' || m.t === 'swap' || m.t === 'keep') r = G.act(room, pid, { type: m.t, gift: m.gift }, now);
      else if (m.t === 'emote') { room.events.push({ id: ++room.evId, type: 'emote', pid, e: String(m.e).slice(0, 8) }); }
      else if (m.t === 'leave' && pid === room.hostPid && room.phase === 'lobby') {
        // host closes the room from the lobby: tell everyone, drop it
        for (const s of entry.socks) if (s !== ws) { try { s.send(JSON.stringify({ t: 'error', err: 'The host closed this room', fatal: true })); s.close(); } catch {} }
        entry.closed = true; rooms.delete(room.code); store.remove(room.code); try { ws.close(); } catch {}
        return;
      }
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
  const e = getEntry(body.code);
  if (!e) return json(res, 404, { ok: false, err: 'No room with that code' });
  const room = e.room;
  if (room.phase !== 'end') return json(res, 409, { ok: false, err: 'The game is not over yet' });
  const p = room.players.find(x => x.id === body.pid && !x.bot);
  if (!p) return json(res, 404, { ok: false, err: 'Player not found' });
  const giftIdx = room.gifts.findIndex(g => g.owner === p.id);
  if (giftIdx < 0) return json(res, 409, { ok: false, err: 'You do not hold a gift' });
  if (!CHAIN || !CHAIN.isFunding(room)) return json(res, 409, { ok: false, err: 'This game is not on chain. Use the demo claim.', demo: true });
  if (!CHAIN.isAddress(body.address)) return json(res, 400, { ok: false, err: 'That does not look like a wallet address' });
  room.claims ||= {};
  const key = room.code + ':' + p.id;
  // a pending claim nobody in this process is working on (restored after a restart): check the chain first
  if (room.claims[p.id]?.status === 'pending' && !claimsInFlight.has(key)) await reconcileClaim(e, room, p.id);
  const prev = room.claims[p.id];
  if (prev) return json(res, 409, { ok: false, err: prev.status === 'pending' ? 'Your claim is already on its way' : 'Already claimed', claim: viewOf(room).players.find(x => x.id === p.id).claim });
  const c = room.claims[p.id] = { status: 'pending', to: body.address, giftIdx, at: Date.now() };
  claimsInFlight.add(key);
  broadcast(e); store.flush(room);
  try {
    const r = await CHAIN.claim(room, giftIdx, body.address, (tx, fromBlock) => { Object.assign(c, { tx, fromBlock }); store.flush(room); });
    Object.assign(c, { status: 'done', to: r.to, tx: r.tx, url: r.url, symbol: r.symbol, amount: r.amount });
    broadcast(e); store.flush(room);
    return json(res, 200, { ok: true, tx: r.tx, url: r.url, to: r.to, symbol: r.symbol, amount: r.amount });
  } catch (err) {
    console.log('claim failed', room.code, p.id, err.shortMessage || err.message);
    claimsInFlight.delete(key);
    // the tx may have landed anyway (receipt timeout, crash race, earlier submit): ask the chain
    if (c.tx || err.alreadyClaimed || /already claimed|AlreadyClaimed/i.test(String(err.message))) await reconcileClaim(e, room, p.id);
    else if (room.claims[p.id] === c) delete room.claims[p.id];
    broadcast(e); store.flush(room);
    const now = room.claims[p.id];
    if (now?.status === 'done' && now.tx && now.to?.toLowerCase() === String(body.address).toLowerCase() && c.tx === now.tx) return json(res, 200, { ok: true, tx: now.tx, url: now.url, to: now.to, symbol: now.symbol, amount: now.amount });
    if (now) return json(res, 409, { ok: false, err: now.status === 'pending' ? 'Your claim is already on its way' : 'Already claimed', claim: viewOf(room).players.find(x => x.id === p.id).claim });
    const msg = err.shortMessage ? 'The claim transaction failed. Try again.' : err.message;
    return json(res, 502, { ok: false, err: msg });
  } finally { claimsInFlight.delete(key); }
}

// Bring a persisted claim record in line with the chain (done / gone / still pending).
const claimsInFlight = new Set(); // code:pid with a claim being sent or checked in this process
async function reconcileClaim(entry, room, pid) {
  const key = room.code + ':' + pid;
  const c = room.claims?.[pid];
  if (!CHAIN || !c || claimsInFlight.has(key)) return;
  claimsInFlight.add(key);
  try {
    const giftIdx = c.giftIdx ?? room.gifts.findIndex(g => g.owner === pid);
    const r = await CHAIN.claimStatus(room, giftIdx, c);
    if (r.status === 'done') { const { status, ...rest } = r; Object.assign(c, { status: 'done' }, rest); console.log(`claim reconciled ${room.code} ${pid}: done ${r.tx || r.note}`); }
    else if (r.status === 'none') { if (room.claims[pid] === c) delete room.claims[pid]; console.log(`claim reconciled ${room.code} ${pid}: not on chain, cleared`); }
    else console.log(`claim reconciled ${room.code} ${pid}: still pending`);
  } catch (err) { console.log('claim reconcile failed', room.code, pid, err.shortMessage || err.message); }
  finally { claimsInFlight.delete(key); }
  if (entry.room === room) broadcast(entry);
  store.flush(room);
}

// game clock: bots + turn timeouts; GC idle rooms
setInterval(() => {
  const now = Date.now();
  for (const [code, e] of rooms) {
    if (G.tick(e.room, now)) broadcast(e);
    if (e.socks.size === 0 && now - (e.idleSince ||= now) > IDLE_MS && !chainBusy(e.room)) {
      rooms.delete(code);
      if (e.room.phase === 'lobby') store.remove(code); else store.flush(e.room); // played rooms stay on disk
    }
    if (e.socks.size) e.idleSince = 0;
  }
}, 250);
// heartbeat keeps proxies from dropping idle sockets
setInterval(() => { for (const ws of wss.clients) if (ws.readyState === 1) ws.ping(); }, 20000);

// boot: restore rooms that were live (in play, recent, or with chain work in flight); the rest load lazily
{
  const now = Date.now();
  console.log(`store: ${store.dir}, pruned ${store.prune()} expired`);
  for (const { code, savedAt } of store.list()) {
    const room = now - savedAt < IDLE_MS ? true : store.load(code);
    if (room === true || (room && (room.phase === 'play' || chainBusy(room)))) getEntry(code);
  }
  setInterval(() => store.prune(code => rooms.has(code)), 3600e3).unref();
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { store.flush(); process.exit(0); });

server.listen(PORT, () => console.log('Stockjack on http://localhost:' + PORT));
