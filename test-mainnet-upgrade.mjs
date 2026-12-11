// Escrow upgrade v5 -> v6 on a LOCAL anvil fork of Base mainnet: rooms funded on the OLD escrow keep working after the
// server switches to the new one (every room stores its escrow address, chain.mjs escrowOf()).
//   ~/.foundry/bin/anvil --fork-url https://mainnet.base.org --port 8572 &
//   (cd contracts && forge build)
//   node test-mainnet-upgrade.mjs            # FORK_RPC=http://127.0.0.1:8572 PORT=8895
// The v5 escrow is built from git (V5_COMMIT, contracts/src as deployed on mainnet at 0x0caa...6408) with forge.
// 1) server on v5: room A is played to the end (nobody claims), room B is left in play.
// 2) server restarted on the v6 deployment (same router, same oracle key, same data dir).
// 3) room A: the player's claim is paid from the v5 escrow. room B: cancel ticket in the v5 format, refund from v5.
// 4) the next pot of room B opens on v6 and its cancel ticket carries a deadline.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createPublicClient, createWalletClient, http, parseAbi, parseEventLogs, keccak256, encodeAbiParameters, toHex, getAddress } from 'viem';
import { loadFund } from './test-fundcheck.mjs';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const RPC = process.env.FORK_RPC || 'http://127.0.0.1:8572', PORT = +(process.env.PORT || 8895);
if (!/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(RPC)) { console.log('FORK_RPC must be a local anvil fork'); process.exit(2); }
let fails = 0; const check = (ok, msg) => { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) fails++; };
const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (f, ms = 30000, what = '') => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return; await wait(100); } throw new Error('timeout ' + what); };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sjm-'));
const chain = { id: 8453, name: 'Base fork', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC) });
const rpc = (method, params) => pub.request({ method, params });
check((await pub.getChainId()) === 8453, 'anvil fork reports chain id 8453');
const ERC = parseAbi(['function balanceOf(address) view returns (uint256)', 'function decimals() view returns (uint8)', 'function symbol() view returns (string)', 'function allowance(address,address) view returns (uint256)']);
const ESC = parseAbi(['function setMaxPot(uint256)', 'function setMaxGift(uint256)', 'function setAllowlistOn(bool)', 'function setHostAllowed(address,bool)', 'function setOpenPaused(bool)', 'function maxPot() view returns (uint256)', 'function owner() view returns (address)']);
const RTR = parseAbi(['function setStock(address stock, address pool, int24 tickSpacing)', 'function quote(address stock, uint256 usdcIn) view returns (uint256)']);
const newAcct = async (eth = '0x56BC75E2D63100000') => { const k = generatePrivateKey(), a = privateKeyToAccount(k); await rpc('anvil_setBalance', [a.address, eth]); return { k, a, w: createWalletClient({ account: a, chain, transport: http(RPC) }) }; };
const mined = async h => { const r = await pub.waitForTransactionReceipt({ hash: h }); if (r.status !== 'success') throw new Error('reverted ' + h); return r; };


import { execFileSync } from 'node:child_process';
/* ---------------- v5 escrow artifact from git ---------------- */
const V5_COMMIT = process.env.V5_COMMIT || '439f4ae';
const V5 = path.join(TMP, 'v5'); fs.mkdirSync(path.join(V5, 'src'), { recursive: true });
for (const f of ['StockjackEscrow.sol', 'Tokens.sol', 'IStockRouter.sol']) fs.writeFileSync(path.join(V5, 'src', f), execFileSync('git', ['show', `${V5_COMMIT}:contracts/src/${f}`], { cwd: DIR }));
fs.copyFileSync(path.join(DIR, 'contracts/foundry.toml'), path.join(V5, 'foundry.toml'));
execFileSync(process.env.FORGE || path.join(os.homedir(), '.foundry/bin/forge'), ['build', '--root', V5], { stdio: 'pipe' });
const art5 = (() => { const j = JSON.parse(fs.readFileSync(path.join(V5, 'out/StockjackEscrow.sol/StockjackEscrow.json'), 'utf8')); return { abi: j.abi, bytecode: j.bytecode.object }; })();
const art = n => { const j = JSON.parse(fs.readFileSync(path.join(DIR, `contracts/out/${n}.sol/${n}.json`), 'utf8')); return { abi: j.abi, bytecode: j.bytecode.object }; };

const relayer = await newAcct(), owner = await newAcct(), host = await newAcct();
const keyFile = path.join(TMP, 'relayer.key'); fs.writeFileSync(keyFile, relayer.k, { mode: 0o600 });
const MS = JSON.parse(fs.readFileSync(path.join(DIR, 'contracts/mainnet-stocks.json'), 'utf8'));
const deploy = async (a, args) => (await mined(await owner.w.deployContract({ ...a, args }))).contractAddress;
const router = await deploy(art('AeroStockRouter'), [owner.a.address, MS.usdc, MS.aeroRouter]);
for (const s of MS.stocks) await mined(await owner.w.writeContract({ address: router, abi: RTR, functionName: 'setStock', args: [s.address, s.pool, s.tickSpacing] }));
const VABI = parseAbi(['function VERSION() view returns (uint256)', 'function getGifts(uint256) view returns ((address token, uint256 amount, bool claimed)[])', 'function cancelled(uint256) view returns (bool)',
  'function cancel(uint256 potId, bytes sig)', 'function cancel(uint256 potId, uint256 deadline, bytes sig)']);
const mkEscrow = async a => { const e = getAddress(await deploy(a, [owner.a.address, MS.usdc, router, relayer.a.address]));
  for (const [fn, v] of [['setMaxPot', 50_000_000n], ['setMaxGift', 20_000_000n], ['setAllowlistOn', true]]) await mined(await owner.w.writeContract({ address: e, abi: ESC, functionName: fn, args: [v] }));
  await mined(await owner.w.writeContract({ address: e, abi: ESC, functionName: 'setHostAllowed', args: [host.a.address, true] })); return e; };
const OLD = await mkEscrow(art5), NEW = await mkEscrow(art('StockjackEscrow'));
const ver = e => pub.readContract({ address: e, abi: VABI, functionName: 'VERSION' });
check((await ver(OLD)) === 5n && (await ver(NEW)) === 6n, `old escrow ${OLD} is v5 (source of ${V5_COMMIT}), new escrow ${NEW} is v6, same router and oracle`);
const stocks = Object.fromEntries(MS.stocks.map(s => [s.ticker, { address: s.address, symbol: s.symbol, name: s.name, decimals: s.decimals, pool: s.pool, tickSpacing: s.tickSpacing }]));
const base = { chainId: 8453, name: 'Base', explorer: 'https://basescan.org', usdc: MS.usdc, router, oracle: relayer.a.address, relayer: relayer.a.address, deployBlock: Number(await pub.getBlockNumber()), stocks };
const fileOld = path.join(TMP, 'dep-v5.json'), fileNew = path.join(TMP, 'dep-v6.json');
fs.writeFileSync(fileOld, JSON.stringify({ ...base, escrow: OLD, escrowVersion: 5 }, null, 2));
fs.writeFileSync(fileNew, JSON.stringify({ ...base, escrow: NEW, escrowVersion: 6, legacyEscrows: [{ address: OLD, version: 5 }] }, null, 2));
await rpc('anvil_setStorageAt', [MS.usdc, keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [host.a.address, 9n])), toHex(40_000_000n, { size: 32 })]);
const bal = (tok, who) => pub.readContract({ address: tok, abi: ERC, functionName: 'balanceOf', args: [who] });
const gifts = (e, pot) => pub.readContract({ address: e, abi: VABI, functionName: 'getGifts', args: [BigInt(pot)] });

let srv = null, slog = '';
const boot = async file => { slog = ''; srv = spawn(process.execPath, ['server.mjs'], { cwd: DIR, env: { ...process.env, CHAIN_ID: '8453', RPC_URL: RPC, CHAIN_FILE: file, STOCKJACK_KEY_FILE: keyFile, FUND_POLL_MS: '400', PORT: String(PORT), DATA_DIR: path.join(TMP, 'data'), CHAIN: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stdout.on('data', d => slog += d); srv.stderr.on('data', d => slog += d); await until(() => /Stockjack on/.test(slog), 30000, 'server boot'); };
const halt = async () => { if (!srv) return; const p = new Promise(r => srv.on('exit', r)); srv.kill('SIGTERM'); await p; srv = null; };
process.on('exit', () => { try { srv?.kill('SIGTERM'); } catch {} });
const BASE = 'http://localhost:' + PORT, WS = BASE.replace(/^http/, 'ws') + '/ws';
const open = q => new Promise((res, rej) => { const ws = new WebSocket(WS + '?' + q); const st = { ws, msgs: [], errs: [], tickets: [] }; ws.on('message', d => { const x = JSON.parse(d); st.msgs.push(x); if (x.t === 'state') st.last = x.s; if (x.t === 'hello') st.hello = x; if (x.t === 'error') st.errs.push(x.err); if (x.t === 'fundPlan') st.plan = x; if (x.t === 'cancelTicket') st.tickets.push(x); }); ws.on('open', () => { st.tx = o => ws.send(JSON.stringify(o)); res(st); }); ws.on('error', rej); });
const mk = async name => { const h = await open('role=phone&create=1&name=' + name); await until(() => h.hello && h.last);
  h.tx({ t: 'speed', ms: 300 }); h.tx({ t: 'fillBots', n: 3 }); await until(() => h.last.players.length === 3);
  h.tx({ t: 'host', gifts: 3, mode: 'custom', amounts: [1, 1, 1], stocks: ['AAPL', 'TSLA', 'AMZN'] }); await until(() => h.last.host.total === 3); return h; };
const fund = async h => {
  h.plan = null; h.tx({ t: 'start' }); await until(() => h.last.host.chain?.status === 'awaiting', 30000, 'awaiting');
  h.tx({ t: 'fundEligible', eligible: true }); await until(() => h.plan, 10000, 'fundPlan');
  h.tx({ t: 'fundAddr', address: host.a.address, eligible: true }); await until(() => h.last.host.chain?.status === 'ready', 20000, 'ready');
  const P = h.plan;
  await mined(await host.w.sendTransaction({ to: P.calls[0].to, data: P.calls[0].data }));
  const tx = await host.w.sendTransaction({ to: P.calls[1].to, data: P.calls[1].data, gas: BigInt(P.calls[1].gas) }); await mined(tx);
  h.tx({ t: 'fundSent', tx }); await until(() => h.last.phase === 'play', 30000, 'play');
  return P;
};
const SEL = { v5: '0x' + keccak256(toHex('cancel(uint256,bytes)')).slice(2, 10), v6: '0x' + keccak256(toHex('cancel(uint256,uint256,bytes)')).slice(2, 10) };
try {
  /* ---- 1) server on the v5 escrow ---- */
  await boot(fileOld);
  const a = await mk('Ann');
  const PA = await fund(a);
  const play = () => { const s = a.last; if (s?.phase === 'play' && s.chooser === a.hello.pid && a.b !== s.events.at(-1)?.id) { a.b = s.events.at(-1)?.id; a.tx(s.finalSwap ? { t: 'keep' } : { t: 'unwrap', gift: s.gifts.find(x => !x.open).id }); } };
  a.ws.on('message', play); play();
  await until(() => a.last.phase === 'end', 90000, 'end A');
  await until(() => ['done', 'error'].includes(a.last.host.returned?.status), 60000, 'leftovers A');
  const potA = a.last.host.chain.potId;
  check(getAddress(PA.escrow) === OLD && getAddress(a.last.host.chain.escrow) === OLD && (await gifts(OLD, potA)).filter(g => !g.claimed).length === 1, `room A: pot ${potA} on the v5 escrow, game over, the player's gift is still unclaimed`);
  const b = await mk('Bob');
  const PB = await fund(b);
  const potB = b.last.host.chain.potId;
  check(getAddress(PB.escrow) === OLD && b.last.phase === 'play', `room B: pot ${potB} on the v5 escrow, game in play`);
  await wait(300); a.ws.close(); b.ws.close();
  await halt();

  /* ---- 2) restart on the v6 deployment ---- */
  await boot(fileNew);
  const api = await (await fetch(BASE + '/api/chain')).json();
  check(getAddress(api.escrow) === NEW, 'server restarted on the v6 deployment: /api/chain names the new escrow');
  /* ---- 3a) room A: claim paid from the OLD escrow ---- */
  const a2 = await open(`role=phone&code=${a.hello.code}&pid=${a.hello.pid}&key=${a.hello.key}`); await until(() => a2.hello && a2.last, 15000, 'rejoin A');
  check(a2.last.phase === 'end' && getAddress(a2.last.host.chain.escrow) === OLD, 'room A restored from disk, still bound to the v5 escrow');
  const mine = a2.last.gifts.find(g => g.owner === a.hello.pid), tok = stocks[mine.ticker].address, dest = privateKeyToAccount(generatePrivateKey()).address;
  const c = await fetch(BASE + '/api/claim', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: a.hello.code, pid: a.hello.pid, key: a.hello.key, address: dest, eligible: true }) }).then(async r => ({ status: r.status, ...(await r.json()) }));
  const rcpt = c.tx ? await pub.getTransactionReceipt({ hash: c.tx }) : null;
  const gA = await gifts(OLD, potA);
  check(c.ok && (await bal(tok, dest)) > 0n && rcpt && getAddress(rcpt.to) === OLD && gA.every(g => g.claimed), `claim after the upgrade: ${c.amount} ${c.symbol} paid from the v5 escrow (tx to ${rcpt?.to})` + (c.ok ? '' : ' :: ' + c.err));
  /* ---- 3b) room B: cancel on the OLD escrow with a v5 ticket ---- */
  const b2 = await open(`role=phone&code=${b.hello.code}&pid=${b.hello.pid}&key=${b.hello.key}`); await until(() => b2.hello && b2.last, 15000, 'rejoin B');
  check(b2.last.phase === 'play' && getAddress(b2.last.host.chain.escrow) === OLD && !b2.last.aborted, 'room B restored in play on the v5 escrow');
  const before = await Promise.all(['AAPL', 'TSLA', 'AMZN'].map(t => bal(stocks[t].address, host.a.address)));
  b2.tx({ t: 'abort' }); await until(() => b2.tickets.length === 1, 15000, 'ticket B');
  const tk = b2.tickets[0];
  check(loadFund(b2.last)._checkTicket(tk) === true, 'the fund sheet\'s own check (public/fund.js) accepts the real v5 cancel ticket');
  check(getAddress(tk.escrow) === OLD && tk.data.startsWith(SEL.v5) && tk.deadline == null && b2.last.aborted === true, 'cancel ticket for the old pot is in the v5 format (cancel(potId, sig), no deadline), room aborted');
  await mined(await host.w.sendTransaction({ to: tk.escrow, data: tk.data }));
  await until(() => b2.last.phase === 'lobby' && !b2.last.aborted, 30000, 'lobby B');
  const after = await Promise.all(['AAPL', 'TSLA', 'AMZN'].map(t => bal(stocks[t].address, host.a.address)));
  check(await pub.readContract({ address: OLD, abi: VABI, functionName: 'cancelled', args: [BigInt(potB)] }) && after.every((x, i) => x > before[i]), 'v5 pot cancelled on the old escrow, every gift back with the host, room back in the lobby');
  /* ---- 4) the next pot of room B is on v6 ---- */
  const PB2 = await fund(b2);
  const potB2 = b2.last.host.chain.potId;
  check(getAddress(PB2.escrow) === NEW && getAddress(b2.last.host.chain.escrow) === NEW && (await gifts(NEW, potB2)).length === 3, `new game in the same room: pot ${potB2} opened on the v6 escrow`);
  b2.tx({ t: 'abort' }); await until(() => b2.tickets.length === 2, 15000, 'ticket B2');
  const tk2 = b2.tickets[1], nowS = Number((await pub.getBlock()).timestamp);
  check(loadFund(b2.last)._checkTicket(tk2) === true && loadFund(b2.last)._checkTicket(tk) === false, 'the fund sheet\'s own check accepts the real v6 cancel ticket and refuses the old room\'s ticket (other escrow)');
  check(getAddress(tk2.escrow) === NEW && tk2.data.startsWith(SEL.v6) && tk2.deadline > nowS + 500 && tk2.deadline <= nowS + 660, `v6 cancel ticket: cancel(potId, deadline, sig), deadline in ${tk2.deadline - nowS} s`);
  // the v5-format call does not exist on v6, and an expired v6 ticket is dead
  const snap = await rpc('evm_snapshot', []);
  await rpc('evm_increaseTime', [700]); await rpc('evm_mine', []);
  const late = await host.w.sendTransaction({ to: tk2.escrow, data: tk2.data, gas: 1_500_000n }).then(h => pub.waitForTransactionReceipt({ hash: h })).then(r => r.status, () => 'reverted');
  check(late === 'reverted' && !(await pub.readContract({ address: NEW, abi: VABI, functionName: 'cancelled', args: [BigInt(potB2)] })), 'the same ticket 11 minutes later: reverted (Expired), the pot is not cancelled');
  await rpc('evm_revert', [snap]);
  await mined(await host.w.sendTransaction({ to: tk2.escrow, data: tk2.data }));
  await until(() => b2.last.phase === 'lobby' && !b2.last.aborted, 30000, 'lobby B2');
  check(await pub.readContract({ address: NEW, abi: VABI, functionName: 'cancelled', args: [BigInt(potB2)] }) && (await gifts(NEW, potB2)).every(g => g.claimed), 'inside the 10 minutes the v6 ticket cancels the pot (wallet gas estimate was enough), room back in the lobby');
} catch (e) { check(false, 'E2E: ' + e.message + '\n' + slog.split('\n').slice(-15).join('\n')); }
await halt();
console.log(fails ? `\n${fails} FAILED` : '\nALL PASS (escrow v5 -> v6 upgrade on a local Base fork)');
process.exit(fails ? 1 : 0);
