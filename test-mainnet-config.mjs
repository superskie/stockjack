// Mainnet mode (CHAIN_ID=8453) against a LOCAL anvil fork of Base mainnet. Never talks to a public chain for writes.
//   ~/.foundry/bin/anvil --fork-url https://mainnet.base.org --port 8572 &
//   (cd contracts && forge build)            # needs contracts/out (AeroStockRouter, StockjackEscrow v4)
//   node test-mainnet-config.mjs             # FORK_RPC=http://127.0.0.1:8572 PORT=8898
// Deployment: contracts/fork-8453.json if it matches this fork (code at the escrow), else the test deploys
// AeroStockRouter + StockjackEscrow v4 on the fork itself with a throwaway key (anvil_setBalance) and writes
// a deployment file to the temp dir. The relayer/oracle key is a throwaway too (never ~/.stockjack).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createPublicClient, createWalletClient, http, parseAbi, keccak256, encodeAbiParameters, toHex, getAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { initChain, marketOpen, slippageBps, fmtShares, PLAN_TTL_MS, MAINNET_FOOTER } from './server/chain.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const RPC = process.env.FORK_RPC || 'http://127.0.0.1:8572', PORT = +(process.env.PORT || 8898);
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
  await mined(await ow.writeContract({ address: dep.escrow, abi: ESC, functionName: 'setAllowlistOn', args: [false] })); // the invite list is switched on further down
}
const depFile = path.join(TMP, 'fork-8453.json'); fs.writeFileSync(depFile, JSON.stringify(dep, null, 2));
console.log(`deployment (${depSrc}): escrow ${dep.escrow} router ${dep.router}`);
const ENV = { CHAIN_ID: '8453', RPC_URL: RPC, CHAIN_FILE: depFile, STOCKJACK_KEY_FILE: keyFile, FUND_POLL_MS: '400' };
Object.assign(process.env, ENV); delete process.env.CHAIN;

/* ---------------- pure helpers ---------------- */
check(marketOpen(new Date('2026-12-10T15:50:00Z')) === true, 'market open Thu 10:50 New York');
check(marketOpen(new Date('2026-12-10T14:29:00Z')) === false && marketOpen(new Date('2026-12-10T14:30:00Z')) === true, 'market opens at 9:30 New York');
check(marketOpen(new Date('2026-12-10T20:59:00Z')) === true && marketOpen(new Date('2026-12-10T21:00:00Z')) === false, 'market closes at 16:00 New York');
check(marketOpen(new Date('2026-12-12T16:00:00Z')) === false && marketOpen(new Date('2026-07-06T13:45:00Z')) === true, 'closed on Saturday, summer time handled (Mon Jul 6 9:45 EDT open)');
check(slippageBps(true) === 100n && slippageBps(false) === 200n, 'minOut slippage 1% open, 2% closed');
check(fmtShares(28169014n, 8) === '0.28169014' && fmtShares(12500000n, 8, 8n * 10n ** 18n) === '1' && fmtShares(10n ** 18n, 18) === '1', 'shares = raw * uiMultiplier / 1e18 in token decimals (8 on mainnet)');

/* ---------------- chain.mjs in mainnet mode ---------------- */
const logs = [];
const C = await initChain({ dir: DIR, log: m => logs.push(m) });
check(!!C && C.mainnet === true && C.chainId === 8453, 'chain.mjs boots in mainnet mode on the fork' + (C ? '' : ' :: ' + logs.join(' | ')));
if (!C) process.exit(1);
const info = C.info();
const want = ['NVDA', 'AAPL', 'TSLA', 'GOOGL', 'MSFT', 'AMZN', 'META'];
check(info.mainnet === true && typeof info.marketOpen === 'boolean' && info.caps.maxPot === 25 && info.caps.maxGift === 10 && info.caps.onchain === true, 'info(): mainnet, marketOpen, caps read on chain ' + JSON.stringify(info.caps));
check(C.tickers.length === 7 && want.every(t => C.tickers.includes(t)) && !['COIN', 'NFLX', 'AMD', 'DIS', 'NKE'].some(t => C.tickers.includes(t)), 'stock list is exactly the 7 mainnet tickers: ' + C.tickers.join(' '));
for (const t of want) { const d = await pub.readContract({ address: dep.stocks[t].address, abi: ERC, functionName: 'decimals' }); if (d !== 8) check(false, t + ' decimals ' + d); }
check(true, 'all 7 tokens report 8 decimals on chain');
check(C.fmtStock(dep.stocks.TSLA.address, 281690n) === '0.0028169', 'fmtStock uses 8 decimals: 281690 raw TSLAc = ' + C.fmtStock(dep.stocks.TSLA.address, 281690n) + ' shares');
const gl = C.fmtStock(dep.stocks.GOOGL.address, 100000000n);
check(+gl >= 1 && +gl < 1.01, 'uiMultiplier applied (1 raw GOOGLc token = ' + gl + ' shares)');

// quotes and minOut for $1 / $5 / $10 per ticker
const mkRoom = () => ({ code: 'TEST', seed: 1, host: { chain: {} }, gifts: [] });
const bps = slippageBps(marketOpen());
for (const usd of [1, 5, 10]) {
  const out = [];
  for (const pair of [want.slice(0, 2), want.slice(2, 4), want.slice(4, 6), want.slice(6)]) { // pots stay under the $25 cap
    const room = mkRoom(), p = await C.plan(room, pair.map(t => ({ ticker: t, value: usd })));
    p.stocks.forEach((s, i) => {
      const t = Object.keys(dep.stocks).find(k => dep.stocks[k].address.toLowerCase() === s.toLowerCase());
      const q = BigInt(p.quotes[i]), mo = BigInt(p.minOut[i]), px = usd / (Number(q) / 1e8);
      const sim = BigInt(p.sim[i]); // audit F-04: minOut hangs off the simulated swap, not the spot quote
      const ok = q > 0n && sim > 0n && sim <= q && sim * 100n >= q * 97n && mo === sim * (10_000n - bps) / 10_000n && mo < q && px > 20 && px < 3000 && p.expiresAt - p.at === PLAN_TTL_MS;
      if (!ok) check(false, `quote ${t} $${usd}: q ${q} minOut ${mo} px ${px}`);
      out.push(`${t} ${C.fmtStock(s, q)} sh @$${px.toFixed(2)}`);
    });
  }
  check(out.length === 7, `$${usd} quotes sane, minOut = simulated swap - ${Number(bps) / 100}%: ` + out.join(', '));
}
// caps
const refuses = async (f, re) => { try { await f(); return false; } catch (e) { return re.test(e.message) ? e.message : false; } };
let m;
check(m = await refuses(() => C.plan(mkRoom(), [{ ticker: 'NVDA', value: 11 }, { ticker: 'AAPL', value: 1 }]), /Each gift can be \$10 max/), 'gift over $10 refused: ' + m);
check(m = await refuses(() => C.plan(mkRoom(), [{ ticker: 'NVDA', value: 10 }, { ticker: 'AAPL', value: 10 }, { ticker: 'TSLA', value: 6 }]), /capped at \$25/), 'pot over $25 refused: ' + m);
check(!!(await C.plan(mkRoom(), [{ ticker: 'NVDA', value: 10 }, { ticker: 'AAPL', value: 10 }, { ticker: 'TSLA', value: 5 }])), 'pot of exactly $25 accepted');
check(m = await refuses(() => C.plan(mkRoom(), [{ ticker: 'COIN', value: 1 }, { ticker: 'AAPL', value: 1 }]), /COIN is not in this beta/), 'ticker outside chain json refused: ' + m);
check(C.capErr([{ ticker: 'NKE', value: 1 }]) && C.capErr([{ ticker: 'META', value: 10 }]) === null, 'capErr (sync, used at start) agrees');
// stale plan
{ const room = mkRoom(); const p = await C.plan(room, [{ ticker: 'NVDA', value: 1 }, { ticker: 'MSFT', value: 1 }]); const id = p.roomId; p.expiresAt = Date.now() - 1; p.at -= PLAN_TTL_MS + 1;
  const stale = !C.planFresh(room); await C.replan(room);
  check(stale && C.planFresh(room) && room._plan.roomId === id && room._plan.expiresAt > Date.now() + PLAN_TTL_MS - 5000, 'plan older than 5 minutes is stale and gets re-quoted (same room id)'); }
// no mint / drip / sponsor
{ const room = mkRoom(), up = () => {}; await C.plan(room, [{ ticker: 'NVDA', value: 1 }, { ticker: 'AAPL', value: 1 }, { ticker: 'TSLA', value: 1 }]);
  const poor = privateKeyToAccount(generatePrivateKey()).address, n0 = await pub.getTransactionCount({ address: relayer.a.address });
  check(C.fundRoom(room, up) === false, 'sponsored demo pot refused (fundRoom false)');
  check(C.recoverFunding({ ...room, host: { chain: { status: 'funding' } }, _fund: { roomId: room._plan.roomId } }, up) === false, 'recoverFunding never reopens a pot on mainnet');
  check(m = await refuses(() => C.cancelSponsored(room), /no sponsored pots/), 'cancelSponsored refused: ' + m);
  check(m = await refuses(() => C.prepareHost(room, poor, up), /has \$0 USDC on Base\. The pot needs \$3/), 'empty wallet gets no test USDC: ' + m);
  const [u, e, n1] = await Promise.all([pub.readContract({ address: dep.usdc, abi: ERC, functionName: 'balanceOf', args: [poor] }), pub.getBalance({ address: poor }), pub.getTransactionCount({ address: relayer.a.address })]);
  check(u === 0n && e === 0n && n1 === n0, 'no mint, no gas drip: wallet still empty and the relayer sent 0 transactions'); }

/* ---------------- server E2E on the fork: eligibility, invite list, host funds, claim in shares ---------------- */
const host = await newAcct();
const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [host.a.address, 9n])); // USDC balances mapping (FiatToken slot 9)
await rpc('anvil_setStorageAt', [dep.usdc, slot, toHex(40_000_000n, { size: 32 })]);
check((await pub.readContract({ address: dep.usdc, abi: ERC, functionName: 'balanceOf', args: [host.a.address] })) === 40_000_000n, 'fork host wallet holds 40 real-USDC (storage write on the fork)');
const srv = spawn(process.execPath, ['server.mjs'], { cwd: DIR, env: { ...process.env, ...ENV, PORT: String(PORT), DATA_DIR: path.join(TMP, 'data') }, stdio: ['ignore', 'pipe', 'pipe'] });
let slog = ''; srv.stdout.on('data', d => slog += d); srv.stderr.on('data', d => slog += d);
const stop = () => { try { srv.kill('SIGTERM'); } catch {} };
process.on('exit', stop);
try {
  await until(() => /Stockjack on/.test(slog), 30000, 'server boot');
  const BASE = 'http://localhost:' + PORT, WS = BASE.replace(/^http/, 'ws') + '/ws';
  const api = await (await fetch(BASE + '/api/chain')).json();
  check(api.mainnet === true && api.footer === MAINNET_FOOTER && api.caps.maxPot === 25, '/api/chain says mainnet with the footer line');
  const open = q => new Promise((res, rej) => { const ws = new WebSocket(WS + '?' + q); const st = { ws, msgs: [], errs: [] }; ws.on('message', d => { const x = JSON.parse(d); st.msgs.push(x); if (x.t === 'state') st.last = x.s; if (x.t === 'hello') st.hello = x; if (x.t === 'error') st.errs.push(x.err); if (x.t === 'fundPlan') st.plan = x; }); ws.on('open', () => res(st)); ws.on('error', rej); });
  const h = await open('role=phone&create=1&name=Mom'); await until(() => h.hello && h.last);
  const tx = o => h.ws.send(JSON.stringify(o));
  const lastErr = async (f, what) => { const n = h.errs.length; f(); await until(() => h.errs.length > n, 15000, what); return h.errs.at(-1); };
  check(h.last.net?.mainnet === true && Array.isArray(h.last.host.stocks) && h.last.host.stocks.length === 7, 'state carries net.mainnet, new rooms draw only from the 7 stocks');
  check(/not in this beta/.test(await lastErr(() => tx({ t: 'host', stocks: ['COIN', 'NVDA'] }), 'bad stock')), 'host cannot pick COIN on mainnet');
  tx({ t: 'speed', ms: 300 }); tx({ t: 'fillBots', n: 3 }); await until(() => h.last.players.length === 3);
  tx({ t: 'host', gifts: 4, mode: 'custom', amounts: [10, 10, 10, 10] }); await until(() => h.last.host.total === 40);
  check(/capped at \$25/.test(await lastErr(() => tx({ t: 'start' }), 'cap')) && h.last.phase === 'lobby' && typeof h.last.host.chain !== 'object', 'start with a $40 pot refused at once: ' + h.errs.at(-1));
  tx({ t: 'host', gifts: 4, mode: 'custom', amounts: [1, 5, 10, 5] }); await until(() => h.last.host.total === 21);
  tx({ t: 'start' }); await until(() => h.last.host.chain?.status === 'awaiting', 30000, 'awaiting');
  await wait(600);
  check(!h.plan, 'no pot plan (wallet calls) released before the eligibility tick');
  check(/18\+/.test(await lastErr(() => tx({ t: 'fundAddr', address: host.a.address }), 'elig1')), 'fundAddr without eligible:true refused: ' + h.errs.at(-1));
  check(/18\+/.test(await lastErr(() => tx({ t: 'fundAddr', address: host.a.address, eligible: true }), 'elig2')), 'fundAddr before the tick refused even with the flag');
  check(/Demo pots are off on mainnet/.test(await lastErr(() => tx({ t: 'fundSponsor' }), 'sponsor')), 'demo pot refused: ' + h.errs.at(-1));
  tx({ t: 'fundEligible', eligible: true }); await until(() => h.plan, 10000, 'fundPlan');
  const P = h.plan, gasOpen = parseInt(P.calls[1].gas, 16);
  check(P.mainnet && P.chainId === 8453 && P.gifts === 4 && P.totalUsd === 21 && gasOpen === 400_000 + 450_000 * 4 && P.ttlMs > 200000 && P.ttlMs <= PLAN_TTL_MS, `fundPlan after the tick: $${P.totalUsd}, openPot gas limit ${gasOpen}, ttl ${Math.round(P.ttlMs / 1000)} s`);
  check(P.calls[0].data.endsWith((21_000_000).toString(16).padStart(64, '0')), 'approve is for exactly the pot total (21 USDC), not unlimited');
  // invite list
  const ownerAddr = await pub.readContract({ address: dep.escrow, abi: ESC, functionName: 'owner' });
  await rpc('anvil_setBalance', [ownerAddr, '0x56BC75E2D63100000']); await rpc('anvil_impersonateAccount', [ownerAddr]);
  const asOwner = async (fn, args) => mined(await createWalletClient({ account: ownerAddr, chain, transport: http(RPC) }).writeContract({ address: dep.escrow, abi: ESC, functionName: fn, args }));
  await asOwner('setAllowlistOn', [true]); await asOwner('setHostAllowed', [host.a.address, false]);
  tx({ t: 'fundAddr', address: host.a.address, eligible: true });
  await until(() => h.last.host.chain?.err, 20000, 'invite err');
  check(h.last.host.chain.err === 'This beta is invite only' && h.last.host.chain.status === 'awaiting', 'host not on the allowlist: "' + h.last.host.chain.err + '"');
  await asOwner('setHostAllowed', [host.a.address, true]);
  tx({ t: 'fundAddr', address: host.a.address, eligible: true });
  await until(() => h.last.host.chain?.status === 'ready', 20000, 'ready');
  check(h.last.host.chain.hostUsdc === '40' && (await pub.readContract({ address: dep.usdc, abi: ERC, functionName: 'balanceOf', args: [host.a.address] })) === 40_000_000n, 'allowed host is ready, real USDC balance shown (40), nothing minted');
  // the host wallet sends approve + openPot
  await mined(await host.w.sendTransaction({ to: P.calls[0].to, data: P.calls[0].data }));
  const h2 = await host.w.sendTransaction({ to: h.plan.calls[1].to, data: h.plan.calls[1].data, gas: BigInt(h.plan.calls[1].gas) });
  const rc = await mined(h2);
  tx({ t: 'fundSent', tx: h2 });
  await until(() => h.last.phase === 'play', 30000, 'play');
  check(h.last.host.chain.status === 'funded' && h.last.host.chain.fundedBy === 'host', `pot ${h.last.host.chain.potId} funded by the host on the fork, openPot(4) used ${rc.gasUsed} gas (limit ${gasOpen})`);
  check((await pub.readContract({ address: dep.usdc, abi: ERC, functionName: 'allowance', args: [host.a.address, dep.escrow] })) === 0n && (await pub.readContract({ address: dep.usdc, abi: ERC, functionName: 'balanceOf', args: [host.a.address] })) === 19_000_000n, 'host paid exactly $21, no allowance left');
  const f = () => { const s = h.last; if (s?.phase === 'play' && s.chooser === h.hello.pid && h.b !== s.events.at(-1)?.id) { h.b = s.events.at(-1)?.id; if (s.finalSwap) tx({ t: 'keep' }); else tx({ t: 'unwrap', gift: s.gifts.find(x => !x.open).id }); } };
  h.ws.on('message', f); f();
  await until(() => h.last.phase === 'end', 90000, 'end');
  const mine = h.last.gifts.find(g => g.owner === h.hello.pid), tok = dep.stocks[mine.ticker].address, dest = privateKeyToAccount(generatePrivateKey()).address;
  const post = body => fetch(BASE + '/api/claim', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, ...(await r.json()) }));
  const c0 = await post({ code: h.hello.code, pid: h.hello.pid, key: h.hello.key, address: dest });
  check(c0.status === 403 && c0.needEligible === true && (await pub.readContract({ address: tok, abi: ERC, functionName: 'balanceOf', args: [dest] })) === 0n, 'claim without eligible:true refused, no ticket signed: ' + c0.err);
  const c1 = await post({ code: h.hello.code, pid: h.hello.pid, key: h.hello.key, address: dest, eligible: true });
  const raw = await pub.readContract({ address: tok, abi: ERC, functionName: 'balanceOf', args: [dest] });
  check(c1.ok && raw > 0n && c1.amount === C.fmtStock(tok, raw) && +c1.amount < 1 && +c1.amount > 0.0001 && /c$/.test(c1.symbol), `claim with the tick: ${c1.amount} shares of ${c1.symbol} ($${mine.value}) landed, raw ${raw} (8 decimals)` + (c1.ok ? '' : ' :: ' + c1.err));
  const px = mine.value / (Number(raw) / 1e8); check(px > 20 && px < 3000, `implied price $${px.toFixed(2)} per ${mine.ticker} share is plausible`);
  const saved = JSON.parse(fs.readFileSync(path.join(TMP, 'data', 'rooms', h.hello.code + '.json'), 'utf8')).room;
  check(saved._attest?.host?.at > 0 && saved._attest.host.address === host.a.address && saved._attest.players?.[h.hello.pid]?.address === dest, 'attestations stored with the room: host ' + JSON.stringify(saved._attest?.host).slice(0, 90) + ' player at ' + saved._attest?.players?.[h.hello.pid]?.at);
  await until(() => h.last.host.returned?.status === 'done' || h.last.host.returned?.status === 'error', 60000, 'leftovers');
  const rt = h.last.host.returned;
  const nBack = h.last.gifts.filter(g => !g.open || h.last.players.find(p => p.id === g.owner)?.bot).length;
  check(rt.status === 'done' && rt.count === nBack && nBack >= 1 && rt.to === host.a.address && rt.gifts.every(x => +x.amount > 0 && +x.amount < 1), `unopened + bot-held gifts (${rt.count}) went back to the host wallet: ${rt.gifts.map(x => x.amount + ' ' + x.symbol).join(', ')}`);
} catch (e) { check(false, 'server E2E: ' + e.message + '\n' + slog.split('\n').slice(-12).join('\n')); }
stop();
console.log(fails ? `\n${fails} FAILED` : '\nALL PASS (mainnet mode on a local Base fork)');
process.exit(fails ? 1 : 0);
