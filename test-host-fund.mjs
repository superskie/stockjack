// Host-funded pot end to end on a local anvil (also runs against Base Sepolia, see the bottom).
//   anvil --port 8545 --block-base-fee-per-gas 1000000 &      (cheap gas like Base, so the 0.0003 ETH drip covers it)
//   (cd contracts && forge build) && RPC_URL=http://127.0.0.1:8545 node contracts/deploy.mjs
//   PORT=8881 CHAIN_ID=31337 RPC_URL=http://127.0.0.1:8545 SPONSOR_PER_HOUR=1 FUND_POLL_MS=500 node server.mjs &
//   BASE=http://localhost:8881 CHAIN_ID=31337 RPC_URL=http://127.0.0.1:8545 node test-host-fund.mjs
// The host wallet is a fresh key (viem local account) that starts with 0 ETH and 0 USDC: the server
// tops it up (test USDC mint + capped ETH drip), the "wallet" sends approve + openPot itself.
// Checks: Pot.host == host wallet, leftovers go to the host, claims need the player secret (403 without /
// with a wrong one), a TV without the host secret is a viewer and host commands are refused, state before
// the end has no escrow index (permutation), host cancel refunds every gift, sponsored demo pot + cap.
// HOST_KEY_FILE=path uses (and creates, chmod 600) a persistent host key instead of a throwaway one.
import fs from 'node:fs';
import WebSocket from 'ws';
import { createPublicClient, createWalletClient, http, parseAbi, formatEther } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const BASE = process.env.BASE || 'http://localhost:8881', WS = BASE.replace(/^http/, 'ws') + '/ws';
const CHAIN_ID = +(process.env.CHAIN_ID || 31337), RPC = process.env.RPC_URL || 'http://127.0.0.1:8545';
const REAL = CHAIN_ID !== 31337;
const dep = JSON.parse(fs.readFileSync(new URL(`./chain/${CHAIN_ID}.json`, import.meta.url)));
const X = h => dep.explorer ? `${dep.explorer}/tx/${h}` : h;
const chain = { id: CHAIN_ID, name: 'c' + CHAIN_ID, nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 4 }) });
let hostKey;
if (process.env.HOST_KEY_FILE) {
  try { hostKey = fs.readFileSync(process.env.HOST_KEY_FILE, 'utf8').trim(); }
  catch { hostKey = generatePrivateKey(); fs.writeFileSync(process.env.HOST_KEY_FILE, hostKey + '\n', { mode: 0o600 }); }
} else hostKey = generatePrivateKey();
const host = privateKeyToAccount(hostKey); hostKey = null;
const hostWallet = createWalletClient({ account: host, chain, transport: http(RPC, { retryCount: 2 }) });
const ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function getGifts(uint256 potId) view returns ((address token, uint256 amount, bool claimed)[])',
  'function getPot(uint256 potId) view returns ((address host, address oracle, bytes32 room, uint64 createdAt, uint256 total))',
  'function cancelled(uint256 potId) view returns (bool)',
]);
const open = q => new Promise((res, rej) => { const ws = new WebSocket(WS + '?' + q); const st = { ws, msgs: [] }; ws.on('message', d => { const m = JSON.parse(d); st.msgs.push(m); if (m.t === 'state') { st.last = m.s; st.raw = String(d); } if (m.t === 'hello') st.hello = m; }); ws.on('open', () => res(st)); ws.on('error', rej); });
const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (f, ms = 30000, what = '') => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return; await wait(120); } throw new Error('timeout ' + what); };
const post = body => fetch(BASE + '/api/claim', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, ...(await r.json()) }));
const send = (st, m) => st.ws.send(JSON.stringify(m));
const lastMsg = (st, t) => st.msgs.filter(m => m.t === t).at(-1);
const errs = st => st.msgs.filter(m => m.t === 'error');
let fails = 0; const check = (ok, msg) => { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) fails++; };
const bal = (token, who) => pub.readContract({ address: token, abi: ABI, functionName: 'balanceOf', args: [who] });
const out = { chainId: CHAIN_ID, host: host.address, escrow: dep.escrow, links: {} };

// anvil suggests a 1 gwei tip, Base Sepolia about 0.001 gwei: use Base-like fees locally so the small drip covers gas
const FEES = REAL ? {} : { maxFeePerGas: 20_000_000n, maxPriorityFeePerGas: 1_000_000n };
/** The host's wallet: send each planned call (approve, then openPot) from the host key. */
async function hostSends(plan) {
  const hs = [];
  for (const c of plan.calls) {
    const h = await hostWallet.sendTransaction({ to: c.to, data: c.data, value: 0n, ...(c.gas ? { gas: BigInt(c.gas) } : {}), ...FEES });
    const r = await pub.waitForTransactionReceipt({ hash: h, timeout: 120_000 });
    if (r.status !== 'success') throw new Error('host tx reverted ' + h);
    hs.push(h);
  }
  return hs;
}

// ---------- TV host + auth ----------
const tv = await open('role=tv'); await until(() => tv.hello && tv.last, 10000, 'tv');
const code = tv.hello.code, hostSecret = tv.hello.key;
check(tv.hello.host === true && typeof hostSecret === 'string' && hostSecret.length >= 22, `TV created room ${code} and got a host secret`);
const viewer = await open(`role=tv&code=${code}`); await until(() => viewer.hello, 5000, 'viewer');
check(viewer.hello.host === false && !viewer.hello.key, 'second TV without the secret joins as a read-only viewer');
send(viewer, { t: 'addBot' }); send(viewer, { t: 'start' }); send(viewer, { t: 'host', gifts: 12 });
await until(() => errs(viewer).length >= 3, 5000, 'viewer errors');
check(tv.last.players.length === 0 && tv.last.host.gifts == null, 'viewer host commands rejected: ' + errs(viewer)[0].err);
const wrong = await open(`role=tv&code=${code}&key=nope`); await until(() => wrong.hello, 5000);
check(wrong.hello.host === false, 'TV with a wrong secret is a viewer too');
tv.ws.close(); await wait(150);
const tv2 = await open(`role=tv&code=${code}&key=${encodeURIComponent(hostSecret)}`); await until(() => tv2.hello && tv2.last, 5000, 'tv rejoin');
check(tv2.hello.host === true && tv2.hello.code === code, 'TV rejoin with the host secret is the host again');

const leo = await open(`role=phone&code=${code}&name=Leo`), sam = await open(`role=phone&code=${code}&name=Sam`);
await until(() => leo.hello && sam.hello, 10000, 'phones');
check(!!leo.hello.key && leo.hello.key !== sam.hello.key && !tv2.raw.includes(leo.hello.key), 'each phone got its own secret in hello, not in the broadcast state');
send(tv2, { t: 'speed', ms: 250 }); send(tv2, { t: 'fillBots', n: 5 });
await until(() => tv2.last.players.length === 5, 10000, 'bots');
send(tv2, { t: 'host', gifts: 6, mode: 'custom', amounts: [5, 10, 25, 50, 5, 5] });
await until(() => tv2.last.host.giftCount === 6 && tv2.last.host.total === 100, 5000, 'settings');
let autoOn = true;
const auto = ph => ph.ws.on('message', () => { const s = ph.last; if (autoOn && s?.phase === 'play' && s.chooser === ph.hello.pid && ph.b !== s.events.at(-1)?.id) { ph.b = s.events.at(-1)?.id; send(ph, s.finalSwap ? { t: 'keep' } : { t: 'unwrap', gift: s.gifts.find(x => !x.open).id }); } });
auto(leo); auto(sam);

// ---------- round 1: host funds from their wallet ----------
console.log('\n# round 1: host wallet funds the pot');
send(tv2, { t: 'start' });
await until(() => tv2.last.host.chain?.status === 'awaiting' && lastMsg(tv2, 'fundPlan'), 20000, 'awaiting');
const plan = lastMsg(tv2, 'fundPlan');
check(tv2.last.phase === 'lobby' && plan.calls.length === 2 && plan.total === '100000000', `start waits for the host: status awaiting, plan ${plan.gifts} gifts, ${plan.totalUsd} USDC`);
check(!leo.msgs.some(m => m.t === 'fundPlan'), 'players never get the funding plan');
const late = await open(`role=phone&code=${code}&name=Late`); await until(() => late.msgs.length, 5000);
check(late.msgs[0].fatal && /funding/.test(late.msgs[0].err), 'joining while the host funds is refused: ' + late.msgs[0].err);
send(tv2, { t: 'addBot' }); await wait(300);
check(tv2.last.players.length === 5 && errs(tv2).at(-1).err === 'Finish or cancel the pot funding first', 'lobby locked while funding');
send(leo, { t: 'fundSponsor' }); await wait(300);
check(tv2.last.host.chain.status === 'awaiting' && errs(leo).at(-1)?.err === 'Only the host can do that', 'a player cannot pick the demo pot');

const eth0 = await pub.getBalance({ address: host.address });
send(tv2, { t: 'fundAddr', address: host.address });
await until(() => tv2.last.host.chain.status === 'ready' && lastMsg(tv2, 'fundReady'), 60000, 'ready');
const ready = lastMsg(tv2, 'fundReady');
const usdc0 = await bal(dep.usdc, host.address), eth1 = await pub.getBalance({ address: host.address });
check(usdc0 >= 100_000_000n, `server sent the host test USDC: ${Number(usdc0) / 1e6} (minted ${ready.usdc || 'none needed'})`);
check(eth0 > 0n || eth1 > 0n, `host gas: ${formatEther(eth0)} -> ${formatEther(eth1)} ETH (drip ${ready.eth || 'not needed'})`);
if (ready.txs?.length) out.links.topUp = ready.txs;
check(tv2.last.host.chain.fundedBy === 'host' && tv2.last.host.chain.hostAddr === host.address, 'state shows fundedBy host + host address');

const hs = await hostSends(plan);
send(tv2, { t: 'fundSent', tx: hs[1] });
console.log('  host approve', X(hs[0]), '\n  host openPot ', X(hs[1]));
out.links.approve = X(hs[0]); out.links.openPot = X(hs[1]);
await until(() => tv2.last.phase === 'play' && tv2.last.host.funded, 90000, 'play after funding');
const c1 = tv2.last.host.chain, pot1 = BigInt(c1.potId);
const pot = await pub.readContract({ address: dep.escrow, abi: ABI, functionName: 'getPot', args: [pot1] });
check(pot.host.toLowerCase() === host.address.toLowerCase(), `Pot ${pot1}.host == host wallet ${pot.host}`);
check(pot.total === 100_000_000n && tv2.last.host.fundTx === hs[1], 'pot total 100 USDC pulled from the host, fund tx = host openPot');
const firstPlay = tv2.msgs.find(m => m.t === 'state' && m.s.phase === 'play');
check(tv2.last.gifts.length === 6 && firstPlay.s.host.funded && firstPlay.s.gifts.every(g => !g.open), 'game entered play only once the pot landed (first play state is funded), 6 wrapped gifts');
const hasIdx = s => s.gifts.some(g => 'escrowIdx' in g) || /escrowIdx|perm|roomId/.test(JSON.stringify(s));
check(!hasIdx(tv2.last) && !hasIdx(leo.last), 'state during play has no escrow index / permutation');
const early = await post({ code, pid: leo.hello.pid, key: leo.hello.key, address: host.address });
check(early.status === 409, 'claim during play refused: ' + early.err);

await until(() => tv2.last.phase === 'end', 120000, 'end');
const s = tv2.last;
check(s.gifts.every(g => Number.isInteger(g.escrowIdx)), 'after the end each gift reveals its escrow index');
const onChain = await pub.readContract({ address: dep.escrow, abi: ABI, functionName: 'getGifts', args: [pot1] });
const byAddr = Object.fromEntries(Object.entries(dep.stocks).map(([t, x]) => [x.address.toLowerCase(), t]));
check(s.gifts.filter(g => g.open).every(g => byAddr[onChain[g.escrowIdx].token.toLowerCase()] === g.ticker), 'opened gifts match the escrow token at their secret index');
console.log('  gift id -> escrow index:', s.gifts.map(g => `${g.id}->${g.escrowIdx}`).join(' '), s.gifts.every(g => g.id === g.escrowIdx) ? '(identity by chance)' : '(shuffled)');

// claims need the player's secret
const leoGift = s.gifts.find(g => g.owner === leo.hello.pid), to = privateKeyToAccount(generatePrivateKey()).address;
const noKey = await post({ code, pid: leo.hello.pid, address: to });
const badKey = await post({ code, pid: leo.hello.pid, key: sam.hello.key, address: to });
check(noKey.status === 403 && badKey.status === 403, `claim without secret ${noKey.status}, with someone else's secret ${badKey.status}: ${noKey.err}`);
const ok = await post({ code, pid: leo.hello.pid, key: leo.hello.key, address: to });
const got = await bal(dep.stocks[leoGift.ticker].address, to);
check(ok.ok && got === onChain[leoGift.escrowIdx].amount, `Leo claimed ${ok.amount} ${ok.symbol} with his secret: ${X(ok.tx)}`);
out.links.claim = X(ok.tx);
// phone reconnect needs the secret too
const leoNo = await open(`role=phone&code=${code}&pid=${leo.hello.pid}`); await until(() => leoNo.msgs.length, 5000);
check(leoNo.msgs[0].t === 'error' && leoNo.msgs[0].fatal, 'reconnect with the public pid only is refused: ' + leoNo.msgs[0].err);
const leoYes = await open(`role=phone&code=${code}&pid=${leo.hello.pid}&key=${encodeURIComponent(leo.hello.key)}`); await until(() => leoYes.hello, 5000);
check(leoYes.hello.pid === leo.hello.pid, 'reconnect with pid + secret keeps the seat');

// leftovers to the host wallet
await until(() => tv2.last.host.returned?.status === 'done', 120000, 'leftovers');
const ret = tv2.last.host.returned, left = s.gifts.find(g => !g.open);
check(ret.to.toLowerCase() === host.address.toLowerCase(), `unopened gift returned to the host wallet ${ret.to}: ${ret.gifts.map(x => X(x.tx)).join(' ')}`);
const lt = onChain[left.escrowIdx], hb = await bal(lt.token, host.address);
check(hb >= lt.amount, `host holds the leftover t${byAddr[lt.token.toLowerCase()]} (${hb})`);
out.links.leftover = ret.gifts.map(x => X(x.tx)); out.pot1 = Number(pot1);

// ---------- round 2: cancel funding, then fund and cancel the game (refund) ----------
console.log('\n# round 2: back out of funding, then fund and cancel the game');
// audit F-01: Play again is refused while a player has not claimed, so Sam claims first
{ const n = errs(tv2).length; send(tv2, { t: 'again' }); await until(() => errs(tv2).length > n, 5000, 'again refused');
  check(tv2.last.phase === 'end' && /still have gifts to claim/.test(errs(tv2).at(-1).err), 'Play again refused while Sam has not claimed: ' + errs(tv2).at(-1).err);
  const sc = await post({ code, pid: sam.hello.pid, key: sam.hello.key, address: privateKeyToAccount(generatePrivateKey()).address });
  check(sc.ok, 'Sam claimed' + (sc.ok ? '' : ': ' + sc.err)); }
send(tv2, { t: 'again' }); await until(() => tv2.last.phase === 'lobby', 5000, 'again');
autoOn = false; send(tv2, { t: 'speed', ms: 60000 }); // keep this game running until the host cancels it
send(tv2, { t: 'start' }); await until(() => tv2.last.host.chain?.status === 'awaiting', 20000, 'awaiting 2');
send(tv2, { t: 'fundCancel' }); await until(() => typeof tv2.last.host.chain === 'string' && tv2.last.phase === 'lobby', 5000, 'cancel');
check(true, 'host backed out of funding: room is back in the lobby');
const n0 = lastMsg(tv2, 'fundPlan');
send(tv2, { t: 'start' }); await until(() => tv2.last.host.chain?.status === 'awaiting' && lastMsg(tv2, 'fundPlan') !== n0, 20000, 'awaiting 3');
const plan2 = lastMsg(tv2, 'fundPlan');
check(plan2.roomId !== plan.roomId, 'a new plan (new room id) each start');
send(tv2, { t: 'fundAddr', address: host.address });
await until(() => tv2.last.host.chain.status === 'ready', 60000, 'ready 2');
const hs2 = await hostSends(plan2); send(tv2, { t: 'fundSent', tx: hs2[1] });
await until(() => tv2.last.phase === 'play' && tv2.last.host.funded, 90000, 'play 2');
const pot2 = BigInt(tv2.last.host.chain.potId);
const g2 = await pub.readContract({ address: dep.escrow, abi: ABI, functionName: 'getGifts', args: [pot2] });
const before = {}; for (const g of g2) before[g.token] = (before[g.token] ?? await bal(g.token, host.address));
check(tv2.last.phase === 'play', 'game 2 still in play when the host cancels');
send(tv2, { t: 'abort' });
await until(() => lastMsg(tv2, 'cancelTicket'), 20000, 'cancel ticket');
const tk = lastMsg(tv2, 'cancelTicket');
const ch = await hostWallet.sendTransaction({ to: tk.escrow, data: tk.data, value: 0n, ...FEES });
await pub.waitForTransactionReceipt({ hash: ch });
send(tv2, { t: 'abortSent', tx: ch });
await until(() => tv2.last.phase === 'lobby', 30000, 'lobby after cancel');
check(await pub.readContract({ address: dep.escrow, abi: ABI, functionName: 'cancelled', args: [pot2] }), `host cancelled pot ${pot2}: ${X(ch)}`);
const want = {}; for (const g of g2) want[g.token] = (want[g.token] || 0n) + g.amount;
let back = true; for (const t of Object.keys(want)) if ((await bal(t, host.address)) - before[t] !== want[t]) back = false;
check(back, 'every gift went back to the host wallet, room back in the lobby');
out.links.cancel = X(ch);

// ---------- round 3: sponsored demo pot + cap ----------
if (!REAL) {
  console.log('\n# round 3: sponsored demo pot (fallback) and the hourly cap');
  send(tv2, { t: 'start' }); await until(() => tv2.last.host.chain?.status === 'awaiting', 20000, 'awaiting 4');
  send(tv2, { t: 'fundSponsor' });
  await until(() => tv2.last.phase === 'play', 10000, 'sponsored play');
  await until(() => tv2.last.host.funded, 60000, 'sponsored funded');
  const c3 = tv2.last.host.chain;
  const p3 = await pub.readContract({ address: dep.escrow, abi: ABI, functionName: 'getPot', args: [BigInt(c3.potId)] });
  check(c3.fundedBy === 'sponsor' && p3.host.toLowerCase() === dep.relayer.toLowerCase(), `demo pot is labelled sponsor and funded by the relayer ${p3.host}`);
  send(tv2, { t: 'abort' }); await until(() => tv2.last.phase === 'lobby', 30000, 'sponsored cancel');
  check(await pub.readContract({ address: dep.escrow, abi: ABI, functionName: 'cancelled', args: [BigInt(c3.potId)] }), 'sponsored pot cancelled by the relayer, back to the lobby');
  send(tv2, { t: 'start' }); await until(() => tv2.last.host.chain?.status === 'awaiting', 20000, 'awaiting 5');
  const e0 = errs(tv2).length; send(tv2, { t: 'fundSponsor' });
  await until(() => errs(tv2).length > e0, 5000, 'cap error');
  check(tv2.last.phase === 'lobby' && /breather/.test(errs(tv2).at(-1).err), 'second demo pot this hour refused (SPONSOR_PER_HOUR=1): ' + errs(tv2).at(-1).err);
  send(tv2, { t: 'fundCancel' });
}
fs.writeFileSync(process.env.OUT || 'test-host-fund.last.json', JSON.stringify(out, null, 2));
console.log(JSON.stringify(out.links, null, 1));
console.log(fails ? `${fails} FAILED` : 'ALL PASS');
process.exit(fails ? 1 : 0);
