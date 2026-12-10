// End-to-end chain test: anvil + deployed contracts + server with chain on.
//   anvil --port 8545 & ; (cd contracts && forge build) ; RPC_URL=http://127.0.0.1:8545 node contracts/deploy.mjs
//   PORT=8830 CHAIN_ID=31337 RPC_URL=http://127.0.0.1:8545 node server.mjs &
//   BASE=http://localhost:8830 CHAIN_ID=31337 RPC_URL=http://127.0.0.1:8545 node test-chain.mjs
import fs from 'node:fs';
import WebSocket from 'ws';
import { createPublicClient, http, parseAbi } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const BASE = process.env.BASE || 'http://localhost:8830', WS = BASE.replace(/^http/, 'ws') + '/ws';
const CHAIN_ID = +(process.env.CHAIN_ID || 31337), RPC = process.env.RPC_URL || 'http://127.0.0.1:8545';
const dep = JSON.parse(fs.readFileSync(new URL(`./chain/${CHAIN_ID}.json`, import.meta.url)));
const pub = createPublicClient({ transport: http(RPC) });
const erc = parseAbi(['function balanceOf(address) view returns (uint256)', 'function symbol() view returns (string)']);
const open = q => new Promise((res, rej) => { const ws = new WebSocket(WS + '?' + q); const st = { ws, msgs: [] }; ws.on('message', d => { const m = JSON.parse(d); st.msgs.push(m); if (m.t === 'state') st.last = m.s; if (m.t === 'hello') st.hello = m; }); ws.on('open', () => res(st)); ws.on('error', rej); });
const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (f, ms = 30000, what = '') => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return; await wait(100); } throw new Error('timeout ' + what); };
const post = (body) => fetch(BASE + '/api/claim', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, ...(await r.json()) }));
let fails = 0; const check = (ok, msg) => { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) fails++; };

const tv = await open('role=tv'); await until(() => tv.hello);
const code = tv.hello.code;
const leo = await open(`role=phone&code=${code}&name=Leo`), sam = await open(`role=phone&code=${code}&name=Sam`), maya = await open(`role=phone&code=${code}&name=Maya`);
await until(() => leo.hello && sam.hello && maya.hello);
tv.ws.send(JSON.stringify({ t: 'speed', ms: 300 })); tv.ws.send(JSON.stringify({ t: 'fillBots', n: 5 }));
await until(() => tv.last?.players.length === 5);
tv.ws.send(JSON.stringify({ t: 'start' }));
await until(() => tv.last?.host.chain?.status === 'awaiting', 20000, 'awaiting');
tv.ws.send(JSON.stringify({ t: 'fundSponsor' })); // sponsored demo pot (test-host-fund covers the host wallet)
await until(() => tv.last?.phase === 'play');
check(tv.last.host.chain?.escrow?.toLowerCase() === dep.escrow.toLowerCase(), `room ${code} has chain info ${JSON.stringify(tv.last.host.chain)}`);
const auto = ph => ph.ws.on('message', () => { const s = ph.last; if (s?.phase === 'play' && s.chooser === ph.hello.pid && ph.b !== s.events.at(-1)?.id) { ph.b = s.events.at(-1)?.id; const sw = s.finalSwap && s.gifts.find(x => x.open && x.owner && x.owner !== ph.hello.pid && !x.locked); ph.ws.send(JSON.stringify(s.finalSwap ? (sw ? { t: 'swap', gift: sw.id } : { t: 'keep' }) : { t: 'unwrap', gift: s.gifts.find(x => !x.open).id })); } }); // final swap: swap, so claims follow the swapped owners
auto(leo); auto(sam); auto(maya);
// claim before the end is refused
const early = await post({ code, pid: leo.hello.pid, key: leo.hello.key, address: privateKeyToAccount(generatePrivateKey()).address });
check(early.status === 409 && !early.ok, 'claim during play rejected: ' + early.err);
await until(() => tv.last?.phase === 'end', 90000, 'end');
await until(() => tv.last?.host.funded, 60000, 'funded');
const h = tv.last.host;
check(!!h.fundTx && h.chain.potId > 0, `pot ${h.chain.potId} funded tx ${h.fundTx}`);

const s = tv.last; const leoGift = s.gifts.find(g => g.owner === leo.hello.pid);
const fresh = privateKeyToAccount(generatePrivateKey()).address;
const tok = dep.stocks[leoGift.ticker].address;
check(s.gifts.every(g => Number.isInteger(g.escrowIdx)), 'escrow index revealed after the end: ' + s.gifts.map(g => g.id + '->' + g.escrowIdx).join(' '));
check((await pub.readContract({ address: tok, abi: erc, functionName: 'balanceOf', args: [fresh] })) === 0n, 'fresh address starts empty');
check((await post({ code, pid: leo.hello.pid, key: leo.hello.key, address: '0x1234' })).status === 400, 'bad address rejected');
check((await post({ code, pid: leo.hello.pid, address: fresh })).status === 403, 'claim without the player secret rejected (403)');
check((await post({ code, pid: 'nobody', address: fresh })).status === 404, 'unknown player rejected');
const r1 = await post({ code, pid: leo.hello.pid, key: leo.hello.key, address: fresh });
check(r1.ok && /^0x[0-9a-f]{64}$/.test(r1.tx), `Leo claimed ${r1.amount} ${r1.symbol} (${leoGift.ticker}) to ${fresh} tx ${r1.tx}`);
const bal = await pub.readContract({ address: tok, abi: erc, functionName: 'balanceOf', args: [fresh] });
check(bal > 0n, `on-chain balance of ${fresh}: ${bal} ${await pub.readContract({ address: tok, abi: erc, functionName: 'symbol' })}`);
const r2 = await post({ code, pid: leo.hello.pid, key: leo.hello.key, address: fresh });
check(r2.status === 409 && r2.err === 'Already claimed', 'double claim rejected: ' + r2.err);
const r3 = await post({ code, pid: sam.hello.pid, key: sam.hello.key, address: '0x000000000000000000000000000000000000bEEF' });
check(r3.ok, 'second player (Sam) claimed: ' + (r3.tx || r3.err));
await until(() => leo.last.players.find(p => p.id === leo.hello.pid)?.claim?.tx === r1.tx, 5000, 'claim in state');
check(true, 'claim receipt visible in room state');
// reconnecting phone sees its claim
leo.ws.close(); await wait(200);
const leo2 = await open(`role=phone&code=${code}&pid=${leo.hello.pid}&key=${leo.hello.key}`); await until(() => leo2.last);
check(leo2.last.players.find(p => p.id === leo.hello.pid)?.claim?.status === 'done', 'reconnected phone sees claimed');
fs.writeFileSync(process.env.OUT || 'test-chain.last.json', JSON.stringify({ code, leo: leo.hello.pid, sam: sam.hello.pid, maya: maya.hello.pid, fresh, tx: r1.tx, ticker: leoGift.ticker, token: tok, fundTx: h.fundTx, potId: h.chain.potId }, null, 2));
console.log(fails ? `${fails} FAILED` : 'ALL PASS');
process.exit(fails ? 1 : 0);
