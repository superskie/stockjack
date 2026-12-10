// BASE=http://localhost:8820 node test-protocol.mjs
import WebSocket from 'ws';
const BASE = process.env.BASE || 'http://localhost:8820';
const WS = BASE.replace(/^http/, 'ws') + '/ws';
const open = (q) => new Promise((res, rej) => { const ws = new WebSocket(WS + '?' + q); const st = { ws, last: null, msgs: [] }; ws.on('message', d => { const m = JSON.parse(d); st.msgs.push(m); if (m.t === 'state') st.last = m.s; if (m.t === 'hello') st.hello = m; }); ws.on('open', () => res(st)); ws.on('error', rej); });
const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (f, ms = 20000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await wait(50); } throw new Error('timeout'); };

const tv = await open('role=tv');
await until(() => tv.hello);
const code = tv.hello.code; console.log('room', code);
const r = await fetch(BASE + '/api/room/' + code).then(r => r.json()); if (!r.ok) throw new Error('room api');
const a = await open(`role=phone&code=${code}&name=Leo`), b = await open(`role=phone&code=${code}&name=Maya`);
await until(() => a.hello && b.hello);
tv.ws.send(JSON.stringify({ t: 'speed', ms: 300 }));
tv.ws.send(JSON.stringify({ t: 'fillBots', n: 5 }));
await until(() => tv.last?.players.length === 5);
// host settings: legacy {perGift} still works, then 7 gifts, $70 split evenly, from 2 picked stocks
tv.ws.send(JSON.stringify({ t: 'host', perGift: 12 }));
await until(() => tv.last?.host.total === 60);
console.log('legacy perGift: 5 gifts x $12 =', tv.last.host.total);
tv.ws.send(JSON.stringify({ t: 'host', gifts: 7, mode: 'even', total: 70, stocks: ['NVDA', 'AAPL'] }));
await until(() => tv.last?.host.giftCount === 7 && Array.isArray(tv.last.host.stocks));
const hv = a.last.host;
console.log(`players see: ${hv.giftCount} gifts, $${hv.total} pot, $${hv.each} each, from ${hv.stocks}, repeats ${hv.repeats}`);
if (hv.total !== 70 || hv.each !== 10 || !hv.repeats) throw new Error('host settings not in state');
tv.ws.send(JSON.stringify({ t: 'start' }));
// chain mode: start waits for the host to fund the pot, take the sponsored demo pot here
await until(() => tv.last?.phase === 'play' || tv.last?.host.chain?.status === 'awaiting');
if (tv.last.phase !== 'play') tv.ws.send(JSON.stringify({ t: 'fundSponsor' }));
await until(() => tv.last?.phase === 'play');
if (tv.last.gifts.length !== 7) throw new Error('gift count');
// humans act when it is their turn: Leo always steals if possible, Maya unwraps
const play = (ph, steal) => {
  ph.ws.on('message', () => {
    const s = ph.last; if (!s || s.phase !== 'play' || s.chooser !== ph.hello.pid || ph.busy === s.events.at(-1)?.id) return;
    ph.busy = s.events.at(-1)?.id;
    const opts = s.gifts.filter(g => g.open && g.owner !== ph.hello.pid && !g.locked && g.id !== s.noStealBack);
    const wrapped = s.gifts.filter(g => !g.open);
    if (s.finalSwap) ph.ws.send(JSON.stringify(steal && opts.length ? { t: 'swap', gift: opts[0].id } : { t: 'keep' }));
    else if (steal && opts.length) ph.ws.send(JSON.stringify({ t: 'steal', gift: opts[0].id }));
    else ph.ws.send(JSON.stringify({ t: 'unwrap', gift: wrapped[0].id }));
  });
};
play(a, true); play(b, false);
for (const ph of [a, b]) ph.ws.emit('message', '{}'); // act on the current state too (the first chooser may already be waiting)
await until(() => tv.last?.phase === 'end', 60000);
const s = tv.last;
console.log('ended. holdings:', s.players.map(p => { const g = s.gifts.find(g => g.owner === p.id); return `${p.name}=${g?.ticker} $${g?.value}`; }).join(', '));
const fin = s.events.filter(e => ['final', 'swap', 'keep'].includes(e.type)).map(e => e.type + ':' + s.players.find(p => p.id === e.pid).name);
console.log('final swap:', fin.join(' ') || 'none (player 1 held a locked gift)', '| awards:', JSON.stringify(s.awards));
console.log('unopened gifts back to host:', s.leftover, 'tickers only from picks:', s.gifts.filter(g => g.open).every(g => ['NVDA', 'AAPL'].includes(g.ticker)));
if (s.leftover !== 2) throw new Error('leftover');
console.log('events seen by tv:', tv.msgs.filter(m => m.t === 'state').length, 'errors to phones:', [...a.msgs, ...b.msgs].filter(m => m.t === 'error').map(m => m.err));
// late join must be rejected
const late = await open(`role=phone&code=${code}&name=Late`); await until(() => late.msgs.length);
console.log('late join:', late.msgs[0].err);
// reconnect with pid + secret keeps seat, the public pid alone does not
a.ws.close(); await wait(200);
const a1 = await open(`role=phone&code=${code}&pid=${a.hello.pid}`); await until(() => a1.msgs.length);
console.log('rejoin with pid only refused:', a1.msgs[0].t === 'error' && a1.msgs[0].fatal);
const a2 = await open(`role=phone&code=${code}&pid=${a.hello.pid}&key=${a.hello.key}`); await until(() => a2.hello);
console.log('rejoin same pid with secret:', a2.hello.pid === a.hello.pid);
// a second TV without the host secret is a viewer
const v = await open(`role=tv&code=${code}`); await until(() => v.hello);
v.ws.send(JSON.stringify({ t: 'again' })); await until(() => v.msgs.some(m => m.t === 'error'));
console.log('viewer TV:', v.hello.host === false, 'host command refused:', tv.last.phase === 'end');
if (!(a1.msgs[0].fatal && a2.hello.pid === a.hello.pid && v.hello.host === false && tv.last.phase === 'end')) throw new Error('auth');
process.exit(0);
