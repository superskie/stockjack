// node test-game.mjs : simulates many games and checks the rules hold
import * as G from './server/game.mjs';
let games = 0, steals = 0, locks = 0;
for (let s = 1; s <= 2000; s++) {
  const r = G.createRoom('TEST', { seed: s });
  const n = 3 + (s % 10);
  for (let i = 0; i < n; i++) G.addBot(r, i);
  r.botDelay = 0;
  const st = G.start(r, 0); if (st.err) throw new Error(st.err);
  let t = 1, guard = 0; const rnd = G.mulberry(s * 7);
  while (r.phase === 'play') {
    t += 3000; G.tick(r, t, rnd);
    if (++guard > 500) throw new Error('no end, seed ' + s);
    // invariants
    const owners = r.gifts.filter(g => g.owner).map(g => g.owner);
    if (new Set(owners).size !== owners.length) throw new Error('someone holds 2 gifts, seed ' + s);
    for (const g of r.gifts) if (g.steals > G.MAX_STEALS) throw new Error('too many steals');
  }
  const owners = r.gifts.map(g => g.owner);
  if (owners.some(o => !o) || new Set(owners).size !== n) throw new Error('end state wrong, seed ' + s);
  steals += r.gifts.reduce((a, g) => a + g.steals, 0); locks += r.gifts.filter(g => g.locked).length; games++;
}
// rule checks by hand
const r = G.createRoom('RULE', { seed: 3 });
['A', 'B', 'C'].forEach(n => G.addPlayer(r, { id: n, name: n }));
G.start(r, 0);
const first = r.chooser;
console.assert(G.act(r, 'nobody', { type: 'unwrap' }).err, 'only chooser');
G.act(r, first, { type: 'unwrap', gift: 0 }, 1);
const second = r.chooser;
const res = G.act(r, second, { type: 'steal', gift: 0 }, 2);
console.assert(res.ok && r.chooser === first, 'robbed picks next');
console.assert(G.act(r, first, { type: 'steal', gift: 0 }, 3).err === 'No steal-back this turn', 'no steal-back');
const v = G.view(r);
console.assert(v.gifts.filter(g => !g.open).every(g => !g.ticker), 'wrapped tickers hidden');
// timeout auto-unwraps
const before = r.gifts.filter(g => g.open).length;
G.tick(r, 10 + G.TURN_MS + 5, () => 0);
console.assert(r.gifts.filter(g => g.open).length === before + 1, 'timeout unwraps');
console.log(`OK ${games} games, avg steals ${(steals / games).toFixed(2)}, locks ${locks}`);
