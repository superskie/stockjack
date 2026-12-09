// BASE=http://localhost:8820 node test-protocol.mjs
import WebSocket from 'ws';
const BASE = process.env.BASE || 'http://localhost:8820';
const WS = BASE.replace(/^http/, 'ws') + '/ws';
const open = (q) => new Promise((res, rej) => { const ws = new WebSocket(WS + '?' + q); const st = { ws, last: null, msgs: [] }; ws.on('message', d => { const m = JSON.parse(d); st.msgs.push(m); if (m.t === 'state') st.last = m.s; if (m.t === 'hello') st.hello = m; }); ws.on('open', () => res(st)); ws.on('error', rej); });
const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (f, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await wait(50); } throw new Error('timeout'); };

const tv = await open('role=tv');
await until(() => tv.hello);
const code = tv.hello.code; console.log('room', code);
const r = await fetch(BASE + '/api/room/' + code).then(r => r.json()); if (!r.ok) throw new Error('room api');
const a = await open(`role=phone&code=${code}&name=Leo`), b = await open(`role=phone&code=${code}&name=Maya`);
await until(() => a.hello && b.hello);
tv.ws.send(JSON.stringify({ t: 'speed', ms: 300 }));
tv.ws.send(JSON.stringify({ t: 'fillBots', n: 5 }));
await until(() => tv.last?.players.length === 5);
tv.ws.send(JSON.stringify({ t: 'start' }));
await until(() => tv.last?.phase === 'play');
// humans act when it is their turn: Leo always steals if possible, Maya unwraps
const play = (ph, steal) => {
  ph.ws.on('message', () => {
    const s = ph.last; if (!s || s.phase !== 'play' || s.chooser !== ph.hello.pid || ph.busy === s.events.at(-1)?.id) return;
    ph.busy = s.events.at(-1)?.id;
    const opts = s.gifts.filter(g => g.open && g.owner !== ph.hello.pid && !g.locked && g.id !== s.noStealBack);
    const wrapped = s.gifts.filter(g => !g.open);
    if (steal && opts.length) ph.ws.send(JSON.stringify({ t: 'steal', gift: opts[0].id }));
    else ph.ws.send(JSON.stringify({ t: 'unwrap', gift: wrapped[0].id }));
  });
};
play(a, true); play(b, false);
await until(() => tv.last?.phase === 'end', 60000);
const s = tv.last;
console.log('ended. holdings:', s.players.map(p => p.name + '=' + s.gifts.find(g => g.owner === p.id)?.ticker).join(', '));
console.log('events seen by tv:', tv.msgs.filter(m => m.t === 'state').length, 'errors to phones:', [...a.msgs, ...b.msgs].filter(m => m.t === 'error').map(m => m.err));
// late join must be rejected
const late = await open(`role=phone&code=${code}&name=Late`); await until(() => late.msgs.length);
console.log('late join:', late.msgs[0].err);
// reconnect with pid keeps seat
a.ws.close(); await wait(200);
const a2 = await open(`role=phone&code=${code}&pid=${a.hello.pid}`); await until(() => a2.hello);
console.log('rejoin same pid:', a2.hello.pid === a.hello.pid);
process.exit(0);
