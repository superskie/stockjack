// Stockjack server: static files + WebSocket rooms. Run: node server.mjs (PORT env, default 8820)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import * as G from './server/game.mjs';
import { initChain, MAINNET_FOOTER, ELIGIBLE_TEXT } from './server/chain.mjs';
import { createStore } from './server/store.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const PORT = +process.env.PORT || 8820;
const rooms = new Map(); // code -> { room, socks:Set }
const IDLE_MS = +process.env.ROOM_IDLE_MS || 30 * 60e3; // drop idle rooms from memory (they stay on disk)
const KEEP_MS = 15 * 864e5; // keep played rooms on disk 15 days so players can still claim
const store = createStore(process.env.DATA_DIR || path.join(path.dirname(ROOT), 'data'), { keepMs: KEEP_MS });
const CHAIN = await initChain({ dir: path.dirname(ROOT) }).catch(e => { console.log('chain: off (' + e.message + ')'); return null; });
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.webp': 'image/webp', '.mp4': 'video/mp4', '.ico': 'image/x-icon' };

const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode() { let c; do { c = Array.from({ length: 4 }, () => LETTERS[crypto.randomInt(LETTERS.length)]).join(''); } while (rooms.has(c) || store.exists(c)); return c; }
const uid = () => crypto.randomBytes(9).toString('base64url');
/* ---- auth: per-player secrets + a host secret, kept in room._auth (persisted, never in client state) ----
 * room._auth = {host, p:{pid: secret}, legacy?}. Rooms saved before secrets existed have no _auth:
 * they keep the old pid-only flow (marked legacy:true once a TV rejoins and takes the host key). */
const secret = () => crypto.randomBytes(16).toString('base64url'); // 128 bit
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
/* ---- mainnet mode (CHAIN_ID=8453): only the stocks in chain/8453.json, eligibility attestations ---- */
const MAINNET = !!CHAIN?.mainnet;
const NET_TICKERS = MAINNET ? G.FAMILY.filter(t => CHAIN.tickers.includes(t)) : null;
const ELIGIBLE_ERR = 'Confirm you are 18+, not a US person, and not in a restricted or sanctioned country';
/** Keep a room's stock pick inside the mainnet list ('all' = every listed stock). */
function netStocks(room) { if (!MAINNET) return; const st = room.host.stocks; const pick = Array.isArray(st) ? st.filter(t => NET_TICKERS.includes(t)) : []; room.host.stocks = pick.length ? pick : NET_TICKERS.slice(); }
/* Audit F-04: the NVDAc pool is thin (a $20 swap lands ~2.1% under spot, a second $20 in the same pot ~4.5%). minOut now comes
 * from a simulation of the pot's real swaps (chain.mjs priceSwaps), so such pots no longer revert. This guard stays only to keep
 * the price impact off the gifts: at most $THIN_MAX of NVDA per pot (one full gift). The cheapest NVDA gift stays, other NVDA
 * gifts move to another picked stock (unused ones first). Values never move, only tickers. THIN_NVDA_MAX=0 switches it off. */
const THIN = +(process.env.THIN_NVDA_MAX ?? 20) > 0 ? { NVDA: +(process.env.THIN_NVDA_MAX ?? 20) } : {};
function thinPools(list, picked) {
  for (const [t, max] of Object.entries(THIN)) {
    const idx = list.map((g, i) => i).filter(i => list[i].ticker === t);
    if (idx.reduce((a, i) => a + list[i].value, 0) <= max) continue;
    idx.sort((a, b) => list[a].value - list[b].value);
    const keep = list[idx[0]].value <= max ? idx[0] : -1;
    const pool = (Array.isArray(picked) && picked.length ? picked : NET_TICKERS).filter(x => x !== t && !THIN[x]);
    if (!pool.length) return `${t} can hold $${max} per pot in this beta. Pick one more stock.`;
    for (const i of idx) {
      if (i === keep) continue;
      const used = new Set(list.map(g => g.ticker));
      list[i] = { ...list[i], ticker: pool.find(x => !used.has(x)) || pool[i % pool.length] };
    }
  }
  return null;
}
/* Audit F-01: "Play again" reuses the room code and drops potId/perm, so unclaimed gifts of a funded pot could never be claimed. */
function againBlocked(room) {
  if (room.host?.chain?.potId == null || room.phase === 'lobby') return null;
  if (room.phase === 'aborted') return 'This game was cancelled. Send the refund from your wallet first.';
  if (room.phase !== 'end') return 'The game is still running.';
  const bot = pid => room.players.find(p => p.id === pid)?.bot;
  const unclaimed = (room.gifts || []).some(g => g.open && g.owner && !bot(g.owner) && room.claims?.[g.owner]?.status !== 'done');
  if (unclaimed || room.host.returned?.status === 'pending') return 'Players still have gifts to claim. Wait until everyone claimed, or open a new room.';
  return null;
}
const newRoom = code => { const r = G.createRoom(code); r._auth = { host: secret(), p: {} }; netStocks(r); if (MAINNET) r.host.total = 20; return r; }; // mainnet default pot fits the beta caps ($50 pot, $20 gift)
const legacyAuth = room => !room._auth || room._auth.legacy;
/** Does `key` prove ownership of player pid? */
const playerOk = (room, pid, key) => { const s = room._auth?.p?.[pid]; return s ? same(key, s) : legacyAuth(room); };
// The pages.dev front proxy (cf/_worker.js) passes the visitor IP in x-sj-ip, trusted only with the shared secret.
const PROXY_SECRET = (() => { try { return fs.readFileSync(process.env.PROXY_SECRET_FILE || path.join(os.homedir(), '.stockjack', 'proxy.secret'), 'utf8').trim(); } catch { return ''; } })();
// Audit F-07: forwarded headers are client-supplied, so without the secret the only IP we believe is the socket's
// (127.0.0.1 for anything that came through the tunnel without the pages.dev proxy: those visitors share one bucket).
const ipOf = req => { const viaProxy = PROXY_SECRET && same(String(req.headers['x-sj-proxy'] || ''), PROXY_SECRET) && String(req.headers['x-sj-ip'] || '').split(',')[0].trim(); return viaProxy || String(req.socket.remoteAddress || '').replace(/^::ffff:/, ''); };
/* ---- per-IP sliding windows (audit F-07 / F-08): room lookups, socket connects, mainnet pot plans + wallet checks. No global bucket, so one visitor cannot lock out another. ---- */
const ipLog = new Map(); // kind -> Map(ip -> [timestamps])
function ipHit(kind, ip, max, windowMs) {
  if (!(max > 0)) return false;
  let m = ipLog.get(kind); if (!m) ipLog.set(kind, m = new Map());
  const now = Date.now(), l = (m.get(ip) || []).filter(t => now - t < windowMs);
  if (l.length >= max) { m.set(ip, l); return true; }
  l.push(now); m.set(ip, l); return false;
}
setInterval(() => { const now = Date.now(); for (const m of ipLog.values()) for (const [ip, l] of m) if (!l.length || now - l.at(-1) > 3600e3) m.delete(ip); for (const [ip, l] of claimHits) if (!l.length || now - l.at(-1) > 60e3) claimHits.delete(ip); }, 600e3).unref();
const LIM = { room: +(process.env.ROOM_LOOKUPS_PER_MIN ?? 60), ws: +(process.env.WS_PER_IP_MIN ?? 120), plan: +(process.env.PLAN_PER_IP_10MIN ?? 12), prep: +(process.env.MAINNET_PREP_PER_IP_HOUR ?? 30) };
/* ---- relayer drain caps (per hour, in memory) ---- */
const CAPS = {
  sponsor: [+process.env.SPONSOR_PER_HOUR || 6, +process.env.SPONSOR_PER_IP_HOUR || 3, 'Demo pots are taking a breather. Connect a wallet or try again in a few minutes.'],
  prep: [+process.env.PREP_PER_HOUR || 30, +process.env.PREP_PER_IP_HOUR || 8, 'Too many wallet top ups right now. Try again in a few minutes.'],
};
const capLog = { sponsor: [], prep: [] };
function capHit(kind, ip) {
  const [all, perIp, msg] = CAPS[kind], now = Date.now(), l = capLog[kind] = capLog[kind].filter(x => now - x.at < 3600e3);
  if (l.length >= all || l.filter(x => x.ip === ip).length >= perIp) return msg;
  l.push({ at: now, ip }); return null;
}
/* ---- host funding states (lobby, before play) ---- */
const FUND_LOCK = ['planning', 'awaiting', 'preparing', 'ready', 'confirming'];
const fundLocked = room => room.phase === 'lobby' && typeof room.host?.chain === 'object' && FUND_LOCK.includes(room.host.chain.status);

// G.view plus claim receipts (kept outside the pure game core)
function viewOf(room) {
  const v = G.view(room);
  if (room.phase === 'aborted') { v.phase = 'play'; v.aborted = true; v.msLeft = 0; } // clients know lobby / play / end: a cancelled game is a frozen board with a flag
  // the escrow slot of each gift is secret until the game is over (it is public on chain from the funding tx)
  if (room.phase === 'end' && room._plan?.perm) for (const g of v.gifts) g.escrowIdx = room._plan.perm.indexOf(g.id);
  if (MAINNET) v.net = { ...CHAIN.info(), footer: MAINNET_FOOTER, eligibleText: ELIGIBLE_TEXT, hostEligible: !!room._attest?.host };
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
const chainBusy = room => ['funding', 'preparing', 'ready', 'confirming'].includes(room.host?.chain?.status) || (CHAIN && CHAIN.orphanWatch(room)) || room.host?.returned?.status === 'pending' || Object.values(room.claims || {}).some(c => c.status === 'pending');
// Game over on a funded pot: unopened and bot-held gifts go back to the host on chain (once per room object; reruns after a restart).
const returning = new WeakSet();
function maybeReturnLeftovers(entry) {
  const room = entry.room;
  if (!CHAIN || returning.has(room) || room.phase !== 'end' || room.host?.chain?.potId == null) return;
  const st = room.host.returned?.status;
  if (st === 'done' || !room.gifts.some(g => !g.open || (g.owner && room.players.find(p => p.id === g.owner)?.bot))) return; // unopened + bot-held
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
  // host-funded room still in the lobby: keep waiting for the host's openPot
  if (room.phase === 'lobby' && FUND_LOCK.includes(room.host.chain.status)) {
    const c = room.host.chain;
    if (['planning', 'preparing'].includes(c.status) || !room._plan) { if (!room._plan) { room.host.chain = G.createRoom('x').host.chain; return; } c.status = 'awaiting'; c.err = 'Connect your wallet again'; }
    if (['ready', 'confirming'].includes(c.status)) { console.log('chain: resuming host funding watch for ' + room.code); watchHostFunding(entry, room); }
    return;
  }
  if (room.phase === 'aborted') return watchCancel(entry, room, 3 * 60e3); // a cancel ticket is out (audit F-02): only the lobby comes next
  try { if (CHAIN.recoverFunding(room, onChain(entry, room))) console.log('chain: recovering funding for ' + room.code); } catch (e) { console.log('chain: recover error', e.message); }
  for (const [pid, c] of Object.entries(room.claims || {})) if (c.status === 'pending') reconcileClaim(entry, room, pid);
  // a leftover return that was cut off by the stop is finished now, not only when somebody opens the room again
  // (until then the host's unopened gifts stayed in the escrow and the room could never leave memory)
  maybeReturnLeftovers(entry);
}

/* ================= host funding (chain mode) =================
 * start -> planPot: dry-run start with the room seed gives the exact gifts, CHAIN.plan picks a secret
 * escrow order + minOut -> status 'awaiting', the host gets {t:'fundPlan'} (calls for its wallet).
 * fundAddr -> CHAIN.prepareHost (test USDC + capped gas drip) -> 'ready' -> host wallet sends approve +
 * openPot -> fundSent -> 'confirming' -> watchHost verifies PotOpened -> 'funded' -> beginPlay.
 * fundSponsor -> relayer opens the pot (labelled demo pot) and the game starts right away.
 * fundCancel -> back to the lobby. */
const hostSocks = entry => [...entry.socks].filter(s => s.readyState === 1 && (s.isHost || (s.pid && s.pid === entry.room.hostPid)));
function sendFundPlan(entry, ws) {
  const room = entry.room;
  if (!CHAIN || !room._plan || !fundLocked(room) || room.host.chain.status === 'planning') return;
  if (MAINNET && !room._attest?.host) return; // mainnet: the pot plan is released only after the host's eligibility tick
  const mode = fundMode(room), to = (ws ? [ws] : hostSocks(entry)).filter(s => s.readyState === 1 && hostSocks(entry).includes(s));
  // tokens mode: the wallet's holdings (host sockets only), and no wallet calls until the plan was built from them
  if (MAINNET && mode === 'tokens' && room._hold) { const h = JSON.stringify({ t: 'fundHoldings', ...room._hold }); for (const s of to) s.send(h); }
  // a draft plan (invite-only mainnet, audit F-08) has no prices and no calls until an invited wallet is connected
  const hc = (room._plan.mode || 'usdc') === mode && !room._plan.draft ? CHAIN.hostCalls(room)
    : { ...CHAIN.netCalls(), mode, pending: true, gifts: room._plan.gifts.length, totalUsd: G.sumUsd(room._plan.gifts.map(g => g.value)), calls: [] };
  const m = JSON.stringify({ t: 'fundPlan', mode, ...hc, ...(MAINNET ? { ttlMs: Math.max(0, (hc.expiresAt || 0) - Date.now()) } : {}) });
  for (const s of to) s.send(m);
}
/** Funding mode of a room: 'usdc' (default) or, on mainnet only, 'tokens' (the host deposits stock it holds). */
const fundMode = room => (MAINNET && room.host?.chain?.mode === 'tokens' ? 'tokens' : 'usdc');
/** Check the host's wallet for the current mode (fundAddr, and again after a mode switch) -> 'ready' + watch. */
function prepareFunding(entry, room, address) {
  const c = room.host.chain, up = onChain(entry, room);
  CHAIN.prepareHost(room, address, up).then(info => {
    if (entry.room !== room) return;
    if (MAINNET) sendFundPlan(entry); // the plan may have been re-quoted (or rebuilt from the wallet's stock)
    toHosts(entry, { t: 'fundReady', ...info });
    watchHostFunding(entry, room);
  }, e => {
    console.log('chain: prepare host failed ' + room.code + ': ' + (e.shortMessage || e.message));
    if (entry.room !== room || room.host.chain !== c) return;
    c.status = 'awaiting'; c.err = e.shortMessage ? (MAINNET ? 'Could not check your wallet. Try again.' : 'Could not top up your wallet. Try again.') : e.message; up(true);
    if (MAINNET) sendFundPlan(entry); // holdings for the sheet, even when they are not enough
  });
}
const toHosts = (entry, o) => { const m = JSON.stringify(o); for (const s of hostSocks(entry)) s.send(m); };
function resetChain(room) { room.host.chain = G.createRoom('x').host.chain; room.host.funded = false; room.host.fundTx = null; delete room._plan; delete room._fund; delete room._hold; if (room._attest) delete room._attest.host; }
async function planPot(entry, room, gifts) {
  const up = onChain(entry, room);
  room.host.chain = { ...CHAIN.info(), potId: null, status: 'planning', fundedBy: null };
  broadcast(entry);
  try {
    await CHAIN.plan(room, gifts, { draft: CHAIN.lazyPlan() }); // invite-only mainnet: no RPC before an invited wallet shows up (audit F-08)
    if (entry.room !== room || room.host.chain.status !== 'planning') return;
    room.host.chain.status = 'awaiting';
    up(true); sendFundPlan(entry);
  } catch (e) {
    console.log('chain: plan failed ' + room.code + ': ' + (e.shortMessage || e.message));
    if (entry.room !== room) return;
    resetChain(room); toHosts(entry, { t: 'error', err: e.user ? e.message : 'Could not set up the pot. Try again.' }); up(true);
  }
}
function watchHostFunding(entry, room) {
  CHAIN.watchHost(room, onChain(entry, room)).then(() => beginPlay(entry, room), () => {});
}
/** Funded: enter play with exactly the gifts that were funded (the plan). */
function beginPlay(entry, room) {
  if (entry.room !== room || room.phase !== 'lobby') return;
  const plan = room._plan, now = Date.now();
  let r = G.start(room, now);
  for (let k = 0; r.err && k < 3 && room.players.length < 3; k++) { G.addBot(room, now); r = G.start(room, now); } // someone left while funding
  if (r.err) { console.log('chain: could not start funded room ' + room.code + ': ' + r.err); toHosts(entry, { t: 'error', err: r.err }); return broadcast(entry); }
  if (plan) room.gifts = plan.gifts.map((g, i) => ({ ...room.gifts[i % room.gifts.length], id: i, ticker: g.ticker, value: g.value, owner: null, open: false, steals: 0, locked: false }));
  broadcast(entry); store.flush(room);
}
function fundCmd(entry, room, ws, m) {
  const c = room.host.chain, up = onChain(entry, room);
  if (!CHAIN || typeof c !== 'object' || !room._plan || room.phase !== 'lobby') return { err: 'Press start first' };
  if (m.t === 'fundCancel') {
    if (c.status === 'preparing') return { err: 'Hang on, your wallet top up is on its way' };
    CHAIN.stopWatch(room); resetChain(room); return { ok: true };
  }
  if (m.t === 'fundSponsor' && MAINNET) return { err: 'Demo pots are off on mainnet. Fund the pot from your own wallet.' };
  if (m.t === 'fundEligible') { // mainnet: the host's attestation, stored with the room, releases the pot plan
    if (!MAINNET) return { ok: true };
    if (m.eligible !== true) { if (room._attest) delete room._attest.host; return { err: ELIGIBLE_ERR }; }
    (room._attest ||= {}).host = { at: Date.now(), pid: ws.pid || (ws.isTv ? 'tv' : null), address: null, text: ELIGIBLE_TEXT };
    store.flush(room); sendFundPlan(entry);
    return { ok: true };
  }
  if (m.t === 'fundMode') { // mainnet: 'usdc' (swap real USDC into stock) or 'tokens' (deposit stock the wallet holds)
    if (!MAINNET) return { ok: true };
    const mode = m.mode === 'tokens' ? 'tokens' : m.mode === 'usdc' ? 'usdc' : null;
    if (!mode) return { err: 'Unknown funding mode' };
    if (!['awaiting', 'ready'].includes(c.status)) return { err: c.status === 'preparing' ? 'Hang on, checking your wallet' : 'The pot is already on its way' };
    if (mode === 'tokens' && !CHAIN.tokensOk()) return { err: 'Funding with your own stock is not on yet. Pay with USDC.' };
    if (fundMode(room) === mode) return { ok: true };
    c.mode = mode; delete c.err; CHAIN.stopWatch(room);
    const again = c.hostAddr && room._attest?.host; // wallet already connected: check it for the new mode right away
    c.status = 'awaiting'; store.flush(room); sendFundPlan(entry);
    if (again) prepareFunding(entry, room, c.hostAddr);
    return { ok: true };
  }
  if (m.t === 'fundReplan') { // mainnet: the 5 minute plan went stale before the wallet sent it
    if (!MAINNET) return { ok: true };
    if (!room._attest?.host) return { err: ELIGIBLE_ERR };
    if (!['awaiting', 'ready'].includes(c.status)) return { err: 'The pot is already on its way' };
    if (room._plan.draft) return { err: 'Connect your wallet first.' };
    CHAIN.replan(room).then(() => { if (entry.room === room) { store.flush(room); sendFundPlan(entry); } },
      e => { console.log('chain: replan failed ' + room.code + ': ' + (e.shortMessage || e.message)); toHosts(entry, { t: 'error', err: e.user ? e.message : 'Could not refresh the prices. Try again.' }); });
    return { ok: true };
  }
  if (m.t === 'fundSponsor') {
    if (c.status === 'confirming') return { err: 'Your wallet already sent the pot. Waiting for it to land.' };
    if (c.status === 'preparing') return { err: 'Hang on, your wallet top up is on its way' };
    const cap = capHit('sponsor', ws.ip); if (cap) return { err: cap };
    CHAIN.stopWatch(room);
    if (!CHAIN.fundRoom(room, up)) return { err: 'Demo pots are off right now. Try again soon.' };
    beginPlay(entry, room);
    return { ok: true };
  }
  if (m.t === 'fundAddr') {
    if (!['awaiting', 'ready'].includes(c.status)) return { err: 'The pot is already on its way' };
    if (!CHAIN.isAddress(m.address)) return { err: 'That does not look like a wallet address' };
    if (MAINNET) {
      if (m.eligible !== true || !room._attest?.host) return { err: ELIGIBLE_ERR };
      Object.assign(room._attest.host, { address: m.address, addrAt: Date.now() }); store.flush(room);
    }
    if (!MAINNET) { const cap = capHit('prep', ws.ip); if (cap) return { err: cap }; } // mainnet spends nothing here; a shared cap let strangers block the host (audit F-03)
    else if (ipHit('prep', ws.ip, LIM.prep, 3600e3)) return { err: 'Too many wallet checks from this network. Try again in a few minutes.' }; // per IP only (audit F-08): each one costs RPC reads and may start a 30 minute watch
    prepareFunding(entry, room, m.address);
    return { ok: true };
  }
  if (m.t === 'fundSent') {
    if (!['ready', 'confirming'].includes(c.status)) return { err: 'Connect your wallet first' };
    if (MAINNET && !room._attest?.host) return { err: ELIGIBLE_ERR };
    if (typeof m.tx === 'string' && /^0x[0-9a-fA-F]{64}$/.test(m.tx)) { room._plan.tx = m.tx; room.host.fundTx = m.tx; c.fundUrl = CHAIN.txUrl(m.tx); }
    c.status = 'confirming'; delete c.err;
    watchHostFunding(entry, room); up(true);
    return { ok: true };
  }
  return { err: 'Unknown' };
}
/** Host stops a funded game before it ends and nobody claimed: the escrow refunds every gift to the
 *  pot host (oracle-signed cancel). Host-funded: the host's wallet sends cancel (ticket in {t:'cancelTicket'}),
 *  then {t:'abortSent'}. Sponsored: the relayer cancels. Then the room goes back to the lobby.
 *  Audit F-02: a cancel ticket is FINAL for the room. Before the oracle signs, the room leaves 'play' for the
 *  server-side phase 'aborted': no more turns (G.act / G.tick need 'play'), it can never reach 'end', and
 *  /api/claim refuses it. From 'aborted' the only way on is the lobby, once the escrow says the pot is cancelled.
 *  The host may ask for a fresh ticket while aborted (escrow v6 tickets expire after 10 minutes). */
const cancelWatch = new WeakSet();
function watchCancel(entry, room, ms = 12 * 60e3) {
  if (cancelWatch.has(room)) return;
  cancelWatch.add(room);
  (async () => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (entry.room !== room) return null; if (await CHAIN.isCancelled(room)) return true; await new Promise(r => setTimeout(r, 2000)); } return false; })()
    .catch(() => false).then(ok => {
      cancelWatch.delete(room);
      if (ok == null || entry.room !== room) return;
      if (ok) { console.log('chain: host cancelled pot ' + room.code); entry.room = freshRound(room); }
      else toHosts(entry, { t: 'error', err: 'The cancel did not land. Cancel again to get a fresh refund ticket.' });
      broadcast(entry); store.flush(entry.room);
    });
}
function abortCmd(entry, room, ws, m) {
  const c = room.host.chain;
  if (m.t === 'abortSent' && room.phase === 'lobby') return { ok: true }; // the cancel was already seen on chain
  if (!CHAIN || typeof c !== 'object' || c.potId == null) { if (room.phase === 'play') { entry.room = freshRound(room); return { ok: true }; } return { err: 'Nothing to cancel' }; }
  if (room.phase === 'end') return { err: 'The game is over. Gifts go to the players now.' };
  if (room.phase !== 'play' && room.phase !== 'aborted') return { err: 'Nothing to cancel' };
  if (Object.keys(room.claims || {}).length) return { err: 'Someone already claimed' };
  if (m.t === 'abort') {
    const now = Date.now();
    if (now - (room._abortAt || 0) < 3000) return { ok: true }; // one ticket request at a time
    const was = room.phase;
    // final BEFORE anything is signed (and on disk, so a restart cannot resume the game either)
    room._abortAt = now; room.phase = 'aborted'; room.deadline = 0; c.cancel = 'pending';
    broadcast(entry); store.flush(room);
    let issued = false;
    (c.fundedBy === 'host' ? CHAIN.cancelTicket(room).then(t => { issued = true; console.log(`chain: cancel ticket issued for ${room.code} pot ${t.potId}${t.deadline ? ', valid until ' + new Date(t.deadline * 1000).toISOString() : ''}. The game is over for this room.`);
        toHosts(entry, { t: 'cancelTicket', escrow: t.escrow, potId: t.potId, chainId: t.chainId, data: t.data, ...(t.deadline ? { deadline: t.deadline } : {}) }); watchCancel(entry, room); })
      : CHAIN.cancelSponsored(room).then(x => { console.log('chain: sponsored pot cancelled ' + room.code + ' ' + x.tx); if (entry.room === room) { entry.room = freshRound(room); broadcast(entry); } }))
      .catch(async e => {
        // No ticket left the server (host-funded: signing failed; sponsored: the relayer is the only holder). The game may
        // go on unless the pot is cancelled on chain after all, or an earlier ticket of this room is still out there.
        if (entry.room !== room) return;
        if (await CHAIN.isCancelled(room)) { entry.room = freshRound(room); return broadcast(entry); }
        if (!issued && was === 'play' && room.phase === 'aborted') { room.phase = 'play'; room.deadline = Date.now() + G.TURN_MS; c.cancel = null; delete room._abortAt; }
        toHosts(entry, { t: 'error', err: e.shortMessage ? 'Cancel failed. Try again.' : e.message }); broadcast(entry); store.flush(room);
      });
    return { ok: true };
  }
  // abortSent: wait until the escrow says cancelled, then back to the lobby. Never back to play.
  if (room.phase !== 'aborted') return { err: 'Cancel the game first' };
  watchCancel(entry, room);
  return { ok: true };
}
/** Same players and settings, fresh gifts, back to the lobby (play again / cancelled game). Keeps the secrets. */
function freshRound(old) {
  const fresh = G.createRoom(old.code);
  fresh.host = { ...old.host, funded: false, tx: null, fundTx: null, returned: undefined, chain: G.createRoom('x').host.chain };
  for (const p of old.players.filter(p => p.bot || p.connected || p.id === old.hostPid)) G.addPlayer(fresh, p);
  fresh.hostPid = old.hostPid; fresh._auth = old._auth; if (old.botDelay) fresh.botDelay = old.botDelay;
  return fresh;
}

function json(res, code, obj) { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(obj)); }

const server = http.createServer((req, res) => {
  const u = new URL(String(req.url).replace(/^[/\\]+/, '/'), 'http://x'); // '//host/path' must stay a path, never a host
  // API
  if (u.pathname.startsWith('/api/room/')) {
    const code = u.pathname.split('/')[3]?.toUpperCase();
    if (ipHit('room', ipOf(req), LIM.room, 60e3)) return json(res, 429, { ok: false, err: 'Too many tries. Wait a minute.' }); // 4-letter codes are enumerable (audit F-07)
    const e = getEntry(code);
    return e ? json(res, 200, { ok: true, code, phase: e.room.phase, players: e.room.players.length, host: e.room.hostPid ? e.room.host.name : null }) : json(res, 404, { ok: false, err: 'No room with that code' });
  }
  if (u.pathname === '/api/claim') return apiClaim(req, res);
  // which network this server runs on (clients pick their copy from it). Testnet / chain off: {mainnet:false}
  if (u.pathname === '/api/chain') return json(res, 200, MAINNET ? { ok: true, ...CHAIN.info(), footer: MAINNET_FOOTER, eligibleText: ELIGIBLE_TEXT } : { ok: true, mainnet: false });
  if (u.pathname === '/api/health') return json(res, 200, { ok: true, rooms: rooms.size });
  // pretty join links: /j/CODE -> phone
  let p = u.pathname;
  if (/^\/j\/[A-Za-z0-9]{4}$/.test(p)) { res.writeHead(302, { location: '/phone?code=' + p.slice(3).toUpperCase() }); return res.end(); }
  // old menu links (/?tv=CODE etc.) keep working: the menu now lives at /play.html, the landing at /
  if (p === '/' || p === '/index.html') {
    if (['tv', 'code', 'join', 'host', 'room'].some(k => u.searchParams.has(k))) { res.writeHead(302, { location: '/play' + u.search }); return res.end(); }
    p = '/index.html';
  }
  // clean URLs: /play.html -> 301 /play, and /play serves play.html
  if (/^\/[a-z0-9_-]+\.html$/i.test(p) && p !== '/index.html' && (req.method === 'GET' || req.method === 'HEAD')) { res.writeHead(301, { location: p.slice(0, -5) + u.search }); return res.end(); }
  if (/^\/[a-z0-9_-]+$/i.test(p) && fs.existsSync(path.join(ROOT, p + '.html'))) p += '.html';
  const f = path.join(ROOT, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
  if (!f.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
  const type = MIME[path.extname(f)] || 'application/octet-stream';
  // video needs byte ranges (iOS Safari will not play without them)
  if (type.startsWith('video/')) {
    return fs.stat(f, (err, st) => {
      if (err || !st.isFile()) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
      const h = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'public, max-age=86400' };
      const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      if (!m || (!m[1] && !m[2])) { res.writeHead(200, { ...h, 'content-length': st.size }); return req.method === 'HEAD' ? res.end() : fs.createReadStream(f).pipe(res); }
      let a = m[1] ? +m[1] : Math.max(0, st.size - +m[2]), b = m[1] && m[2] ? Math.min(+m[2], st.size - 1) : st.size - 1;
      if (a > b || a >= st.size) { res.writeHead(416, { 'content-range': 'bytes */' + st.size }); return res.end(); }
      res.writeHead(206, { ...h, 'content-range': `bytes ${a}-${b}/${st.size}`, 'content-length': b - a + 1 });
      req.method === 'HEAD' ? res.end() : fs.createReadStream(f, { start: a, end: b }).pipe(res);
    });
  }
  fs.readFile(f, (err, buf) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
    // nosniff: files are only what their type says. Framing: same origin only (demo.html frames /phone and /tv), so no
    // other site can put the fund or claim screen in an invisible frame (clickjacking).
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', ...(type.startsWith('text/html') ? { 'x-frame-options': 'SAMEORIGIN', 'content-security-policy': "frame-ancestors 'self'" } : {}) });
    res.end(buf);
  });
});

const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', (ws, req) => {
  const q = new URL(req.url, 'http://x').searchParams;
  const role = q.get('role');
  let entry, pid;
  const send = o => ws.readyState === 1 && ws.send(JSON.stringify(o));

  ws.ip = ipOf(req);
  if (ipHit('ws', ws.ip, LIM.ws, 60e3)) { send({ t: 'error', err: 'Too many connections. Wait a minute.', fatal: true }); return ws.close(); }
  if (role === 'tv') {
    const want = (q.get('code') || '').toUpperCase();
    entry = want && getEntry(want);
    if (!entry) { entry = newEntry(newRoom(newCode())); ws.isHost = true; }
    else {
      const room = entry.room;
      if (!room._auth) room._auth = { host: secret(), p: null, legacy: true }; // saved before secrets: first TV back takes the host key
      else if (room._auth.legacy && !room._auth.host) room._auth.host = secret();
      // a TV is the host only with the host secret. Without it, it is a read-only viewer.
      ws.isHost = !room.hostPid && (same(q.get('key'), room._auth.host) || (room._auth.legacy && !room._auth.tvClaimed));
      if (ws.isHost && room._auth.legacy) room._auth.tvClaimed = true;
    }
    entry.tvs++; ws.isTv = true;
    entry.socks.add(ws);
    send({ t: 'hello', role: 'tv', code: entry.room.code, host: !!ws.isHost, ...(ws.isHost ? { key: entry.room._auth.host } : {}) });
    sendFundPlan(entry, ws);
    broadcast(entry);
  } else if (role === 'phone') {
    let code = (q.get('code') || '').toUpperCase();
    entry = code && getEntry(code);
    if (!entry && q.get('create') === '1') { code = newCode(); entry = newEntry(newRoom(code)); entry.creating = true; }
    if (!entry) { send({ t: 'error', err: 'No room with that code', fatal: true }); return ws.close(); }
    const room = entry.room;
    pid = q.get('pid');
    let p = pid && room.players.find(x => x.id === pid && !x.bot);
    if (p && !playerOk(room, pid, q.get('key'))) {
      // a public player id is not a credential: without the seat's secret you are someone new
      if (room.phase !== 'lobby') { send({ t: 'error', err: 'This seat belongs to another phone. Ask the host for the next round.', fatal: true }); return ws.close(); }
      p = null;
    }
    let key;
    if (p) { p.connected = true; key = room._auth?.p?.[pid]; }
    else {
      if (room.phase !== 'lobby') { send({ t: 'error', err: 'This game already started. Ask the host for the next round.', fatal: true }); return ws.close(); }
      if (fundLocked(room)) { send({ t: 'error', err: 'The host is funding the pot right now. Try again in a minute.', fatal: true }); return ws.close(); }
      pid = uid();
      const r = G.addPlayer(room, { id: pid, name: q.get('name'), us: false, hat: q.has('hat') ? +q.get('hat') : null, color: q.get('color') });
      if (r.err) { send({ t: 'error', err: r.err, fatal: true }); return ws.close(); }
      key = secret(); (room._auth ||= { host: null, p: {}, legacy: true }).p ||= {}; room._auth.p[pid] = key;
      if (entry.creating) { room.hostPid = pid; room.host.name = r.player.name; entry.creating = false; }
    }
    ws.pid = pid;
    entry.socks.add(ws);
    send({ t: 'hello', role: 'phone', code, pid, ...(key ? { key } : {}) });
    sendFundPlan(entry, ws);
    broadcast(entry);
  } else { ws.close(); return; }

  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const room = entry.room; const now = Date.now(); let r = { ok: true };
    const isHost = ws.isHost || (!ws.isTv && pid && pid === room.hostPid);
    const HOSTCMD = ['addBot', 'fillBots', 'kick', 'start', 'host', 'fund', 'speed', 'again', 'fundAddr', 'fundSent', 'fundSponsor', 'fundCancel', 'abort', 'abortSent', 'fundEligible', 'fundReplan', 'fundMode'];
    if (!isHost && HOSTCMD.includes(m.t)) { if (ws.isTv || m.t !== 'start') send({ t: 'error', err: ws.isTv ? 'This screen is watching only. The host runs the game.' : 'Only the host can do that' }); return; }
    if (isHost && fundLocked(room) && ['addBot', 'fillBots', 'start', 'host', 'again', 'fund'].includes(m.t)) { send({ t: 'error', err: 'Finish or cancel the pot funding first' }); return; }
    if (isHost && HOSTCMD.includes(m.t)) {
      if (m.t.startsWith('fund') && m.t !== 'fund') r = fundCmd(entry, room, ws, m) || r;
      else if (m.t === 'abort' || m.t === 'abortSent') r = abortCmd(entry, room, ws, m) || r;
      else if (m.t === 'addBot') r = G.addBot(room, now);
      else if (m.t === 'fillBots') { while (room.players.length < (m.n || 8) && !r.err) r = G.addBot(room, now); }
      else if (m.t === 'kick') G.removePlayer(room, m.pid);
      else if (m.t === 'start') {
        if (CHAIN && CHAIN.isReady()) { // plan first (dry run with the same seed), the host funds, then play
          netStocks(room);
          const probe = structuredClone(room); r = G.start(probe, now);
          const list = r.ok ? probe.gifts.map(g => ({ ticker: g.ticker, value: G.valueOf(probe, g) })) : null;
          if (r.ok && MAINNET) { const ce = thinPools(list, room.host.stocks) || CHAIN.capErr(list); if (ce) r = { err: ce }; }
          if (r.ok && MAINNET && ipHit('plan', ws.ip, LIM.plan, 600e3)) r = { err: 'Too many pots set up from this network. Try again in a few minutes.' }; // each plan is a batch of RPC quotes (audit F-08)
          if (r.ok) planPot(entry, room, list);
        } else r = G.start(room, now);
      }
      else if (m.t === 'host') {
        if (MAINNET && Array.isArray(m.stocks)) { const bad = m.stocks.map(t => String(t).toUpperCase()).find(t => G.STOCKS[t] && !NET_TICKERS.includes(t)); if (bad) m = { ...m, stocks: undefined, _bad: bad }; }
        if (MAINNET && m.stocks === 'all') m = { ...m, stocks: NET_TICKERS.slice() };
        r = m._bad ? { err: m._bad + ' is not in this beta' } : G.setHost(room, m);
      }
      else if (m.t === 'fund') { if (!CHAIN) { room.host.funded = true; room.host.tx = typeof m.tx === 'string' ? m.tx.slice(0, 80) : null; } } // old no-chain demo only: with a chain, 'funded' is set by the server from the pot it saw
      else if (m.t === 'speed') room.botDelay = Math.max(300, +m.ms || 2600);
      else if (m.t === 'again') { const why = againBlocked(room); if (why) r = { err: why }; else entry.room = freshRound(room); }
    } else if (!ws.isTv) {
      if (room.phase === 'aborted' && ['unwrap', 'steal', 'swap', 'keep'].includes(m.t)) r = { err: 'The host cancelled this game. The pot goes back to the host.' };
      else if (m.t === 'unwrap' || m.t === 'steal' || m.t === 'swap' || m.t === 'keep') r = G.act(room, pid, { type: m.t, gift: m.gift }, now);
      else if (m.t === 'look' && now - (ws.lookAt || 0) < 100) return; // phones coalesce picks, anything faster is spam
      else if (m.t === 'look' && (ws.lookAt = now)) r = G.setLook(room, pid, { hat: m.hat == null ? null : +m.hat, color: m.color == null ? null : String(m.color) });
      else if (m.t === 'emote') { // only the four known reactions (any other string was shown on the TV as a lookup of that name), paced per socket
        if (!['lol', 'boo', 'gasp', 'love'].includes(m.e) || now - (ws.emoAt || 0) < 150) return;
        ws.emoAt = now; room.events.push({ id: ++room.evId, type: 'emote', pid, e: m.e });
      }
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
    else if (pid) { const p = entry.room.players.find(x => x.id === pid); if (p) { if (entry.room.phase === 'lobby' && pid !== entry.room.hostPid && !fundLocked(entry.room)) G.removePlayer(entry.room, pid); else p.connected = false; } }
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
  const ip = ipOf(req);
  const now = Date.now(); const hits = (claimHits.get(ip) || []).filter(t => now - t < 60e3); hits.push(now); claimHits.set(ip, hits);
  if (hits.length > 12) return json(res, 429, { ok: false, err: 'Too many tries. Wait a minute.' });
  let body; try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { ok: false, err: 'Bad request' }); }
  const e = getEntry(body.code);
  if (!e) return json(res, 404, { ok: false, err: 'No room with that code' });
  const room = e.room;
  if (room.phase !== 'end') return json(res, 409, { ok: false, err: 'The game is not over yet' });
  const p = room.players.find(x => x.id === body.pid && !x.bot);
  if (!p) return json(res, 404, { ok: false, err: 'Player not found' });
  if (!playerOk(room, p.id, body.key)) return json(res, 403, { ok: false, err: 'This gift belongs to another phone. Claim from the phone that played.' });
  const giftIdx = room.gifts.findIndex(g => g.owner === p.id);
  if (giftIdx < 0) return json(res, 409, { ok: false, err: 'You do not hold a gift' });
  if (!CHAIN || !CHAIN.isFunding(room)) return json(res, 409, { ok: false, err: 'This game is not on chain. Use the demo claim.', demo: true });
  if (!CHAIN.isAddress(body.address)) return json(res, 400, { ok: false, err: 'That does not look like a wallet address' });
  { const bad = CHAIN.addrProblem(body.address); // a claim cannot be undone: refuse the two classic paste mistakes
    if (bad) return json(res, 400, { ok: false, err: bad === 'checksum' ? 'That address has a typo in it. Copy it again from your wallet.' : 'That is a contract of the game, not a wallet. Paste your own wallet address.' }); }
  // mainnet: no claim ticket is signed without the player's eligibility attestation, which is stored with the room
  if (MAINNET || room.host.chain?.mainnet) {
    if (body.eligible !== true) return json(res, 403, { ok: false, err: ELIGIBLE_ERR, needEligible: true });
    ((room._attest ||= {}).players ||= {})[p.id] = { at: Date.now(), address: body.address, text: ELIGIBLE_TEXT };
    store.flush(room);
  }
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
// audit F-06: pots opened for an old plan of a room (cancelled after the wallet sent it, refreshed plan, late tx) go back to the host
if (CHAIN) setInterval(() => {
  for (const [, e] of rooms) if (CHAIN.orphanWatch(e.room)) CHAIN.refundOrphans(e.room, onChain(e, e.room)).catch(err => console.log('chain: orphan scan ' + e.room.code + ': ' + (err.shortMessage || err.message)));
}, +(process.env.ORPHAN_SCAN_MS || 45000)).unref();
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

// Audit F-07: loopback only. The cloudflared tunnel and the health checks connect to localhost; HOST=0.0.0.0 opens it up again.
const HOST = process.env.HOST || '127.0.0.1';
server.listen(PORT, HOST, () => console.log('Stockjack on http://localhost:' + PORT + (HOST === '127.0.0.1' ? '' : ' (listening on ' + HOST + ')')));
