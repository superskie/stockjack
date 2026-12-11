// Restart / durability test: spawns its own server (kill -9 = crash) against a local anvil chain.
//   anvil --port 8545 & ; RPC_URL=http://127.0.0.1:8545 node contracts/deploy.mjs
//   PORT=8842 CHAIN_ID=31337 RPC_URL=http://127.0.0.1:8545 node test-persist.mjs
// Cases: A ended game -> crash -> restart -> lazy load -> reconnect phone -> claim (balance on chain)
//        B claim tx in flight at crash -> reconciled from chain after restart, no double claim
//        C room dropped from memory (idle GC) -> claim still works from disk
//        D crash mid-game AND mid-funding (openPot sent, unmined) -> receipt recovered, game resumes, one pot
//        E crash after openPot sent but before its hash was saved -> found via PotOpened log, one pot
//        F openPot dropped from mempool at crash -> pot opened again with same roomId, exactly one pot
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { createPublicClient, http, parseAbi, parseAbiItem } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const PORT = +(process.env.PORT || 8842), BASE = `http://localhost:${PORT}`, WS = `ws://localhost:${PORT}/ws`;
const CHAIN_ID = +(process.env.CHAIN_ID || 31337), RPC = process.env.RPC_URL || 'http://127.0.0.1:8545';
if (CHAIN_ID !== 31337) throw new Error('test-persist needs a local anvil (CHAIN_ID=31337)');
const dep = JSON.parse(fs.readFileSync(new URL(`./chain/${CHAIN_ID}.json`, import.meta.url)));
const DATA = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'sj-persist-'));
const pub = createPublicClient({ transport: http(RPC) });
const erc = parseAbi(['function balanceOf(address) view returns (uint256)']);
const esc = parseAbi(['function getGift(uint256 potId, uint256 i) view returns ((address token, uint256 amount, bool claimed))']);
const PotOpened = parseAbiItem('event PotOpened(uint256 indexed potId, bytes32 indexed room, address indexed host, uint256 perGift, uint256 gifts)');
const GiftClaimed = parseAbiItem('event GiftClaimed(uint256 indexed potId, uint256 indexed giftIdx, address indexed to, address token, uint256 amount)');
const rpc = (method, params = []) => fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then(r => r.json());
const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (f, ms = 30000, what = '') => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return; await wait(100); } throw new Error('timeout ' + what); };
let fails = 0; const check = (ok, msg) => { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) fails++; };
const fresh = () => privateKeyToAccount(generatePrivateKey()).address;
const roomFile = code => { try { return JSON.parse(fs.readFileSync(path.join(DATA, 'rooms', code + '.json'), 'utf8')).room; } catch { return null; } };
const pots = async () => (await pub.getLogs({ address: dep.escrow, event: PotOpened, fromBlock: 0n })).length;
const balOf = (ticker, who) => pub.readContract({ address: dep.stocks[ticker].address, abi: erc, functionName: 'balanceOf', args: [who] });

// server process control
let srv, srvLog = '';
async function startServer(env = {}) {
  srv = spawn(process.execPath, ['server.mjs'], { cwd: path.dirname(new URL(import.meta.url).pathname), env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, CHAIN_ID: String(CHAIN_ID), RPC_URL: RPC, SPONSOR_PER_HOUR: '100', SPONSOR_PER_IP_HOUR: '100', ORPHAN_WATCH_MS: '1' /* the orphan scan (audit F-06) keeps rooms in memory for 3 hours, this test needs the idle GC */, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const mark = srvLog.length;
  srv.stdout.on('data', d => { srvLog += d; }); srv.stderr.on('data', d => { srvLog += d; });
  await until(() => srvLog.slice(mark).includes('Stockjack on'), 20000, 'server boot');
  srv.on('exit', (c, s) => { if (s !== 'SIGKILL') srvLog += `\n[server exited ${c} ${s}]\n`; });
}
async function crash() { const p = srv; p.kill('SIGKILL'); await new Promise(r => p.once('exit', r)); srvLog += '\n--- kill -9 ---\n'; }

const open = q => new Promise((res, rej) => { const ws = new WebSocket(WS + '?' + q); const st = { ws, msgs: [] }; ws.on('message', d => { const m = JSON.parse(d); st.msgs.push(m); if (m.t === 'state') st.last = m.s; if (m.t === 'hello') st.hello = m; }); ws.on('open', () => res(st)); ws.on('error', rej); });
const post = body => fetch(BASE + '/api/claim', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: keys[body.pid], ...body }) }).then(async r => ({ status: r.status, ...(await r.json()) }));
const auto = ph => ph.ws.on('message', () => { const s = ph.last; if (s?.phase === 'play' && s.chooser === ph.pid && ph.b !== s.events.at(-1)?.id) { ph.b = s.events.at(-1)?.id; ph.ws.send(JSON.stringify(s.finalSwap ? { t: 'keep' } : { t: 'unwrap', gift: s.gifts.find(x => !x.open).id })); } });
async function newGame(names, { humansPlay = true, bots = 5 } = {}) {
  const tv = await open('role=tv'); await until(() => tv.hello);
  const code = tv.hello.code, phones = {};
  for (const n of names) { const ph = await open(`role=phone&code=${code}&name=${n}`); await until(() => ph.hello); ph.pid = ph.hello.pid; ph.key = ph.hello.key; keys[ph.pid] = ph.key; phones[n] = ph; if (humansPlay) auto(ph); }
  tv.ws.send(JSON.stringify({ t: 'speed', ms: 300 })); tv.ws.send(JSON.stringify({ t: 'fillBots', n: bots }));
  await until(() => tv.last?.players.length === bots, 10000, 'bots');
  return { tv, code, phones };
}
const keys = {}; // pid -> player secret (claims and reconnects need it)
// start = plan + fund step: the TV host takes the sponsored demo pot (test-host-fund covers host wallets)
async function start(tv) { tv.ws.send(JSON.stringify({ t: 'start' })); await until(() => tv.last?.host.chain?.status === 'awaiting', 20000, 'awaiting'); tv.ws.send(JSON.stringify({ t: 'fundSponsor' })); }
const closeAll = g => { g.tv.ws.close(); for (const p of Object.values(g.phones)) p.ws.close(); };
const reconnect = async (code, pid) => { const ph = await open(`role=phone&code=${code}&pid=${pid}&key=${encodeURIComponent(keys[pid] || '')}`); ph.pid = pid; await until(() => ph.hello || ph.msgs.some(m => m.t === 'error'), 10000, 'reconnect'); return ph; };

try {
  await rpc('evm_setAutomine', [true]);
  await startServer({ ROOM_IDLE_MS: '1500' });

  // ---------- A: ended game survives a crash ----------
  console.log('\n# A: ended game, crash, restart, reconnect with pid, claim');
  const A = await newGame(['Leo', 'Sam', 'Maya']);
  await start(A.tv);
  await until(() => A.tv.last?.phase === 'end', 90000, 'A end');
  await until(() => A.tv.last?.host.funded, 60000, 'A funded');
  const potA = A.tv.last.host.chain.potId, gifts = A.tv.last.gifts;
  check(potA > 0, `room ${A.code} ended, pot ${potA} funded`);
  await until(() => roomFile(A.code)?.phase === 'end' && roomFile(A.code)?.host.chain.potId === potA, 3000, 'A on disk');
  check(true, 'ended room + potId on disk (debounced write)');
  const potsBeforeRestart = await pots();
  closeAll(A); await crash(); await startServer({ ROOM_IDLE_MS: '1500' });
  // the room was restored at boot (recent); wait until idle GC drops it so reconnect must load it from disk
  await until(async () => (await fetch(BASE + '/api/health').then(r => r.json())).rooms === 0, 10000, 'gc after restart');
  check(/restored room \w{4} \(end/.test(srvLog), 'room restored on boot, then dropped from memory (rooms=0), next access loads from disk');
  const leo = await reconnect(A.code, A.phones.Leo.pid);
  check(leo.hello?.pid === A.phones.Leo.pid, 'Leo reconnected with his pid after restart');
  await until(() => leo.last, 5000, 'leo state');
  const leoGift = leo.last.gifts.find(g => g.owner === leo.pid);
  check(leo.last.phase === 'end' && !!leoGift && leo.last.host.chain.potId === potA, `end screen restored: Leo holds ${leoGift?.ticker}, pot ${leo.last.host.chain.potId}`);
  check(JSON.stringify(leo.last.gifts.map(g => g.owner)) === JSON.stringify(gifts.map(g => g.owner)), 'gift owners identical to before crash');
  const toA = fresh();
  const rA = await post({ code: A.code, pid: leo.pid, address: toA });
  check(rA.ok && /^0x[0-9a-f]{64}$/.test(rA.tx), `Leo claim after restart: ${rA.amount} ${rA.symbol} tx ${rA.tx || rA.err}`);
  const bA = await balOf(leoGift.ticker, toA);
  check(bA > 0n, `on-chain balance of ${toA}: ${bA} t${leoGift.ticker}`);
  const rA2 = await post({ code: A.code, pid: leo.pid, address: toA });
  check(rA2.status === 409 && rA2.err === 'Already claimed', 'double submit rejected: ' + rA2.err);
  check(await pots() === potsBeforeRestart, 'restart did not open another pot');

  // ---------- B: claim tx in flight at crash ----------
  console.log('\n# B: claim pending at crash, reconciled from chain');
  const samPid = A.phones.Sam.pid, samGift = gifts.find(g => g.owner === samPid), toB = fresh();
  await rpc('evm_setAutomine', [false]);
  const pB = post({ code: A.code, pid: samPid, address: toB }).catch(e => ({ crashed: e.message }));
  await until(() => roomFile(A.code)?.claims?.[samPid]?.tx, 15000, 'claim tx on disk');
  const cB = roomFile(A.code).claims[samPid];
  check(cB.status === 'pending' && !!cB.tx, `claim tx ${cB.tx} persisted as pending before it was mined`);
  leo.ws.close(); await crash();
  check((await pB).crashed || (await pB).status >= 500, 'client request died with the server');
  await startServer({ ROOM_IDLE_MS: '1500' });
  await wait(1500); await rpc('evm_setAutomine', [true]); await rpc('evm_mine');
  const sam = await reconnect(A.code, samPid);
  await until(() => sam.last?.players.find(p => p.id === samPid)?.claim?.status === 'done', 30000, 'sam claim reconciled');
  const sc = sam.last.players.find(p => p.id === samPid).claim;
  check(sc.tx === cB.tx && sc.to.toLowerCase() === toB.toLowerCase(), `pending claim reconciled to done tx ${sc.tx}`);
  check(await balOf(samGift.ticker, toB) > 0n, `on-chain balance of ${toB} > 0`);
  const rB = await post({ code: A.code, pid: samPid, address: fresh() });
  check(rB.status === 409 && rB.err === 'Already claimed', 'claim again after restart rejected: ' + rB.err);
  const ev = await pub.getLogs({ address: dep.escrow, event: GiftClaimed, args: { potId: BigInt(potA), giftIdx: BigInt(samGift.escrowIdx ?? samGift.id) }, fromBlock: 0n });
  check(ev.length === 1, `exactly one GiftClaimed for Sam's gift (${ev.length})`);

  // ---------- C: idle GC from memory, claim from disk ----------
  console.log('\n# C: room dropped from memory after idle, claim still works');
  sam.ws.close();
  await until(async () => (await fetch(BASE + '/api/health').then(r => r.json())).rooms === 0, 10000, 'gc');
  check(true, 'room GC\'d from memory');
  const mayaPid = A.phones.Maya.pid, mayaGift = gifts.find(g => g.owner === mayaPid), toC = fresh();
  const rC = await post({ code: A.code, pid: mayaPid, address: toC });
  check(rC.ok, `Maya claimed via lazy load: ${rC.tx || rC.err}`);
  check(await balOf(mayaGift.ticker, toC) > 0n, `on-chain balance of ${toC} > 0`);
  const room404 = await fetch(BASE + '/api/room/ZZZZ').then(r => r.status);
  check(room404 === 404, 'unknown room still 404');

  // ---------- D: crash mid-game and mid-funding ----------
  console.log('\n# D: crash mid-game while openPot is unmined');
  await crash(); await startServer();
  const D = await newGame(['Ana', 'Bo', 'Cy'], { humansPlay: false });
  const potsD0 = await pots();
  await rpc('evm_setAutomine', [false]);
  await start(D.tv);
  await until(() => roomFile(D.code)?._fund?.tx && D.tv.last?.phase === 'play', 15000, 'D openPot sent');
  await until(() => D.tv.last.gifts.some(g => g.open), 45000, 'D some moves');
  await wait(700);
  const before = roomFile(D.code);
  const openedBefore = before.gifts.filter(g => g.open).length;
  check(before.phase === 'play' && before.host.chain.status === 'funding', `crash state: phase ${before.phase}, funding ${before.host.chain.status}, tx ${before._fund.tx}, ${openedBefore} gifts open`);
  closeAll(D); await crash();
  await startServer();
  await wait(1000);
  check((await pots()) === potsD0, 'openPot still unmined after restart (nothing re-sent)');
  await rpc('evm_setAutomine', [true]); await rpc('evm_mine');
  const dph = {}; for (const n of ['Ana', 'Bo', 'Cy']) { dph[n] = await reconnect(D.code, D.phones[n].pid); auto(dph[n]); }
  await until(() => dph.Ana.last?.host.funded, 60000, 'D funded after restart');
  check(dph.Ana.last.host.fundTx === before._fund.tx, `pot ${dph.Ana.last.host.chain.potId} recovered from the original tx`);
  check(dph.Ana.last.gifts.filter(g => g.open).length >= openedBefore, 'game state kept across restart');
  // nudge: a phone whose turn it is only reacts on a new state message
  await until(() => { for (const p of Object.values(dph)) if (p.last?.chooser === p.pid) { p.b = null; p.ws.emit('message', '{"t":"noop"}'); } return dph.Ana.last?.phase === 'end'; }, 120000, 'D end');
  check(true, 'game continued to the end after restart');
  check((await pots()) === potsD0 + 1, `exactly one new pot (${potsD0} -> ${await pots()})`);
  const anaGift = dph.Ana.last.gifts.find(g => g.owner === dph.Ana.pid), toD = fresh();
  const rD = await post({ code: D.code, pid: dph.Ana.pid, address: toD });
  check(rD.ok && await balOf(anaGift.ticker, toD) > 0n, `Ana claimed ${rD.amount} ${rD.symbol} tx ${rD.tx || rD.err}`);
  closeAll({ tv: { ws: { close() {} } }, phones: dph });

  // ---------- E: crash before the openPot hash hit disk ----------
  console.log('\n# E: openPot sent but its hash never saved');
  const E = await newGame([], { bots: 4 });
  const potsE0 = await pots();
  await rpc('evm_setAutomine', [false]);
  await start(E.tv);
  await until(() => roomFile(E.code)?._fund?.tx, 15000, 'E sent');
  closeAll(E); await crash();
  const fE = path.join(DATA, 'rooms', E.code + '.json'), jE = JSON.parse(fs.readFileSync(fE, 'utf8'));
  const lostTx = jE.room._fund.tx; jE.room._fund.tx = null; jE.room.host.fundTx = null; fs.writeFileSync(fE, JSON.stringify(jE));
  await startServer();
  await wait(4000);
  check((await pots()) === potsE0, 'server waits for the in-flight tx instead of refunding');
  await rpc('evm_setAutomine', [true]); await rpc('evm_mine');
  const tvE = await open('role=tv&code=' + E.code); await until(() => tvE.last?.host.funded, 30000, 'E funded');
  check(tvE.last.host.fundTx === lostTx && (await pots()) === potsE0 + 1, `found pot ${tvE.last.host.chain.potId} by PotOpened log, still one pot`);
  tvE.ws.close();

  // ---------- F: openPot dropped at crash ----------
  console.log('\n# F: openPot dropped from the mempool, re-sent once');
  const F = await newGame([], { bots: 3 });
  const potsF0 = await pots();
  await rpc('evm_setAutomine', [false]);
  await start(F.tv);
  await until(() => roomFile(F.code)?._fund?.tx, 15000, 'F sent');
  const fF = roomFile(F.code)._fund;
  closeAll(F); await crash();
  check((await rpc('anvil_dropTransaction', [fF.tx])).error == null, 'dropped ' + fF.tx);
  await rpc('evm_setAutomine', [true]);
  await startServer();
  const tvF = await open('role=tv&code=' + F.code); await until(() => tvF.last?.host.funded, 30000, 'F funded');
  const potLogs = await pub.getLogs({ address: dep.escrow, event: PotOpened, args: { room: fF.roomId }, fromBlock: 0n });
  // same nonce + same calldata + same fees can give the very same tx hash, so check the server log
  check(potLogs.length === 1 && srvLog.includes('no pot on chain for ' + F.code) && (await pots()) === potsF0 + 1, `pot ${tvF.last.host.chain.potId} reopened with same roomId, ${potLogs.length} PotOpened for it`);
  tvF.ws.close();
  check(!/TypeError|ReferenceError|Unhandled|\[server exited/.test(srvLog), 'no server crash or exception in logs');
} catch (e) { fails++; console.log('FAIL', e.message); }
finally {
  await rpc('evm_setAutomine', [true]).catch(() => {});
  if (srv && srv.exitCode == null) srv.kill('SIGKILL');
  fs.writeFileSync(path.join(DATA, 'server.log'), srvLog);
  console.log('\nserver log (' + path.join(DATA, 'server.log') + '):\n' + srvLog.split('\n').filter(l => /restored|recover|reconcil|pot|kill|claim|exited|Error/i.test(l)).join('\n'));
}
console.log(fails ? `${fails} FAILED` : 'ALL PASS');
process.exit(fails ? 1 : 0);
