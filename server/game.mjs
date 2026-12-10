// Stockjack game core: pure, no I/O. Used by the Node server (and later a Durable Object).
// White Elephant with tokenized stocks: unwrap a hidden gift or steal an opened one.
// Rules: max 3 steals per gift (3rd thief keeps it), no immediate steal-back,
// the robbed player picks next, game ends when everyone holds a gift.
// The host picks the number of gifts (>= players, leftovers go back to the host) and the
// budget: split a total evenly, or set each gift's amount. Each gift has its own USD value.

export const MAX_STEALS = 3;
export const TURN_MS = 30000;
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
    host: { name: opts.hostName || 'Host', perGift: opts.perGift ?? DEFAULT_PER_GIFT, gifts: null, mode: 'even', total: null, amounts: [], stocks: 'all', funded: false, chain: 'base-sepolia' },
    players: [], gifts: [], order: [], turnIdx: 0, chooser: null, noStealBack: null,
    deadline: 0, events: [], evId: 0, round: 0,
  };
}

export function addPlayer(room, { id, name, bot = false, us = false }) {
  if (room.phase !== 'lobby') return { err: 'Game already started' };
  if (room.players.length >= 12) return { err: 'Room is full (12 max)' };
  name = String(name || '').trim().slice(0, 14) || 'Guest';
  const taken = new Set(room.players.map(p => p.name.toLowerCase()));
  let n = name, k = 2; while (taken.has(n.toLowerCase())) n = `${name} ${k++}`;
  const used = new Set(room.players.map(p => p.color));
  const color = BEAN_COLORS.find(c => !used.has(c)) || BEAN_COLORS[room.players.length % BEAN_COLORS.length];
  const p = { id, name: n, color, bot, us: !!us, connected: true, hat: room.players.length % 8 };
  room.players.push(p);
  pushEv(room, { type: 'join', pid: id });
  return { player: p };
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
/** USD value of each gift in lobby order (before the start shuffle). */
export function giftValues(room, n = giftCount(room)) {
  const h = room.host;
  if (n <= 0) return [];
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
  if (m.mode === 'even' || m.mode === 'custom') {
    if (m.mode === 'custom' && h.mode !== 'custom' && !Array.isArray(m.amounts)) h.amounts = giftValues(room, giftCount(room) || GIFTS_MIN).map(v => clampAmt(Math.round(v) || AMT_MIN)); // start from the even split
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
  return { ...h, gifts: h.gifts ?? null, mode: h.mode || 'even', giftCount: n, total: pot, setTotal: h.total ?? null,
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
  const values = shuffle(giftValues(room, n), r); // the host's list order does not tell which gift is which
  room.gifts = tickers.map((t, i) => ({ id: i, ticker: t, value: values[i], wrap: WRAPS[i % WRAPS.length], owner: null, open: false, steals: 0, locked: false }));
  room.order = shuffle(room.players.map(p => p.id), r);
  room.turnIdx = 0; room.round = 1;
  room.phase = 'play';
  room.noStealBack = null;
  setChooser(room, room.order[0], now);
  pushEv(room, { type: 'start' });
  return { ok: true };
}

function setChooser(room, pid, now) { room.chooser = pid; room.deadline = now + TURN_MS; }
function pushEv(room, ev) { ev.id = ++room.evId; room.events.push(ev); if (room.events.length > 30) room.events.shift(); return ev; }
const holding = (room, pid) => room.gifts.find(g => g.owner === pid);

export function stealable(room, pid) {
  return room.gifts.filter(g => g.open && g.owner && g.owner !== pid && !g.locked && g.id !== room.noStealBack);
}

export function act(room, pid, action, now = Date.now()) {
  if (room.phase !== 'play') return { err: 'Not playing' };
  if (pid !== room.chooser) return { err: 'Not your turn' };
  const g = room.gifts.find(x => x.id === action.gift);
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
  end(room, now);
}

function end(room, now) {
  room.phase = 'end'; room.chooser = null; room.deadline = 0; room.endedAt = now;
  pushEv(room, { type: 'end' });
}

// Called on a timer: bots act, timeouts auto-UNWRAP (never steal for a human).
export function tick(room, now = Date.now(), rand = Math.random) {
  if (room.phase !== 'play') return false;
  const p = room.players.find(p => p.id === room.chooser);
  if (!p) return false;
  const waited = now - (room.deadline - TURN_MS);
  if (p.bot && waited > (room.botDelay ?? 2600)) {
    const opts = stealable(room, p.id).sort((a, b) => STOCKS[b.ticker].ret - STOCKS[a.ticker].ret);
    const wrapped = room.gifts.filter(g => !g.open);
    const doSteal = opts.length && (wrapped.length === 0 || rand() < 0.45);
    if (doSteal) act(room, p.id, { type: 'steal', gift: opts[0].id }, now);
    else act(room, p.id, { type: 'unwrap', gift: wrapped[Math.floor(rand() * wrapped.length)].id }, now);
    return true;
  }
  if (now > room.deadline) {
    const wrapped = room.gifts.filter(g => !g.open);
    act(room, p.id, { type: 'unwrap', gift: wrapped[Math.floor(rand() * wrapped.length)].id, auto: true }, now);
    return true;
  }
  return false;
}

// What clients see. Wrapped gifts hide their ticker.
export function view(room, now = Date.now()) {
  return {
    code: room.code, hostPid: room.hostPid || null, phase: room.phase, round: room.round, total: room.players.length,
    chooser: room.chooser, msLeft: room.deadline ? Math.max(0, room.deadline - now) : 0, turnMs: TURN_MS,
    noStealBack: room.noStealBack, maxSteals: MAX_STEALS,
    host: hostView(room),
    players: room.players.map(p => ({ id: p.id, name: p.name, color: p.color, bot: p.bot, connected: p.connected, hat: p.hat, us: p.us })),
    order: room.order,
    gifts: room.gifts.map(g => g.open
      ? { id: g.id, open: true, ticker: g.ticker, ...STOCKS[g.ticker], value: valueOf(room, g), owner: g.owner, steals: g.steals, locked: g.locked, wrap: g.wrap }
      : { id: g.id, open: false, wrap: g.wrap }),
    leftover: room.phase === 'end' ? room.gifts.filter(g => !g.open).length : 0, // unopened gifts go back to the host
    events: room.events.slice(-8),
  };
}
