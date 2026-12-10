// node test-game.mjs : simulates many games and checks the rules hold
// Covers: gifts == players, gifts > players (leftovers), even split of a total, custom uneven amounts.
import * as G from './server/game.mjs';
let games = 0, steals = 0, locks = 0, extra = 0, uneven = 0, picked = 0;
const fail = m => { throw new Error(m); };
const cents = v => Math.round(v * 100);
for (let s = 1; s <= 2000; s++) {
  const r = G.createRoom('TEST', { seed: s });
  const n = 3 + (s % 10);
  for (let i = 0; i < n; i++) G.addBot(r, i);
  r.botDelay = 0;
  // budget variants: 0 match players + legacy $10, 1 more gifts + even total, 2 more gifts + custom, 3 match players + custom
  const kind = s % 4, rnd0 = G.mulberry(s * 13);
  const gifts = kind === 1 || kind === 2 ? Math.min(G.GIFTS_MAX, n + Math.floor(rnd0() * (G.GIFTS_MAX - n + 1))) : null;
  if (gifts != null) G.setHost(r, { gifts });
  // stock pick: every 3rd game picks a random subset (1..6 tickers), often fewer than the gifts
  const pick = s % 3 === 0 ? G.FAMILY.filter(() => rnd0() < 0.3).slice(0, 1 + (s % 6)) : null;
  if (pick && pick.length) G.setHost(r, { stocks: pick }); else if (pick) G.setHost(r, { stocks: [G.FAMILY[s % 12]] });
  const count = G.giftCount(r);
  let want;
  if (kind === 1) { const total = 30 + Math.floor(rnd0() * 9000) / 100; G.setHost(r, { mode: 'even', total }); want = total; }
  else if (kind === 2 || kind === 3) { const amounts = Array.from({ length: count }, () => [1, 5, 10, 25, 50, 7.5, 500][Math.floor(rnd0() * 7)]); G.setHost(r, { mode: 'custom', amounts }); want = G.sumUsd(amounts); uneven++; }
  else want = 10 * count;
  if (cents(G.hostView(r).total) !== cents(want)) fail(`lobby pot ${G.hostView(r).total} != ${want}, seed ${s}`);
  const st = G.start(r, 0); if (st.err) fail(st.err + ' seed ' + s);
  if (r.gifts.length !== count) fail('gift count, seed ' + s);
  const pool = G.stockPool(r), uniq = new Set(r.gifts.map(g => g.ticker)).size;
  if (r.gifts.some(g => !pool.includes(g.ticker))) fail('ticker outside the picked stocks, seed ' + s);
  if (uniq !== Math.min(count, pool.length)) fail(`tickers not unique while possible (${uniq} of ${pool.length} for ${count}), seed ${s}`);
  if (pool.length < count) { picked++; if (!G.hostView(r).repeats) fail('repeats flag'); }
  if (cents(G.sumUsd(r.gifts.map(g => g.value))) !== cents(want)) fail(`gift values sum ${G.sumUsd(r.gifts.map(g => g.value))} != ${want}, seed ${s}`);
  if (r.gifts.some(g => g.value < G.AMT_MIN || g.value > G.AMT_MAX)) fail('value out of range, seed ' + s);
  if (G.view(r).gifts.some(g => !g.open && (g.value != null || g.ticker))) fail('wrapped gift leaks value/ticker, seed ' + s);
  let t = 1, guard = 0; const rnd = G.mulberry(s * 7);
  while (r.phase === 'play') {
    t += 3000; G.tick(r, t, rnd);
    if (++guard > 500) fail('no end, seed ' + s);
    // invariants
    const owners = r.gifts.filter(g => g.owner).map(g => g.owner);
    if (new Set(owners).size !== owners.length) fail('someone holds 2 gifts, seed ' + s);
    for (const g of r.gifts) if (g.steals > G.MAX_STEALS) fail('too many steals');
    for (const g of r.gifts) if (!g.open && g.owner) fail('wrapped gift has an owner');
  }
  const held = r.gifts.filter(g => g.owner);
  if (held.length !== n || new Set(held.map(g => g.owner)).size !== n) fail('end state wrong, seed ' + s);
  if (r.players.some(p => !r.gifts.some(g => g.owner === p.id && g.open))) fail('a player ends without an opened gift, seed ' + s);
  const v = G.view(r);
  if (v.leftover !== count - n || r.gifts.filter(g => !g.open).length !== count - n) fail(`leftover ${v.leftover} != ${count - n}, seed ${s}`);
  if (v.gifts.filter(g => g.open).some(g => g.value !== r.gifts[g.id].value)) fail('open gift value in view, seed ' + s);
  extra += count - n;
  steals += r.gifts.reduce((a, g) => a + g.steals, 0); locks += r.gifts.filter(g => g.locked).length; games++;
}
// rule checks by hand
const assert = (c, m) => { if (!c) fail('assert: ' + m); };
const r = G.createRoom('RULE', { seed: 3 });
['A', 'B', 'C'].forEach(n => G.addPlayer(r, { id: n, name: n }));
G.start(r, 0);
const first = r.chooser;
assert(G.act(r, 'nobody', { type: 'unwrap' }).err, 'only chooser');
G.act(r, first, { type: 'unwrap', gift: 0 }, 1);
const second = r.chooser;
const res = G.act(r, second, { type: 'steal', gift: 0 }, 2);
assert(res.ok && r.chooser === first, 'robbed picks next');
assert(G.act(r, first, { type: 'steal', gift: 0 }, 3).err === 'No steal-back this turn', 'no steal-back');
const v = G.view(r);
assert(v.gifts.filter(g => !g.open).every(g => !g.ticker && g.value == null), 'wrapped tickers and values hidden');
// timeout auto-unwraps
const before = r.gifts.filter(g => g.open).length;
G.tick(r, 10 + G.TURN_MS + 5, () => 0);
assert(r.gifts.filter(g => g.open).length === before + 1, 'timeout unwraps');

// budget settings
const b = G.createRoom('BUDG', { seed: 9 });
['A', 'B', 'C', 'D'].forEach(n => G.addPlayer(b, { id: n, name: n }));
assert(G.hostView(b).giftCount === 4 && G.hostView(b).total === 40, 'default: match players, $10 each');
G.setHost(b, { gifts: 3 });
assert(G.start(b, 0).err === 'Add 1 more gift or remove players', 'gifts < players blocks start: ' + G.start(b, 0).err);
G.setHost(b, { gifts: 99 }); assert(b.host.gifts === G.GIFTS_MAX, 'gifts clamp max');
G.setHost(b, { gifts: 1 }); assert(b.host.gifts === G.GIFTS_MIN, 'gifts clamp min');
G.setHost(b, { gifts: 6, mode: 'even', total: 100 });
const hv = G.hostView(b);
assert(hv.giftCount === 6 && hv.total === 100 && hv.min === 16.66 && hv.max === 16.67, 'even split to the cent ' + JSON.stringify(hv));
G.setHost(b, { mode: 'custom' });
assert(b.host.amounts.length === 6 && b.host.amounts.every(x => x === 17), 'switching to custom starts from the rounded even split ' + b.host.amounts);
G.setHost(b, { amounts: [5, 10, 25, 50, 5, 5] });
assert(G.hostView(b).total === 100, 'custom total');
G.setHost(b, { amounts: [0, 900, 'x', 2.345] });
assert(JSON.stringify(b.host.amounts) === '[1,500,10,2.35]', 'amounts clamp ' + b.host.amounts);
assert(JSON.stringify(G.giftValues(b)) === '[1,500,10,2.35,2.35,2.35]', 'custom list pads with the last amount ' + G.giftValues(b));
G.setHost(b, { perGift: 20 });
assert(b.host.mode === 'even' && G.hostView(b).total === 120, 'legacy {perGift} still works');
G.setHost(b, { gifts: null });
assert(G.hostView(b).giftCount === 4, 'back to match players');
G.setHost(b, { gifts: 12, mode: 'even', total: 6 });
assert(/at least \$1/.test(G.start(b, 0).err || ''), 'too small per gift blocks start');
G.setHost(b, { gifts: 6, mode: 'custom', amounts: [5, 10, 25, 50, 5, 5] });
assert(G.start(b, 0).ok && b.gifts.length === 6, '4 players, 6 gifts starts');
assert(JSON.stringify(b.gifts.map(g => g.value).sort((x, y) => x - y)) === '[5,5,5,10,25,50]', 'values shuffled onto gifts');
assert(G.setHost(b, { gifts: 3 }).err, 'no settings changes after start');
// stock picks
const k = G.createRoom('PICK', { seed: 4 });
['A', 'B', 'C'].forEach(n => G.addPlayer(k, { id: n, name: n }));
assert(G.hostView(k).stocks === 'all' && G.stockPool(k).length === 12, 'default all stocks');
assert(G.setHost(k, { stocks: ['NVDA', 'FAKE'] }).err === 'Unknown stock FAKE' && G.hostView(k).stocks === 'all', 'unknown ticker rejected');
assert(G.setHost(k, { stocks: [] }).err === 'Pick at least 1 stock', 'empty pick rejected');
G.setHost(k, { stocks: ['tsla', 'NVDA', 'NVDA'] });
assert(JSON.stringify(G.hostView(k).stocks) === '["NVDA","TSLA"]', 'pick normalized ' + G.hostView(k).stocks);
G.setHost(k, { stocks: G.FAMILY }); assert(G.hostView(k).stocks.length === 12 && G.stockPool(k).length === 12, 'picking all 12 stays a pick');
G.setHost(k, { stocks: 'all' }); assert(G.hostView(k).stocks === 'all', 'back to all');
G.setHost(k, { stocks: ['AAPL'], gifts: 5 });
assert(G.hostView(k).repeats && G.start(k, 0).ok && k.gifts.every(g => g.ticker === 'AAPL'), '1 stock, 5 gifts: all AAPL');
// old saved room (no per-gift values) still renders
const old = G.createRoom('OLD1', { seed: 1 });
['A', 'B', 'C'].forEach(n => G.addPlayer(old, { id: n, name: n }));
G.start(old, 0); old.gifts.forEach(g => delete g.value); delete old.host.mode; old.host.perGift = 10;
assert(G.view(old).host.total === 30, 'old room pot from perGift');
console.log(`OK ${games} games (${uneven} with uneven amounts, ${extra} leftover gifts total, ${picked} with fewer picked stocks than gifts), avg steals ${(steals / games).toFixed(2)}, locks ${locks}, budget checks pass`);
