// node test-game.mjs : simulates many games and checks the rules hold
// Covers: gifts == players, gifts > players (leftovers), golden gift (default), even split, custom amounts,
// the first player's final swap, value-based bots, and the short timer for a disconnected chooser.
import * as G from './server/game.mjs';
let games = 0, steals = 0, locks = 0, extra = 0, uneven = 0, picked = 0, goldenGames = 0, finals = 0, swaps = 0;
const fail = m => { throw new Error(m); };
const cents = v => Math.round(v * 100);
for (let s = 1; s <= 2000; s++) {
  const r = G.createRoom('TEST', { seed: s });
  const n = 3 + (s % 10);
  for (let i = 0; i < n; i++) G.addBot(r, i);
  r.botDelay = 0;
  // budget variants: 0 match players + default golden gift at $10 a head, 1 more gifts + even total, 2 more gifts + custom, 3 match players + custom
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
  if (G.view(r).gifts.some(g => !g.open && (g.value != null || g.ticker || g.golden != null))) fail('wrapped gift leaks value/ticker/golden, seed ' + s);
  const golds = r.gifts.filter(g => g.golden);
  if (kind === 0) {
    goldenGames++;
    if (golds.length !== 1) fail('golden mode needs exactly 1 golden gift, seed ' + s);
    if (r.gifts.some(g => !g.golden && g.value >= golds[0].value)) fail('golden gift is not the biggest, seed ' + s);
    if (golds[0].value < 0.3 * want || golds[0].value > 0.5 * want) fail(`golden share off: ${golds[0].value} of ${want}, seed ${s}`);
    if (new Set(r.gifts.filter(g => !g.golden).map(g => g.value)).size < Math.min(2, count - 1)) fail('the rest should be uneven, seed ' + s);
  } else if (golds.length) fail('golden gift outside golden mode, seed ' + s);
  let t = 1, guard = 0; const rnd = G.mulberry(s * 7);
  while (r.phase === 'play') {
    t += 3000; G.tick(r, t, rnd);
    if (++guard > 500) fail('no end, seed ' + s);
    // invariants
    const owners = r.gifts.filter(g => g.owner).map(g => g.owner);
    if (new Set(owners).size !== owners.length) fail('someone holds 2 gifts, seed ' + s);
    for (const g of r.gifts) if (g.steals > G.MAX_STEALS) fail('too many steals');
    for (const g of r.gifts) if (!g.open && g.owner) fail('wrapped gift has an owner');
    if (r.finalSwap) {
      if (r.chooser !== r.order[0]) fail('final swap belongs to player 1, seed ' + s);
      if (r.gifts.some(g => g.owner && !g.open)) fail('final swap before every gift is opened');
      if (r.players.some(p => !r.gifts.some(g => g.owner === p.id))) fail('final swap while someone holds nothing, seed ' + s);
    }
  }
  const evTypes = r.events.map(e => e.type);
  if (evTypes.includes('final')) { finals++; if (!evTypes.includes('swap') && !evTypes.includes('keep')) fail('final swap without an outcome, seed ' + s); }
  if (evTypes.includes('swap')) swaps++;
  const aw = G.view(r).awards;
  const plainHeld = r.gifts.filter(g => g.owner && !g.golden);
  if (!aw || !aw.best || aw.best.value !== Math.max(...(plainHeld.length ? plainHeld : r.gifts.filter(g => g.owner)).map(g => g.value))) fail('best gift award (golden excluded), seed ' + s);
  if (kind === 0 && (!aw.golden || aw.golden.pid !== golds[0].owner) && golds[0].open) fail('golden award, seed ' + s);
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
assert(G.act(r, first, { type: 'keep' }).err, 'no keep outside the final swap');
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

// final swap: player 1 may swap with any unlocked gift once the last gift is open
const fs0 = (seed) => { const f = G.createRoom('FINL', { seed }); ['A', 'B', 'C'].forEach(n => G.addPlayer(f, { id: n, name: n })); G.start(f, 0); let t = 1; while (!f.finalSwap && f.phase === 'play') G.act(f, f.chooser, { type: 'unwrap' }, t++); return f; };
let f = fs0(5);
assert(f.phase === 'play' && f.finalSwap && f.chooser === f.order[0], 'final swap after the last unwrap');
assert(G.view(f).finalSwap === true && G.view(f).turnMs === G.FINAL_MS, 'final swap in view');
assert(G.act(f, f.order[1], { type: 'keep' }).err === 'Not your turn', 'only player 1 swaps');
assert(G.act(f, f.chooser, { type: 'unwrap' }).err, 'no unwrap in the final swap');
const p1 = f.order[0], mine = f.gifts.find(g => g.owner === p1), other = f.gifts.find(g => g.owner === f.order[2]);
assert(G.act(f, p1, { type: 'swap', gift: other.id }, 10).ok && f.phase === 'end', 'swap ends the game');
assert(other.owner === p1 && mine.owner === f.order[2], 'swap trades the two gifts');
assert(f.events.some(e => e.type === 'swap' && e.pid === p1 && e.from === f.order[2]) && G.view(f).awards.thief.pid === p1, 'swap event + thief award');
f = fs0(6); assert(G.act(f, f.chooser, { type: 'keep' }, 10).ok && f.phase === 'end', 'keep ends the game');
f = fs0(7); G.tick(f, 10 + G.FINAL_MS + 5, () => 0); assert(f.phase === 'end' && f.events.some(e => e.type === 'keep' && e.auto), 'final swap timeout keeps');
f = fs0(8); f.gifts.find(g => g.owner !== f.order[0]).locked = true; f.gifts.filter(g => g.owner !== f.order[0]).forEach(g => g.locked = true);
assert(G.act(f, f.chooser, { type: 'swap', gift: f.gifts.find(g => g.owner === f.order[1]).id }).err === 'That gift is locked', 'locked gifts cannot be swapped');
// no final swap when player 1 holds a locked gift
f = G.createRoom('LOCK', { seed: 2 }); ['A', 'B', 'C'].forEach(n => G.addPlayer(f, { id: n, name: n })); G.start(f, 0);
G.act(f, f.chooser, { type: 'unwrap' }, 1); f.gifts.find(g => g.owner === f.order[0]).locked = true;
while (f.phase === 'play') G.act(f, f.chooser, { type: 'unwrap' }, 2);
assert(!f.events.some(e => e.type === 'final'), 'locked gift: no final swap');

// AFK: a disconnected chooser gets AFK_MS, a connected one the full turn
f = G.createRoom('AFK1', { seed: 3 }); ['A', 'B', 'C'].forEach(n => G.addPlayer(f, { id: n, name: n })); G.start(f, 0);
const ch = f.chooser; G.tick(f, G.AFK_MS + 100, () => 0); assert(f.chooser === ch, 'connected chooser keeps the full timer');
f.players.find(p => p.id === ch).connected = false; G.tick(f, G.AFK_MS + 200, () => 0);
assert(f.chooser === ch && G.view(f, G.AFK_MS + 300).msLeft <= G.AFK_MS, 'away chooser timer is shortened in view');
G.tick(f, 2 * G.AFK_MS + 300, () => 0); assert(f.chooser !== ch && f.gifts.some(g => g.owner === ch), 'away chooser auto-unwraps after AFK_MS');

// bots: steal by dollars, never a locked or no-steal-back gift
f = G.createRoom('BOTS', { seed: 4 }); ['A', 'B', 'C', 'D', 'E'].forEach(n => G.addPlayer(f, { id: n, name: n, bot: true })); G.setHost(f, { mode: 'even' }); G.start(f, 0);
const [g0, g1, g2] = f.gifts; Object.assign(g0, { open: true, owner: 'A', value: 50 }); Object.assign(g1, { open: true, owner: 'B', value: 2 }); Object.assign(g2, { open: true, owner: 'C', value: 9 });
f.gifts.slice(3).forEach(g => g.value = 3); f.chooser = 'D';
let picks = { [g0.id]: 0, [g1.id]: 0, [g2.id]: 0, unwrap: 0 }; const rr = G.mulberry(77);
for (let i = 0; i < 400; i++) { const m = G.botMove(f, 'D', rr); picks[m.type === 'unwrap' ? 'unwrap' : m.gift]++; }
assert(picks[g0.id] > 360 && picks[g1.id] === 0, 'bots go for the $50 gift ' + JSON.stringify(picks));
g0.locked = true; picks = { [g0.id]: 0, [g1.id]: 0, [g2.id]: 0, unwrap: 0 };
for (let i = 0; i < 400; i++) { const m = G.botMove(f, 'D', rr); picks[m.type === 'unwrap' ? 'unwrap' : m.gift]++; }
assert(picks[g0.id] === 0 && picks[g2.id] > 100, 'locked gift is never targeted ' + JSON.stringify(picks));
f.noStealBack = g2.id; picks = { [g0.id]: 0, [g1.id]: 0, [g2.id]: 0, unwrap: 0 };
for (let i = 0; i < 400; i++) { const m = G.botMove(f, 'D', rr); picks[m.type === 'unwrap' ? 'unwrap' : m.gift]++; }
assert(picks[g2.id] === 0 && picks.unwrap > 300, 'no-steal-back gift is never targeted ' + JSON.stringify(picks));

// golden split shapes
for (const [tot, n] of [[30, 3], [40, 4], [80, 8], [120, 12], [3, 3], [37.5, 5], [1000, 12], [6000, 12]]) {
  const v = G.goldenSplit(Math.round(tot * 100), n);
  assert(v.length === n && v.reduce((a, b) => a + b, 0) === Math.round(tot * 100), `golden split sums ${tot}/${n}: ${v}`);
  assert(v.slice(1).every(x => x >= 100 && x < v[0]) || tot < 3 * n * 0.5 + 1, `golden split shape ${tot}/${n}: ${v}`);
}

// budget settings
const b = G.createRoom('BUDG', { seed: 9 });
['A', 'B', 'C', 'D'].forEach(n => G.addPlayer(b, { id: n, name: n }));
assert(G.hostView(b).mode === 'golden' && G.hostView(b).giftCount === 4 && G.hostView(b).total === 40, 'default: golden gift, match players, $10 a head');
assert(G.hostView(b).golden === 16 && G.hostView(b).max === 16 && G.hostView(b).restMin >= 1 && G.hostView(b).restMax < 16, 'golden preset in host view ' + JSON.stringify(G.hostView(b)));
G.setHost(b, { total: 100 }); assert(G.hostView(b).mode === 'golden' && G.hostView(b).golden === 40, 'golden follows the pot');
G.setHost(b, { mode: 'even', total: null });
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
console.log(`OK ${games} games (${goldenGames} golden, ${uneven} with uneven amounts, ${extra} leftover gifts total, ${picked} with fewer picked stocks than gifts), avg steals ${(steals / games).toFixed(2)}, locks ${locks}, final swaps ${finals} (${swaps} swapped), budget/final swap/AFK/bot checks pass`);
