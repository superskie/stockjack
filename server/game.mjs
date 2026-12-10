// Stockjack game core: pure, no I/O. Used by the Node server (and later a Durable Object).
// White Elephant with tokenized stocks: unwrap a hidden gift or steal an opened one.
// Rules: max 3 steals per gift (3rd thief keeps it), no immediate steal-back,
// the robbed player picks next, game ends when everyone holds a gift.
// The host picks the number of gifts (>= players, leftovers go back to the host) and the
// budget: one golden gift (default), split a total evenly, or set each gift's amount. Each gift has its own USD value.
// Classic final swap: after the last gift is opened, the first player may swap with any unlocked gift (or keep).

export const MAX_STEALS = 3;
export const TURN_MS = 30000;
export const FINAL_MS = 30000;  // the first player's final swap
export const AFK_MS = 8000;     // a disconnected chooser only gets this long before the auto-pick
export const GOLD_SHARE = 0.4;  // golden gift: about 40% of the pot, the rest share 60% unevenly
export const GIFTS_MIN = 3, GIFTS_MAX = 12;   // number of gifts the host may pick
export const AMT_MIN = 1, AMT_MAX = 500;      // USD per gift (testnet)
export const DEFAULT_PER_GIFT = 10;

// Demo stock data (last-12-month move is demo data, labelled as such in the UI).
export const STOCKS = {
  NVDA: { name: 'Nvidia', col: '#76b900', ret: 38 },
  AAPL: { name: 'Apple', col: '#e3e6ee', ret: 12 },
  TSLA: { name: 'Tesla', col: '#ff4a5c', ret: -9 },
  GOOGL: { name: 'Alphabet', col: '#4f8dff', ret: 31 },
  AMZN: { name: 'Amazon', col: '#ff9f1c', ret: 7 },
  META: { name: 'Meta', col: '#2f7bff', ret: 24 },
  MSFT: { name: 'Microsoft', col: '#00a4ef', ret: 15 },
  NFLX: { name: 'Netflix', col: '#e50914', ret: 41 },
  COIN: { name: 'Coinbase', col: '#1652f0', ret: 52 },
  AMD: { name: 'AMD', col: '#ed1c24', ret: -4 },
  DIS: { name: 'Disney', col: '#113ccf', ret: 5 },
  NKE: { name: 'Nike', col: '#f5f5f5', ret: -14 },
};
export const FAMILY = ['NVDA', 'AAPL', 'TSLA', 'GOOGL', 'AMZN', 'META', 'MSFT', 'NFLX', 'DIS', 'NKE', 'COIN', 'AMD'];

export const BEAN_COLORS = ['#7fd3ff', '#f59ac0', '#ffd166', '#a3e07a', '#c9a7ff', '#ffb37a', '#9ef0de', '#ff9aa2', '#b8c4ff', '#ffe08a', '#f7a8ff', '#8fe3a8'];
const WRAPS = [['#c8323e', '#f2b632'], ['#2f8a4c', '#f0d9a8'], ['#6a3a9a', '#f2b632'], ['#e98aa6', '#f0d9a8'], ['#2c4fa8', '#e98aa6'], ['#f2b632', '#c8323e']];
const BOT_NAMES = ['Grandma Rosa', 'Uncle Ben', 'Kai', 'Priya', 'Dad', 'Zoe', 'Sam', 'Auntie Mei', 'Leo', 'Maya', 'Cousin Jo', 'Pops'];

export function mulberry(a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const shuffle = (arr, r) => { const a = arr.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

export function createRoom(code, opts = {}) {
  return {
    code, phase: 'lobby', created: opts.now ?? Date.now(), seed: opts.seed ?? Math.floor(Math.random() * 1e9),
    host: { name: opts.hostName || 'Host', perGift: opts.perGift ?? DEFAULT_PER_GIFT, gifts: null, mode: 'golden', total: null, amounts: [], stocks: 'all', funded: false, chain: 'base-sepolia' },
    players: [], gifts: [], order: [], turnIdx: 0, chooser: null, noStealBack: null,
    deadline: 0, turnMs: TURN_MS, finalSwap: false, events: [], evId: 0, round: 0, log: [],
  };
}

export const LOOKS = 8; // characters (hat + face), same order on TV and phone
const okHat = h => Number.isInteger(h) && h >= 0 && h < LOOKS;

export function addPlayer(room, { id, name, bot = false, us = false, hat = null, color = null }) {
  if (room.phase !== 'lobby') return { err: 'Game already started' };
  if (room.players.length >= 12) return { err: 'Room is full (12 max)' };
  name = String(name || '').trim().slice(0, 14) || 'Guest';
  const taken = new Set(room.players.map(p => p.name.toLowerCase()));
  let n = name, k = 2; while (taken.has(n.toLowerCase())) n = `${name} ${k++}`;
  const used = new Set(room.players.map(p => p.color));
  if (!(BEAN_COLORS.includes(color) && !used.has(color))) color = BEAN_COLORS.find(c => !used.has(c)) || BEAN_COLORS[room.players.length % BEAN_COLORS.length];
  hat = okHat(hat) ? hat : room.players.length % LOOKS;
  const p = { id, name: n, color, bot, us: !!us, connected: true, hat };
  room.players.push(p);
  pushEv(room, { type: 'join', pid: id });
  return { player: p };
}

/** Lobby only: a player picks a character (hat) and/or a bean color nobody else has. */
export function setLook(room, id, { hat, color } = {}) {
  if (room.phase !== 'lobby') return { err: 'You can change your look in the lobby' };
  const p = room.players.find(p => p.id === id); if (!p) return { err: 'Not in this room' };
  if (hat != null) { if (!okHat(hat)) return { err: 'Unknown character' }; p.hat = hat; }
  if (color != null && color !== p.color) {
    if (!BEAN_COLORS.includes(color)) return { err: 'Unknown color' };
    if (room.players.some(x => x.id !== id && x.color === color)) return { err: 'Someone already has that color' };
    p.color = color;
  }
  return { ok: true };
}

export function removePlayer(room, id) {
  if (room.phase !== 'lobby') { const p = room.players.find(p => p.id === id); if (p) p.connected = false; return; }
  room.players = room.players.filter(p => p.id !== id);
}

export function addBot(room, now = Date.now()) {
  const names = new Set(room.players.map(p => p.name));
  const name = BOT_NAMES.find(n => !names.has(n)) || 'Bot';
  return addPlayer(room, { id: 'bot_' + (++room.evId) + '_' + Math.floor(now % 1e6), name, bot: true });
}

/* ---------- host budget ---------- */
const cents = v => Math.round(v * 100);
const clampAmt = v => Math.min(AMT_MAX, Math.max(AMT_MIN, cents(+v) / 100));
/** Number of gifts: the host's fixed pick, or one per player ('Match players'). */
export function giftCount(room) { return room.host.gifts ?? room.players.length; }
// uneven weights for the non-golden gifts (largest stays well under the golden 40%)
const REST_W = [1.2, 0.8, 1.0, 0.7, 1.3, 0.9, 1.1, 0.75, 1.25, 0.85, 1.05];
/** Golden split of a pot in cents: [golden, ...rest]. Whole dollars when the pot allows it. */
export function goldenSplit(totalC, n) {
  if (n <= 1) return [totalC];
  const unit = totalC % 100 === 0 && totalC >= n * 300 ? 100 : 1;
  let gold = Math.round(totalC * GOLD_SHARE / unit) * unit;
  const w = Array.from({ length: n - 1 }, (_, i) => REST_W[i % REST_W.length]), sw = w.reduce((a, b) => a + b, 0);
  const restC = totalC - gold;
  const rest = w.map(x => Math.max(100, Math.floor(restC * x / sw / unit) * unit));
  let diff = restC - rest.reduce((a, b) => a + b, 0);
  const byW = w.map((x, i) => i).sort((a, b) => w[b] - w[a]);
  for (let k = 0; diff >= unit && k < 1000; k++) { rest[byW[k % byW.length]] += unit; diff -= unit; }
  gold += diff; // leftover cents (or the cost of the $1 floor) land on the golden gift
  // the golden gift must be the biggest one
  for (let k = 0; k < 1000; k++) { const m = Math.max(...rest); if (gold > m) break; const i = rest.indexOf(m); const d = Math.min(unit, m - 100); if (d <= 0) break; rest[i] -= d; gold += d; }
  return [gold, ...rest];
}
/** USD value of each gift in lobby order (before the start shuffle). Golden mode: index 0 is the golden gift. */
export function giftValues(room, n = giftCount(room)) {
  const h = room.host;
  if (n <= 0) return [];
  if (h.mode === 'golden') return goldenSplit(cents(h.total ?? (h.perGift ?? DEFAULT_PER_GIFT) * n), n).map(c => c / 100);
  if (h.mode === 'custom') { const a = h.amounts || []; return Array.from({ length: n }, (_, i) => a[i] ?? a[a.length - 1] ?? h.perGift ?? DEFAULT_PER_GIFT); }
  if (h.total == null) return Array(n).fill(h.perGift ?? DEFAULT_PER_GIFT);
  const c = cents(h.total), base = Math.floor(c / n), rem = c - base * n; // split to the cent, first gifts take the extra cents
  return Array.from({ length: n }, (_, i) => (base + (i < rem ? 1 : 0)) / 100);
}
/** A started gift's USD value (rooms saved before per-gift values use the old flat perGift). */
export const valueOf = (room, g) => g.value ?? room.host.perGift ?? DEFAULT_PER_GIFT;
export const sumUsd = a => a.reduce((x, v) => x + cents(v), 0) / 100;
/** Why the room cannot start yet (or null). */
export function budgetErr(room) {
  const n = room.players.length, g = giftCount(room);
  if (g < n) { const k = n - g; return `Add ${k} more gift${k === 1 ? '' : 's'} or remove players`; }
  if (g > GIFTS_MAX) return `${GIFTS_MAX} gifts max`;
  const v = giftValues(room, g);
  if (v.some(x => x < AMT_MIN)) return `Each gift needs at least $${AMT_MIN}. Raise the pot.`;
  if (v.some(x => x > AMT_MAX)) return `Each gift can be $${AMT_MAX} max. Lower the pot or add gifts.`;
  return null;
}
/** Tickers the gifts are drawn from: 'all' = the whole catalog, or the host's pick (catalog order). */
export function stockPool(room) { const st = room.host.stocks; return Array.isArray(st) && st.length ? FAMILY.filter(t => st.includes(t)) : FAMILY.slice(); }
/** n tickers from the pool: unique while possible, repeats only when n > pool size. */
function drawTickers(pool, n, r) { let out = []; while (out.length < n) out = out.concat(shuffle(pool, r)); return out.slice(0, n); }
/** Apply host settings {name, gifts, mode, total, amounts, perGift}. Only present fields change. */
export function setHost(room, m) {
  if (room.phase !== 'lobby') return { err: 'The game already started' };
  const h = room.host;
  if (m.name != null) h.name = String(m.name || h.name).slice(0, 20);
  if ('gifts' in m) h.gifts = m.gifts == null || m.gifts === 'auto' ? null : Math.max(GIFTS_MIN, Math.min(GIFTS_MAX, Math.round(+m.gifts) || GIFTS_MIN));
  if (m.perGift != null && m.mode == null && m.total === undefined) { h.perGift = Math.max(AMT_MIN, Math.min(100, +m.perGift || h.perGift)); h.mode = 'even'; h.total = null; } // legacy
  if (Array.isArray(m.amounts)) h.amounts = m.amounts.slice(0, GIFTS_MAX).map(v => Number.isFinite(+v) ? clampAmt(v) : DEFAULT_PER_GIFT);
  if (m.mode === 'even' || m.mode === 'custom' || m.mode === 'golden') {
    if (m.mode === 'custom' && h.mode !== 'custom' && !Array.isArray(m.amounts)) h.amounts = giftValues(room, giftCount(room) || GIFTS_MIN).map(v => clampAmt(Math.round(v) || AMT_MIN)); // start from the current split
    if (m.mode !== 'custom' && h.mode === 'custom' && m.total === undefined) h.total = sumUsd(giftValues(room, giftCount(room) || GIFTS_MIN)); // keep the pot size
    h.mode = m.mode;
  }
  if (m.stocks === 'all') h.stocks = 'all';
  else if (Array.isArray(m.stocks)) {
    const pick = [...new Set(m.stocks.map(t => String(t).toUpperCase()))];
    const bad = pick.filter(t => !STOCKS[t]);
    if (bad.length) return { err: 'Unknown stock ' + bad[0].slice(0, 8) };
    if (!pick.length) return { err: 'Pick at least 1 stock' };
    h.stocks = FAMILY.filter(t => pick.includes(t)); // an explicit pick stays a pick, even of all 12
  }
  if (m.total !== undefined) h.total = m.total == null ? null : Math.max(AMT_MIN * GIFTS_MIN, Math.min(AMT_MAX * GIFTS_MAX, cents(+m.total || 0) / 100 || AMT_MIN * GIFTS_MIN));
  return { ok: true };
}
/** Budget summary for clients. */
export function hostView(room) {
  const h = room.host, n = room.phase === 'lobby' ? giftCount(room) : room.gifts.length;
  const vals = room.phase === 'lobby' ? giftValues(room, n) : room.gifts.map(g => valueOf(room, g));
  const pot = sumUsd(vals);
  const gold = h.mode === 'golden' && n > 1 ? (room.phase === 'lobby' ? vals[0] : (room.gifts.find(g => g.golden) || {}).value ?? null) : null;
  return { ...h, gifts: h.gifts ?? null, mode: h.mode || 'even', giftCount: n, total: pot, setTotal: h.total ?? null, golden: gold,
    restMin: gold != null && room.phase === 'lobby' ? Math.min(...vals.slice(1)) : null, restMax: gold != null && room.phase === 'lobby' ? Math.max(...vals.slice(1)) : null,
    amounts: h.mode === 'custom' && room.phase === 'lobby' ? vals : (h.amounts || []).slice(0, GIFTS_MAX),
    each: n ? Math.floor(cents(pot) / n) / 100 : (h.perGift ?? DEFAULT_PER_GIFT), min: vals.length ? Math.min(...vals) : 0, max: vals.length ? Math.max(...vals) : 0,
    stocks: Array.isArray(h.stocks) ? h.stocks.slice() : 'all', repeats: n > stockPool(room).length,
    perGift: n ? Math.round(cents(pot) / n) / 100 : (h.perGift ?? DEFAULT_PER_GIFT) };
}

export function start(room, now = Date.now()) {
  if (room.phase !== 'lobby') return { err: 'Already started' };
  if (room.players.length < 3) return { err: 'Need at least 3 players' };
  const be = budgetErr(room); if (be) return { err: be };
  const r = mulberry(room.seed);
  const n = giftCount(room);
  const tickers = drawTickers(stockPool(room), n, r);
  const golden = room.host.mode === 'golden' && n > 1;
  const values = shuffle(giftValues(room, n).map((v, i) => ({ v, gold: golden && i === 0 })), r); // the host's list order does not tell which gift is which
  room.gifts = tickers.map((t, i) => ({ id: i, ticker: t, value: values[i].v, golden: values[i].gold, wrap: WRAPS[i % WRAPS.length], owner: null, open: false, steals: 0, locked: false }));
  room.order = shuffle(room.players.map(p => p.id), r);
  room.turnIdx = 0; room.round = 1;
  room.phase = 'play';
  room.noStealBack = null; room.finalSwap = false; room.log = [];
  setChooser(room, room.order[0], now);
  pushEv(room, { type: 'start' });
  return { ok: true };
}

function setChooser(room, pid, now, ms = TURN_MS) { room.chooser = pid; room.turnMs = ms; room.deadline = now + ms; }
function pushEv(room, ev) { ev.id = ++room.evId; room.events.push(ev); if (room.events.length > 30) room.events.shift(); return ev; }
const holding = (room, pid) => room.gifts.find(g => g.owner === pid);

export function stealable(room, pid) {
  return room.gifts.filter(g => g.open && g.owner && g.owner !== pid && !g.locked && g.id !== room.noStealBack);
}

/** Gifts the first player may take in the final swap. */
export function swappable(room, pid) {
  return room.gifts.filter(g => g.open && g.owner && g.owner !== pid && !g.locked);
}

export function act(room, pid, action, now = Date.now()) {
  if (room.phase !== 'play') return { err: 'Not playing' };
  if (pid !== room.chooser) return { err: 'Not your turn' };
  const g = room.gifts.find(x => x.id === action.gift);
  if (room.finalSwap) {
    if (action.type === 'keep') { pushEv(room, { type: 'keep', pid, auto: !!action.auto }); end(room, now); return { ok: true }; }
    if (action.type === 'swap' || action.type === 'steal') {
      if (!g || !swappable(room, pid).includes(g)) return { err: g && g.locked ? 'That gift is locked' : 'Cannot swap for that' };
      const mine = holding(room, pid), victim = g.owner;
      g.owner = pid; g.steals++; if (mine) mine.owner = victim;
      (room.log ||= []).push({ type: 'swap', pid, from: victim, ticker: g.ticker, gift: g.id, mine: mine ? mine.id : null });
      pushEv(room, { type: 'swap', pid, from: victim, gift: g.id, ticker: g.ticker, mine: mine ? mine.id : null, myTicker: mine ? mine.ticker : null });
      end(room, now);
      return { ok: true };
    }
    return { err: 'Final swap: keep yours or swap' };
  }
  if (action.type === 'keep') return { err: 'Unwrap or steal' };
  if (action.type === 'unwrap') {
    const target = g || room.gifts.find(x => !x.open);
    if (!target || target.open) return { err: 'That gift is already open' };
    target.open = true; target.owner = pid;
    pushEv(room, { type: 'unwrap', pid, gift: target.id, ticker: target.ticker });
    advance(room, now);
    return { ok: true };
  }
  if (action.type === 'steal') {
    if (!g || !stealable(room, pid).includes(g)) return { err: g && g.id === room.noStealBack ? 'No steal-back this turn' : g && g.locked ? 'That gift is locked' : 'Cannot steal that' };
    const victim = g.owner;
    g.owner = pid; g.steals++;
    if (g.steals >= MAX_STEALS) g.locked = true;
    (room.log ||= []).push({ type: 'steal', pid, from: victim, ticker: g.ticker, gift: g.id, locked: g.locked });
    pushEv(room, { type: 'steal', pid, from: victim, gift: g.id, ticker: g.ticker, locked: g.locked });
    room.noStealBack = g.id; // the victim may not take it straight back
    setChooser(room, victim, now);
    return { ok: true };
  }
  return { err: 'Unknown action' };
}

function advance(room, now) {
  room.noStealBack = null;
  // next player in order who holds nothing
  for (let i = room.turnIdx + 1; i < room.order.length; i++) {
    if (!holding(room, room.order[i])) { room.turnIdx = i; room.round = i + 1; setChooser(room, room.order[i], now); return; }
  }
  // classic rule: the first player (who never got to steal) gets one final swap
  const first = room.order[0], mine = holding(room, first);
  if (!room.finalSwap && room.order.length > 1 && mine && !mine.locked && swappable(room, first).length) {
    room.finalSwap = true; room.noStealBack = null;
    setChooser(room, first, now, FINAL_MS);
    pushEv(room, { type: 'final', pid: first });
    return;
  }
  end(room, now);
}

function end(room, now) {
  room.phase = 'end'; room.chooser = null; room.deadline = 0; room.endedAt = now; room.finalSwap = false;
  pushEv(room, { type: 'end' });
}

/* ---------- bots ---------- */
// How much a bot wants an opened gift: mostly dollars, a bit of the (demo) 12-month move, a bit of mood.
export function botScore(room, g, rand = Math.random) {
  const ret = (STOCKS[g.ticker] || {}).ret || 0;
  return valueOf(room, g) * (1 + ret / 250) * (0.85 + rand() * 0.3);
}
/** What a still-wrapped gift is worth on average (everyone can work this out from the pot and the opened gifts). */
function wrappedAvg(room) {
  const w = room.gifts.filter(g => !g.open); if (!w.length) return 0;
  return w.reduce((a, g) => a + valueOf(room, g), 0) / w.length;
}
/** The bot's move: {type:'steal'|'unwrap'|'swap'|'keep', gift}. Never targets locked or no-steal-back gifts. */
export function botMove(room, pid, rand = Math.random) {
  if (room.finalSwap) {
    const mine = holding(room, pid), myS = mine ? botScore(room, mine, () => 0.5) : 0;
    const best = swappable(room, pid).map(g => ({ g, s: botScore(room, g, rand) })).sort((a, b) => b.s - a.s)[0];
    return best && best.s > myS * 1.15 ? { type: 'swap', gift: best.g.id } : { type: 'keep' };
  }
  const wrapped = room.gifts.filter(g => !g.open);
  const best = stealable(room, pid).map(g => ({ g, s: botScore(room, g, rand) })).sort((a, b) => b.s - a.s)[0];
  if (best && (!wrapped.length || best.s > wrappedAvg(room) * (1.0 + rand() * 0.5))) return { type: 'steal', gift: best.g.id };
  return { type: 'unwrap', gift: wrapped[Math.floor(rand() * wrapped.length)].id };
}

// Called on a timer: bots act, timeouts auto-UNWRAP (never steal for a human) or keep in the final swap.
// A disconnected chooser only gets AFK_MS, so one dead phone does not stall the room.
export function tick(room, now = Date.now(), rand = Math.random) {
  if (room.phase !== 'play') return false;
  for (const q of room.players) { if (q.connected === false && !q.bot) q.awayAt ??= now; else if (q.awayAt != null) delete q.awayAt; }
  const p = room.players.find(p => p.id === room.chooser);
  if (!p) return false;
  const waited = now - (room.deadline - (room.turnMs || TURN_MS));
  if (p.bot && waited > (room.botDelay ?? 2600)) { act(room, p.id, botMove(room, p.id, rand), now); return true; }
  if (now > room.deadline || (!p.bot && p.awayAt != null && now - Math.max(p.awayAt, room.deadline - (room.turnMs || TURN_MS)) > AFK_MS)) {
    if (room.finalSwap) { act(room, p.id, { type: 'keep', auto: true }, now); return true; }
    const wrapped = room.gifts.filter(g => !g.open);
    act(room, p.id, { type: 'unwrap', gift: wrapped[Math.floor(rand() * wrapped.length)].id, auto: true }, now);
    return true;
  }
  return false;
}
/** Deadline the clients should count down to (shorter while the chooser is away). */
function shownDeadline(room) {
  const p = room.players.find(q => q.id === room.chooser);
  if (p && !p.bot && p.awayAt != null) return Math.min(room.deadline, Math.max(p.awayAt, room.deadline - (room.turnMs || TURN_MS)) + AFK_MS);
  return room.deadline;
}

/** End-of-game awards, worked out from the final table and the steal log. */
export function awards(room) {
  if (room.phase !== 'end') return null;
  const held = room.gifts.filter(g => g.open && g.owner);
  if (!held.length) return null;
  const ret = g => (STOCKS[g.ticker] || {}).ret || 0;
  const plain = held.filter(g => !g.golden); // the golden gift gets its own award
  const best = (plain.length ? plain : held).slice().sort((a, b) => valueOf(room, b) - valueOf(room, a) || ret(b) - ret(a))[0];
  const stolen = held.slice().sort((a, b) => b.steals - a.steals || valueOf(room, b) - valueOf(room, a))[0];
  const by = {}; for (const l of room.log || []) by[l.pid] = (by[l.pid] || 0) + 1;
  const thief = Object.entries(by).sort((a, b) => b[1] - a[1])[0];
  const gold = room.gifts.find(g => g.golden && g.open);
  return {
    best: { gift: best.id, pid: best.owner, ticker: best.ticker, value: valueOf(room, best) },
    mostStolen: stolen.steals ? { gift: stolen.id, pid: stolen.owner, ticker: stolen.ticker, steals: stolen.steals } : null,
    thief: thief ? { pid: thief[0], steals: thief[1] } : null,
    golden: gold ? { gift: gold.id, pid: gold.owner, ticker: gold.ticker, value: valueOf(room, gold) } : null,
  };
}

// What clients see. Wrapped gifts hide their ticker.
export function view(room, now = Date.now()) {
  return {
    code: room.code, hostPid: room.hostPid || null, phase: room.phase, round: room.round, total: room.players.length,
    chooser: room.chooser, msLeft: room.deadline ? Math.max(0, shownDeadline(room) - now) : 0, turnMs: room.turnMs || TURN_MS, finalSwap: !!room.finalSwap,
    noStealBack: room.noStealBack, maxSteals: MAX_STEALS,
    host: hostView(room),
    players: room.players.map(p => ({ id: p.id, name: p.name, color: p.color, bot: p.bot, connected: p.connected, hat: p.hat, us: p.us })),
    order: room.order,
    gifts: room.gifts.map(g => g.open
      ? { id: g.id, open: true, ticker: g.ticker, ...STOCKS[g.ticker], value: valueOf(room, g), golden: !!g.golden, owner: g.owner, steals: g.steals, locked: g.locked, wrap: g.wrap }
      : { id: g.id, open: false, wrap: g.wrap }),
    leftover: room.phase === 'end' ? room.gifts.filter(g => !g.open).length : 0, // unopened gifts go back to the host
    events: room.events.slice(-8),
    awards: awards(room), log: room.phase === 'end' ? (room.log || []).slice(-12) : undefined,
  };
}
