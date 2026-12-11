// Audit F-08 (rest): while the mainnet escrow is invite only, a room costs NO RPC call until an invited wallet is
// connected: the pot plan is a draft (order + amounts, no prices), the invite list is the first read of a wallet check.
// LOCAL anvil fork of Base mainnet only. The server talks to the fork through a counting JSON-RPC proxy.
//   ~/.foundry/bin/anvil --fork-url https://mainnet.base.org --port 8572 &
//   (cd contracts && forge build) && node test-mainnet-invite.mjs      # FORK_RPC=http://127.0.0.1:8572 PORT=8894
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createPublicClient, createWalletClient, http as vhttp, parseAbi, keccak256, encodeAbiParameters, toHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { SIM_ADDR } from './server/chain.mjs';
import { loadFund } from './test-fundcheck.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const RPC = process.env.FORK_RPC || 'http://127.0.0.1:8572', PORT = +(process.env.PORT || 8894), PPORT = PORT + 100;
if (!/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(RPC)) { console.log('FORK_RPC must be a local anvil fork'); process.exit(2); }
let fails = 0, passes = 0; const check = (ok, msg) => { console.log((ok ? 'PASS ' : 'FAIL ') + msg); ok ? passes++ : fails++; };
const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (f, ms = 30000, what = '') => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return; await wait(100); } throw new Error('timeout ' + what); };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sjinv-'));
const chain = { id: 8453, name: 'Base fork', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: vhttp(RPC) });
const rpc = (method, params) => pub.request({ method, params });
const ERC = parseAbi(['function balanceOf(address) view returns (uint256)']);
const ESC = parseAbi(['function setMaxPot(uint256)', 'function setMaxGift(uint256)', 'function setAllowlistOn(bool)', 'function setHostAllowed(address,bool)']);
const RTR = parseAbi(['function setStock(address stock, address pool, int24 tickSpacing)']);
const newAcct = async () => { const k = generatePrivateKey(), a = privateKeyToAccount(k); await rpc('anvil_setBalance', [a.address, '0x56BC75E2D63100000']); return { k, a, w: createWalletClient({ account: a, chain, transport: vhttp(RPC) }) }; };
const mined = async h => { const r = await pub.waitForTransactionReceipt({ hash: h }); if (r.status !== 'success') throw new Error('reverted ' + h); return r; };

const MS = JSON.parse(fs.readFileSync(path.join(DIR, 'contracts/mainnet-stocks.json'), 'utf8'));
const art = n => { const j = JSON.parse(fs.readFileSync(path.join(DIR, `contracts/out/${n}.sol/${n}.json`), 'utf8')); return { abi: j.abi, bytecode: j.bytecode.object }; };
const owner = await newAcct(), relayer = await newAcct(), host = await newAcct(), stranger = await newAcct();
const keyFile = path.join(TMP, 'relayer.key'); fs.writeFileSync(keyFile, relayer.k, { mode: 0o600 });
const deploy = async (n, args) => (await mined(await owner.w.deployContract({ ...art(n), args }))).contractAddress;
const router = await deploy('AeroStockRouter', [owner.a.address, MS.usdc, MS.aeroRouter]);
for (const s of MS.stocks) await mined(await owner.w.writeContract({ address: router, abi: RTR, functionName: 'setStock', args: [s.address, s.pool, s.tickSpacing] }));
const escrow = await deploy('StockjackEscrow', [owner.a.address, MS.usdc, router, relayer.a.address]);
const asOwner = async (fn, args) => mined(await owner.w.writeContract({ address: escrow, abi: ESC, functionName: fn, args }));
await asOwner('setMaxPot', [50_000_000n]); await asOwner('setMaxGift', [20_000_000n]); await asOwner('setAllowlistOn', [true]); await asOwner('setHostAllowed', [host.a.address, true]);
const dep = { chainId: 8453, name: 'Base', explorer: 'https://basescan.org', usdc: MS.usdc, router, escrow, escrowVersion: 6, oracle: relayer.a.address, relayer: relayer.a.address, deployBlock: Number(await pub.getBlockNumber()),
  stocks: Object.fromEntries(MS.stocks.map(s => [s.ticker, { address: s.address, symbol: s.symbol, name: s.name, decimals: s.decimals, pool: s.pool, tickSpacing: s.tickSpacing }])) };
const depFile = path.join(TMP, 'fork-8453.json'); fs.writeFileSync(depFile, JSON.stringify(dep, null, 2));
for (const a of [host.a.address, stranger.a.address]) await rpc('anvil_setStorageAt', [MS.usdc, keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [a, 9n])), toHex(100_000_000n, { size: 32 })]);

/* counting proxy: every JSON-RPC request the server makes */
const seen = []; // {method, to}
const proxy = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', async () => {
  try { const j = JSON.parse(b); for (const x of Array.isArray(j) ? j : [j]) seen.push({ method: x.method, to: String(x.params?.[0]?.to || x.params?.[0]?.address || '').toLowerCase() }); } catch {}
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: b }); res.writeHead(r.status, { 'content-type': 'application/json' }); res.end(await r.text()); }); });
await new Promise(r => proxy.listen(PPORT, '127.0.0.1', r));
// what a pot plan or a watcher costs: router quotes, the swap simulation, log scans, block number reads
const costly = l => l.filter(x => x.to === router.toLowerCase() || x.to === SIM_ADDR.toLowerCase() || x.method === 'eth_getLogs' || x.method === 'eth_blockNumber');
const sims = l => l.filter(x => x.to === SIM_ADDR.toLowerCase()).length;

const ENV = { CHAIN_ID: '8453', RPC_URL: `http://127.0.0.1:${PPORT}`, CHAIN_FILE: depFile, STOCKJACK_KEY_FILE: keyFile, FUND_POLL_MS: '400', PORT: String(PORT), DATA_DIR: path.join(TMP, 'data') };
const srv = spawn(process.execPath, ['server.mjs'], { cwd: DIR, env: { ...process.env, ...ENV }, stdio: ['ignore', 'pipe', 'pipe'] });
let slog = ''; srv.stdout.on('data', d => slog += d); srv.stderr.on('data', d => slog += d);
const stop = () => { try { srv.kill('SIGTERM'); } catch {} try { proxy.close(); } catch {} };
process.on('exit', stop);
try {
  await until(() => /Stockjack on/.test(slog), 30000, 'server boot');
  const BASE = 'http://localhost:' + PORT, WS = 'ws://localhost:' + PORT + '/ws';
  const api = await (await fetch(BASE + '/api/chain')).json();
  check(api.mainnet === true && api.caps.inviteOnly === true, '/api/chain: mainnet, invite only');
  const open = q => new Promise((res, rej) => { const ws = new WebSocket(WS + '?' + q); const st = { ws, errs: [], plans: [] }; ws.on('message', d => { const x = JSON.parse(d); if (x.t === 'state') st.last = x.s; if (x.t === 'hello') st.hello = x; if (x.t === 'error') st.errs.push(x.err); if (x.t === 'fundPlan') { st.plan = x; st.plans.push(x); } }); ws.on('open', () => res(st)); ws.on('error', rej); });
  const room = async name => { const h = await open('role=phone&create=1&name=' + name); await until(() => h.hello && h.last); h.tx = o => h.ws.send(JSON.stringify(o)); h.tx({ t: 'fillBots', n: 3 }); await until(() => h.last.players.length === 3);
    h.tx({ t: 'host', gifts: 3, mode: 'custom', amounts: [20, 20, 10] }); await until(() => h.last.host.total === 50); return h; };
  const saved = code => JSON.parse(fs.readFileSync(path.join(TMP, 'data', 'rooms', code + '.json'), 'utf8')).room;
  const lastErr = async (h, f, what) => { const n = h.errs.length; f(); await until(() => h.errs.length > n, 15000, what); return h.errs.at(-1); };

  /* ---- a stranger's room ---- */
  const s = await room('Stranger');
  let n0 = seen.length;
  s.tx({ t: 'start' }); await until(() => s.last.host.chain?.status === 'awaiting', 15000, 'awaiting');
  await wait(400);
  let d = seen.slice(n0);
  check(costly(d).length === 0, `start on an invite-only escrow: room is 'awaiting' with 0 price / simulation / log RPC calls (${d.length} calls in total: ${[...new Set(d.map(x => x.method))].join(' ') || 'none'})`);
  const sp = saved(s.hello.code);
  check(sp._plan?.draft === true && sp._plan.minOut == null && sp._plan.stocks.length === 3 && !sp._issued?.length, 'the plan on disk is a draft: order and amounts, no minOut, no room id on the F-06 list');
  s.tx({ t: 'fundEligible', eligible: true }); await until(() => s.plan, 10000, 'fundPlan');
  check(s.plan.pending === true && s.plan.calls.length === 0 && !s.plan.roomId && s.plan.totalUsd === 50 && s.plan.gifts === 3, 'after the eligibility tick the host gets a pending plan: $50, 3 gifts, no wallet calls, no room id');
  n0 = seen.length;
  const e1 = await lastErr(s, () => s.tx({ t: 'fundReplan' }), 'replan');
  check(/Connect your wallet first/.test(e1) && costly(seen.slice(n0)).length === 0, 'fundReplan cannot force prices out of a draft: "' + e1 + '", 0 costly calls');
  n0 = seen.length;
  s.tx({ t: 'fundAddr', address: stranger.a.address, eligible: true });
  await until(() => s.last.host.chain?.err, 20000, 'invite err'); await wait(400);
  d = seen.slice(n0);
  check(s.last.host.chain.err === 'This beta is invite only' && s.last.host.chain.status === 'awaiting' && costly(d).length === 0 && d.length <= 6,
    `a wallet that is not invited: "${s.last.host.chain.err}" after ${d.length} RPC call(s) (${[...new Set(d.map(x => x.method))].join(' ')}), no prices, no simulation, no watcher`);
  check(saved(s.hello.code)._plan.draft === true && s.plans.every(p => p.calls.length === 0), 'the stranger never saw wallet calls, the plan is still a draft');
  s.tx({ t: 'fundMode', mode: 'tokens' }); await wait(500);
  check(costly(seen.slice(n0)).length === 0 && s.plan.pending === true, 'switching to "Use stock I own" without an invited wallet costs nothing either');
  s.ws.close();

  /* ---- the invited host ---- */
  const h = await room('Mom');
  h.tx({ t: 'start' }); await until(() => h.last.host.chain?.status === 'awaiting', 15000, 'awaiting');
  h.tx({ t: 'fundEligible', eligible: true }); await until(() => h.plan, 10000, 'fundPlan');
  n0 = seen.length;
  h.tx({ t: 'fundAddr', address: host.a.address, eligible: true });
  await until(() => h.last.host.chain?.status === 'ready' && h.plan.calls.length === 2, 20000, 'ready');
  const hp = saved(h.hello.code);
  check(loadFund(h.last)._check(h.plan) === '', 'the fund sheet\'s own check (public/fund.js) accepts the server\'s real USDC plan: exact approve to the escrow + openPot');
  check(sims(seen.slice(n0)) >= 1 && !hp._plan.draft && hp._plan.minOut.length === 3 && hp._plan.sim.length === 3 && hp._issued?.[0]?.roomId === hp._plan.roomId && h.plan.roomId === hp._plan.roomId,
    'invited wallet: the draft is priced by simulation right after the invite check, recorded for F-06, and the wallet calls are released');
  const P = h.plan;
  await mined(await host.w.sendTransaction({ to: P.calls[0].to, data: P.calls[0].data }));
  const h2 = await host.w.sendTransaction({ to: P.calls[1].to, data: P.calls[1].data, gas: BigInt(P.calls[1].gas) }); await mined(h2);
  h.tx({ t: 'fundSent', tx: h2 }); await until(() => h.last.phase === 'play', 30000, 'play');
  check(h.last.host.chain.status === 'funded' && (await pub.readContract({ address: MS.usdc, abi: ERC, functionName: 'balanceOf', args: [host.a.address] })) === 50_000_000n, 'the invited host funded the $50 pot and the game started (same taps as before: start, tick, connect, fund)');
  h.ws.close();

  /* ---- invite list off: plans are priced at start as before ---- */
  await asOwner('setAllowlistOn', [false]);
  await until(async () => (await (await fetch(BASE + '/api/chain')).json()).caps.inviteOnly === false, 90000, 'caps refresh'); // the server re-reads the caps every 60 s
  const o = await room('Open');
  n0 = seen.length;
  o.tx({ t: 'start' }); await until(() => o.last.host.chain?.status === 'awaiting', 15000, 'awaiting');
  o.tx({ t: 'fundEligible', eligible: true }); await until(() => o.plan, 10000, 'fundPlan');
  check(sims(seen.slice(n0)) === 1 && o.plan.calls.length === 2 && !o.plan.pending, 'invite list off: the plan is priced at start and the calls come with the eligibility tick (unchanged)');
  o.ws.close();
} catch (e) { check(false, 'E2E: ' + e.message + '\n' + slog.split('\n').slice(-12).join('\n')); }
stop();
console.log(fails ? `\n${fails} FAILED, ${passes} passed` : `\nALL PASS ${passes}/${passes} (invite check before any pot work on a local Base fork)`);
process.exit(fails ? 1 : 0);
