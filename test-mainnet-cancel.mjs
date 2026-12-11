// Audit F-02 / F-07 / F-08 on a LOCAL anvil fork of Base mainnet: a cancel ticket is final for the room, the server
// listens on loopback and believes forwarded IPs only with the proxy secret, funding watchers are capped, RPC_URL lists.
// Setup lines are shared with test-mainnet-config.mjs.
//   ~/.foundry/bin/anvil --fork-url https://mainnet.base.org --port 8572 &
//   (cd contracts && forge build)            # needs contracts/out (AeroStockRouter, StockjackEscrow v4)
//   node test-mainnet-cancel.mjs             # FORK_RPC=http://127.0.0.1:8572 PORT=8896
// Deployment: contracts/fork-8453.json if it matches this fork (code at the escrow), else the test deploys
// AeroStockRouter + StockjackEscrow v4 on the fork itself with a throwaway key (anvil_setBalance) and writes
// a deployment file to the temp dir. The relayer/oracle key is a throwaway too (never ~/.stockjack).
import fs from 'node:fs';
import http_ from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createPublicClient, createWalletClient, http, parseAbi, parseEventLogs, keccak256, encodeAbiParameters, toHex, getAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { initChain } from './server/chain.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const RPC = process.env.FORK_RPC || 'http://127.0.0.1:8572', PORT = +(process.env.PORT || 8896);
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

/* ---------------- deployment on the fork ---------------- */
// Reuse a deployment made by contracts/deploy-mainnet.mjs on this fork: TEST_KEY_FILE=<its oracle/relayer key file (an anvil test key)>
// [CHAIN_FILE=contracts/fork-8453.json]. The test then sets the caps it expects ($25 / $10) as the impersonated owner.
const acctOf = async f => { let k = fs.readFileSync(f, 'utf8').trim(); if (!k.startsWith('0x')) k = '0x' + k; const a = privateKeyToAccount(k); await rpc('anvil_setBalance', [a.address, '0x56BC75E2D63100000']); return { k, a, w: createWalletClient({ account: a, chain, transport: http(RPC) }) }; };
const relayer = process.env.TEST_KEY_FILE ? await acctOf(process.env.TEST_KEY_FILE) : await newAcct(); // oracle + relayer for this test
const keyFile = path.join(TMP, 'relayer.key'); fs.writeFileSync(keyFile, relayer.k, { mode: 0o600 });
const MS = JSON.parse(fs.readFileSync(path.join(DIR, 'contracts/mainnet-stocks.json'), 'utf8'));
let dep = null, owner = null, depSrc = '';
try {
  const d = JSON.parse(fs.readFileSync(process.env.CHAIN_FILE || path.join(DIR, 'contracts/fork-8453.json'), 'utf8'));
  if (((await pub.getCode({ address: d.escrow })) || '0x').length > 4 && getAddress(d.oracle) === relayer.a.address) { dep = d; depSrc = (process.env.CHAIN_FILE || 'contracts/fork-8453.json') + ', v' + d.escrowVersion + ', reused'; }
} catch {}
if (!dep) {
  owner = await newAcct();
  const art = n => { const j = JSON.parse(fs.readFileSync(path.join(DIR, `contracts/out/${n}.sol/${n}.json`), 'utf8')); return { abi: j.abi, bytecode: j.bytecode.object }; };
  const deploy = async (n, args) => (await mined(await owner.w.deployContract({ ...art(n), args }))).contractAddress;
  const router = await deploy('AeroStockRouter', [owner.a.address, MS.usdc, MS.aeroRouter]);
  for (const s of MS.stocks) await mined(await owner.w.writeContract({ address: router, abi: RTR, functionName: 'setStock', args: [s.address, s.pool, s.tickSpacing] }));
  const escrow = await deploy('StockjackEscrow', [owner.a.address, MS.usdc, router, relayer.a.address]);
  await mined(await owner.w.writeContract({ address: escrow, abi: ESC, functionName: 'setMaxPot', args: [25_000_000n] }));
  await mined(await owner.w.writeContract({ address: escrow, abi: ESC, functionName: 'setMaxGift', args: [10_000_000n] }));
  dep = { chainId: 8453, name: 'Base', explorer: 'https://basescan.org', usdc: MS.usdc, router, escrow, escrowVersion: 6, oracle: relayer.a.address, relayer: relayer.a.address, deployBlock: Number(await pub.getBlockNumber()),
    stocks: Object.fromEntries(MS.stocks.map(s => [s.ticker, { address: s.address, symbol: s.symbol, name: s.name, decimals: s.decimals, pool: s.pool, tickSpacing: s.tickSpacing }])) };
  depSrc = 'deployed by this test from contracts/out';
}
if (!owner) { // reused deployment: the caps this test expects
  const oa = await pub.readContract({ address: dep.escrow, abi: ESC, functionName: 'owner' });
  await rpc('anvil_setBalance', [oa, '0x56BC75E2D63100000']); await rpc('anvil_impersonateAccount', [oa]);
  const ow = createWalletClient({ account: oa, chain, transport: http(RPC) });
  await mined(await ow.writeContract({ address: dep.escrow, abi: ESC, functionName: 'setMaxPot', args: [25_000_000n] }));
  await mined(await ow.writeContract({ address: dep.escrow, abi: ESC, functionName: 'setMaxGift', args: [10_000_000n] }));
}
const depFile = path.join(TMP, 'fork-8453.json'); fs.writeFileSync(depFile, JSON.stringify(dep, null, 2));
console.log(`deployment (${depSrc}): escrow ${dep.escrow} router ${dep.router}`);
const ENV = { CHAIN_ID: '8453', RPC_URL: RPC, CHAIN_FILE: depFile, STOCKJACK_KEY_FILE: keyFile, FUND_POLL_MS: '400' };
Object.assign(process.env, ENV); delete process.env.CHAIN;



const host = await newAcct();
const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [host.a.address, 9n]));
await rpc('anvil_setStorageAt', [dep.usdc, slot, toHex(40_000_000n, { size: 32 })]);
const ownerAddr = await pub.readContract({ address: dep.escrow, abi: ESC, functionName: 'owner' });
await rpc('anvil_setBalance', [ownerAddr, '0x56BC75E2D63100000']); await rpc('anvil_impersonateAccount', [ownerAddr]);
await mined(await createWalletClient({ account: ownerAddr, chain, transport: http(RPC) }).writeContract({ address: dep.escrow, abi: ESC, functionName: 'setHostAllowed', args: [host.a.address, true] }));
const EGET = parseAbi(['function getGifts(uint256) view returns ((address token, uint256 amount, bool claimed)[])', 'function cancelled(uint256) view returns (bool)', 'function VERSION() view returns (uint256)']);
const VER = Number(await pub.readContract({ address: dep.escrow, abi: EGET, functionName: 'VERSION' }).catch(() => 0n));
const bal = (tok, who) => pub.readContract({ address: tok, abi: ERC, functionName: 'balanceOf', args: [who] });

/* ---- F-08: RPC_URL may be a list, tried in order (dead endpoint first here) ---- */
{ const logs = [], keep = process.env.RPC_URL; process.env.RPC_URL = `http://127.0.0.1:9/secret-key-in-path, ${RPC}`;
  const C = await initChain({ dir: DIR, log: m => logs.push(m) }); process.env.RPC_URL = keep;
  check(!!C && C.mainnet && C.info().caps.onchain === true, 'RPC_URL list: first endpoint dead, chain.mjs boots through the second one');
  check(logs.length > 0 && !logs.join('\n').includes('secret-key-in-path') && /rpc 127\.0\.0\.1:9 > 127\.0\.0\.1:\d+/.test(logs.join('\n')), 'boot log names rpc hosts only, never the url path (a key may be in it)'); }

const secretFile = path.join(TMP, 'proxy.secret'); fs.writeFileSync(secretFile, 'test-proxy-secret-123', { mode: 0o600 });
const srv = spawn(process.execPath, ['server.mjs'], { cwd: DIR, env: { ...process.env, ...ENV, PORT: String(PORT), DATA_DIR: path.join(TMP, 'data'), PROXY_SECRET_FILE: secretFile, HOST_WATCH_MAX: '2', PLAN_PER_IP_10MIN: '9', HOST: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
let slog = ''; srv.stdout.on('data', d => slog += d); srv.stderr.on('data', d => slog += d);
const stop = () => { try { srv.kill('SIGTERM'); } catch {} };
process.on('exit', stop);
try {
  await until(() => /Stockjack on/.test(slog), 30000, 'server boot');
  const BASE = 'http://localhost:' + PORT, WS = BASE.replace(/^http/, 'ws') + '/ws';
  const open = (q, headers) => new Promise((res, rej) => { const ws = new WebSocket(WS + '?' + q, { headers }); const st = { ws, msgs: [], errs: [] }; ws.on('message', d => { const x = JSON.parse(d); st.msgs.push(x); if (x.t === 'state') st.last = x.s; if (x.t === 'hello') st.hello = x; if (x.t === 'error') st.errs.push(x.err); if (x.t === 'fundPlan') st.plan = x; if (x.t === 'cancelTicket') (st.tickets ||= []).push(x); }); ws.on('open', () => res(st)); ws.on('error', rej); });
  const mk = async (name, ip) => { const h = await open('role=phone&create=1&name=' + name, ip ? { 'x-sj-proxy': 'test-proxy-secret-123', 'x-sj-ip': ip } : undefined); await until(() => h.hello && h.last); h.tx = o => h.ws.send(JSON.stringify(o));
    h.tx({ t: 'speed', ms: 300 }); h.tx({ t: 'fillBots', n: 3 }); await until(() => h.last.players.length === 3);
    h.tx({ t: 'host', gifts: 3, mode: 'custom', amounts: [1, 1, 1], stocks: ['AAPL', 'TSLA', 'AMZN'] }); await until(() => h.last.host.total === 3); return h; };
  const fundTo = async h => {
    h.plan = null; h.tx({ t: 'start' }); await until(() => h.last.host.chain?.status === 'awaiting', 30000, 'awaiting');
    h.tx({ t: 'fundEligible', eligible: true }); await until(() => h.plan, 10000, 'fundPlan');
    h.tx({ t: 'fundAddr', address: host.a.address, eligible: true }); await until(() => h.last.host.chain?.status === 'ready', 20000, 'ready');
    return h.plan;
  };
  const lastErr = async (h, f, what) => { const n = h.errs.length; f(); await until(() => h.errs.length > n, 15000, what); return h.errs.at(-1); };

  /* ---- F-07: loopback only, forwarded IPs need the proxy secret ---- */
  const ext = Object.values(os.networkInterfaces()).flat().find(i => i && i.family === 'IPv4' && !i.internal)?.address;
  if (ext) { const r = await fetch(`http://${ext}:${PORT}/api/health`, { signal: AbortSignal.timeout(4000) }).then(x => x.status, e => 'refused'); check(r === 'refused', `server is not reachable on the public interface ${ext}:${PORT} (listens on 127.0.0.1 only)`); }
  else check(true, 'no external interface on this box, skipped the listen check');
  check((await fetch(BASE + '/api/health').then(r => r.json())).ok === true, 'reachable on localhost (what cloudflared and the health check use)');
  { const pg = await fetch(BASE + '/phone'), js = await fetch(BASE + '/fund.js'), api = await fetch(BASE + '/api/health');
    check(pg.headers.get('x-frame-options') === 'SAMEORIGIN' && /frame-ancestors 'self'/.test(pg.headers.get('content-security-policy') || '') && pg.headers.get('x-content-type-options') === 'nosniff' && js.headers.get('x-content-type-options') === 'nosniff' && api.headers.get('cache-control') === 'no-store', 'pages cannot be framed by another site, files are nosniff, API answers are no-store');
    const raw = p => new Promise((res, rej) => { const rq = http_.request({ host: '127.0.0.1', port: PORT, path: p }, r => { r.resume(); res(r.statusCode); }); rq.on('error', rej); rq.end(); });
    check((await raw('//evil.example.com/api/health')) === 404 && (await raw('/\\evil.example.com/api/health')) === 404 && (await raw('/api/health')) === 200, 'a request path like //host/api/health is a path (404), not another host\'s /api/health'); }
  const claimTry = headers => fetch(BASE + '/api/claim', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ code: 'ZZZZ' }) }).then(r => r.status);
  const rnd = () => [1, 2, 3, 4].map(() => 1 + Math.floor(Math.random() * 250)).join('.');
  let st = []; for (let i = 0; i < 14; i++) st.push(await claimTry({ 'x-forwarded-for': rnd(), 'cf-connecting-ip': rnd(), 'x-sj-ip': rnd() }));
  check(st.slice(0, 12).every(x => x === 404) && st[12] === 429 && st[13] === 429, 'a random x-forwarded-for / cf-connecting-ip / x-sj-ip per request no longer dodges the claim limit (13th try: 429)');
  st = []; for (let i = 0; i < 14; i++) st.push(await claimTry({ 'x-sj-proxy': 'wrong-secret-000000000', 'x-sj-ip': rnd() }));
  check(st.every(x => x === 429), 'x-sj-ip with a wrong proxy secret is ignored');
  st = []; for (let i = 0; i < 13; i++) st.push(await claimTry({ 'x-sj-proxy': 'test-proxy-secret-123', 'x-sj-ip': '203.0.113.7' }));
  const other = await claimTry({ 'x-sj-proxy': 'test-proxy-secret-123', 'x-sj-ip': '203.0.113.8' });
  check(st.slice(0, 12).every(x => x === 404) && st[12] === 429 && other === 404, 'with the proxy secret the visitor IP from x-sj-ip is used: per-visitor buckets behind pages.dev still work');
  st = []; for (let i = 0; i < 62; i++) st.push(await fetch(BASE + '/api/room/ZZZ' + 'ABCDEFGH'[i % 8], { headers: { 'x-sj-proxy': 'test-proxy-secret-123', 'x-sj-ip': '203.0.113.9' } }).then(r => r.status));
  check(st.slice(0, 60).every(x => x === 404) && st[60] === 429, 'room code lookups are limited per IP (61st in a minute: 429)');

  /* ---- F-08: watcher cap (HOST_WATCH_MAX=2 here) and per-IP plan limit ---- */
  const a = await mk('Ann', '198.51.100.1'), b = await mk('Bob', '198.51.100.2'), h = await mk('Mom', '198.51.100.3');
  await fundTo(a); await fundTo(b);
  const P = await fundTo(h);
  await until(() => a.last.host.chain?.status === 'awaiting', 10000, 'evicted');
  check(a.last.host.chain.err === 'Connect your wallet again' && b.last.host.chain.status === 'ready' && h.last.host.chain.status === 'ready', 'third room waiting for a pot pushes out the oldest idle watcher (it must reconnect), the newest host is never refused');
  a.tx({ t: 'fundCancel' }); b.tx({ t: 'fundCancel' }); await until(() => typeof b.last.host.chain !== 'object' || !b.last.host.chain.status || b.last.host.chain.status === 'none' || !['ready', 'awaiting'].includes(b.last.host.chain.status), 10000, 'b cancel');
  let planErr = null; for (let i = 0; i < 10 && !planErr; i++) { const n = b.errs.length; b.tx({ t: 'start' }); await until(() => b.errs.length > n || b.last.host.chain?.status === 'awaiting', 30000, 'plan ' + i); if (b.errs.length > n) planErr = [i, b.errs.at(-1)]; else { b.tx({ t: 'fundCancel' }); await until(() => b.last.host.chain?.status !== 'awaiting', 10000, 'cancel ' + i); } }
  check(planErr && planErr[0] === 8 && /Too many pots set up/.test(planErr[1]), `pot plans are limited per IP (PLAN_PER_IP_10MIN=9 here, 1 used before): start #${planErr?.[0] + 2} refused "${planErr?.[1]}"; other IPs are not affected`);
  a.ws.close(); b.ws.close();

  /* ---- F-02: cancel ticket is final ---- */
  await mined(await host.w.sendTransaction({ to: P.calls[0].to, data: P.calls[0].data }));
  const h2 = await host.w.sendTransaction({ to: P.calls[1].to, data: P.calls[1].data, gas: BigInt(P.calls[1].gas) });
  await mined(h2); h.tx({ t: 'fundSent', tx: h2 });
  await until(() => h.last.phase === 'play', 30000, 'play');
  const pot = BigInt(h.last.host.chain.potId);
  const before = await Promise.all(['AAPL', 'TSLA', 'AMZN'].map(t => bal(dep.stocks[t].address, host.a.address)));
  h.tx({ t: 'abort' }); await until(() => h.tickets?.length === 1, 15000, 'cancel ticket');
  const tk = h.tickets[0];
  await until(() => h.last.aborted === true, 5000, 'aborted flag');
  const saved = () => JSON.parse(fs.readFileSync(path.join(TMP, 'data', 'rooms', h.hello.code + '.json'), 'utf8')).room;
  check(h.last.aborted === true && saved().phase === 'aborted', 'the moment a cancel ticket is issued the room is aborted (on disk too): ' + (VER >= 6 ? 'v6 ticket with a deadline' : 'v' + VER + ' ticket, no expiry'));
  if (VER >= 6) { const ts = Number((await pub.getBlock()).timestamp); check(tk.deadline > ts + 500 && tk.deadline <= ts + 601, `v6 ticket deadline = chain time + 10 minutes (${tk.deadline - ts} s left)`); }
  const ev0 = h.last.events.at(-1)?.id, opened0 = h.last.gifts.filter(g => g.open).length;
  await wait(6000); // bots would have moved several times (speed 300 ms)
  check(h.last.phase !== 'end' && h.last.aborted && h.last.events.at(-1)?.id === ev0 && h.last.gifts.filter(g => g.open).length === opened0, 'the game is frozen: no bot or timeout move in 6 s, it never reaches the end');
  check(/host cancelled this game/.test(await lastErr(h, () => h.tx({ t: 'unwrap', gift: h.last.gifts.find(x => !x.open).id }), 'act')), 'player moves refused: ' + h.errs.at(-1));
  const post = body => fetch(BASE + '/api/claim', { method: 'POST', headers: { 'content-type': 'application/json', 'x-sj-proxy': 'test-proxy-secret-123', 'x-sj-ip': '198.51.100.3' }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, ...(await r.json()) }));
  const c0 = await post({ code: h.hello.code, pid: h.hello.pid, key: h.hello.key, address: host.a.address, eligible: true });
  check(c0.status === 409 && /not over/.test(c0.err), 'claims refused on an aborted room: ' + c0.err);
  check(/cancelled/.test(await lastErr(h, () => h.tx({ t: 'again' }), 'again')), 'Play again refused until the refund landed: ' + h.errs.at(-1));
  await wait(3100); h.tx({ t: 'abort' }); await until(() => h.tickets.length === 2, 15000, 'second ticket');
  check(h.last.aborted === true && saved().phase === 'aborted', 'asking again gives a fresh ticket, the room stays aborted');
  check((await pub.readContract({ address: dep.escrow, abi: EGET, functionName: 'getGifts', args: [pot] })).every(g => !g.claimed), 'nothing left the escrow while the ticket was unused');
  await mined(await host.w.sendTransaction({ to: tk.escrow, data: h.tickets[1].data }));
  await until(() => h.last.phase === 'lobby' && !h.last.aborted, 30000, 'lobby after cancel');
  const after = await Promise.all(['AAPL', 'TSLA', 'AMZN'].map(t => bal(dep.stocks[t].address, host.a.address)));
  const gs = await pub.readContract({ address: dep.escrow, abi: EGET, functionName: 'getGifts', args: [pot] });
  check(await pub.readContract({ address: dep.escrow, abi: EGET, functionName: 'cancelled', args: [pot] }) && gs.every(g => g.claimed) && after.every((x, i) => x > before[i]), 'host used the ticket: pot cancelled, every gift back in the host wallet, room back in the lobby without abortSent');
  const n = h.errs.length; h.tx({ t: 'abortSent' }); await wait(500);
  check(h.errs.length === n, 'a late abortSent is harmless');
} catch (e) { check(false, 'E2E: ' + e.message + '\n' + slog.split('\n').slice(-15).join('\n')); }
stop();
console.log(fails ? `\n${fails} FAILED` : '\nALL PASS (cancel ticket final, loopback + proxy IP, watcher cap, rpc list on a local Base fork)');
process.exit(fails ? 1 : 0);
