// Audit F-04 (proper fix): minOut of a USDC pot comes from a simulation of the pot's real swaps, not from spot.
// LOCAL anvil fork of Base mainnet only (real Aerodrome pools, real B20 stock tokens). Never writes to a public chain.
//   ~/.foundry/bin/anvil --fork-url https://mainnet.base.org --port 8572 &
//   (cd contracts && forge build) && node test-mainnet-sim.mjs        # FORK_RPC=http://127.0.0.1:8572 PORT=8893
// Deploys AeroStockRouter + StockjackEscrow v6 on the fork with throwaway keys (caps $50 / $20, like mainnet).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createPublicClient, createWalletClient, http, parseAbi, keccak256, encodeAbiParameters, encodeFunctionData, toHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { initChain, marketOpen, slippageBps, SIM_ADDR } from './server/chain.mjs';
import { SWAPSIM_CODE } from './server/swapsim.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const RPC = process.env.FORK_RPC || 'http://127.0.0.1:8572', PORT = +(process.env.PORT || 8893);
if (!/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(RPC)) { console.log('FORK_RPC must be a local anvil fork'); process.exit(2); }
let fails = 0, passes = 0; const check = (ok, msg) => { console.log((ok ? 'PASS ' : 'FAIL ') + msg); ok ? passes++ : fails++; };
const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (f, ms = 30000, what = '') => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return; await wait(100); } throw new Error('timeout ' + what); };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sjsim-'));
const chain = { id: 8453, name: 'Base fork', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC) });
const rpc = (method, params) => pub.request({ method, params });
const ERC = parseAbi(['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)']);
const ESC = parseAbi(['function setMaxPot(uint256)', 'function setMaxGift(uint256)', 'function setAllowlistOn(bool)', 'function setHostAllowed(address,bool)',
  'function openPot(bytes32 room, address[] stocks, uint256[] amounts, uint256[] minOut) returns (uint256)',
  'function getGifts(uint256 potId) view returns ((address token, uint256 amount, bool claimed)[])', 'function potCount() view returns (uint256)',
  'error Slippage(uint256 giftIdx, uint256 out, uint256 minOut)']);
const RTR = parseAbi(['function setStock(address stock, address pool, int24 tickSpacing)', 'function quote(address stock, uint256 usdcIn) view returns (uint256)', 'function swap(address stock, uint256 usdcIn, address to) returns (uint256)']);
const newAcct = async () => { const k = generatePrivateKey(), a = privateKeyToAccount(k); await rpc('anvil_setBalance', [a.address, '0x56BC75E2D63100000']); return { k, a, w: createWalletClient({ account: a, chain, transport: http(RPC) }) }; };
const mined = async h => { const r = await pub.waitForTransactionReceipt({ hash: h }); if (r.status !== 'success') throw new Error('reverted ' + h); return r; };
const giveUsdc = (addr, usd) => rpc('anvil_setStorageAt', [MS.usdc, keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [addr, 9n])), toHex(BigInt(usd) * 1_000_000n, { size: 32 })]);

check((await pub.getChainId()) === 8453, 'anvil fork reports chain id 8453');
const MS = JSON.parse(fs.readFileSync(path.join(DIR, 'contracts/mainnet-stocks.json'), 'utf8'));
const art = n => { const j = JSON.parse(fs.readFileSync(path.join(DIR, `contracts/out/${n}.sol/${n}.json`), 'utf8')); return { abi: j.abi, bytecode: j.bytecode.object, runtime: j.deployedBytecode.object }; };
check(art('SwapSim').runtime === SWAPSIM_CODE, 'server/swapsim.mjs holds exactly the forge build of contracts/src/SwapSim.sol');
check(((await pub.getCode({ address: SIM_ADDR })) || '0x') === '0x' && (await pub.getTransactionCount({ address: SIM_ADDR })) === 0, 'the simulator address has no code and no history on chain');

const owner = await newAcct(), relayer = await newAcct(), host = await newAcct(), whale = await newAcct();
const keyFile = path.join(TMP, 'relayer.key'); fs.writeFileSync(keyFile, relayer.k, { mode: 0o600 });
const deploy = async (n, args) => (await mined(await owner.w.deployContract({ abi: art(n).abi, bytecode: art(n).bytecode, args }))).contractAddress;
const router = await deploy('AeroStockRouter', [owner.a.address, MS.usdc, MS.aeroRouter]);
for (const s of MS.stocks) await mined(await owner.w.writeContract({ address: router, abi: RTR, functionName: 'setStock', args: [s.address, s.pool, s.tickSpacing] }));
const escrow = await deploy('StockjackEscrow', [owner.a.address, MS.usdc, router, relayer.a.address]);
const asOwner = async (fn, args) => mined(await owner.w.writeContract({ address: escrow, abi: ESC, functionName: fn, args }));
await asOwner('setMaxPot', [50_000_000n]); await asOwner('setMaxGift', [20_000_000n]); await asOwner('setAllowlistOn', [true]); await asOwner('setHostAllowed', [host.a.address, true]);
const dep = { chainId: 8453, name: 'Base', explorer: 'https://basescan.org', usdc: MS.usdc, router, escrow, escrowVersion: 6, oracle: relayer.a.address, relayer: relayer.a.address, deployBlock: Number(await pub.getBlockNumber()),
  stocks: Object.fromEntries(MS.stocks.map(s => [s.ticker, { address: s.address, symbol: s.symbol, name: s.name, decimals: s.decimals, pool: s.pool, tickSpacing: s.tickSpacing }])) };
const depFile = path.join(TMP, 'fork-8453.json'); fs.writeFileSync(depFile, JSON.stringify(dep, null, 2));
const ENV = { CHAIN_ID: '8453', RPC_URL: RPC, CHAIN_FILE: depFile, STOCKJACK_KEY_FILE: keyFile, FUND_POLL_MS: '400' };
Object.assign(process.env, ENV); delete process.env.CHAIN;
const logs = [];
const C = await initChain({ dir: DIR, log: m => logs.push(m) });
if (!C) { check(false, 'chain.mjs boots: ' + logs.join(' | ')); process.exit(1); }
const T = t => dep.stocks[t].address, mkRoom = () => ({ code: 'TEST', seed: 1, host: { chain: {} }, gifts: [] });
const snap = () => rpc('evm_snapshot', []), revert = id => rpc('evm_revert', [id]);
await giveUsdc(host.a.address, 500); await giveUsdc(whale.a.address, 5000);
await mined(await host.w.writeContract({ address: MS.usdc, abi: ERC, functionName: 'approve', args: [escrow, 10n ** 12n] }));
await mined(await whale.w.writeContract({ address: MS.usdc, abi: ERC, functionName: 'approve', args: [router, 10n ** 12n] }));
const openArgs = (p, minOut = p.minOut) => [p.roomId, p.stocks, p.amounts.map(BigInt), minOut.map(BigInt)];
/** eth_call of the host's openPot: null when it would succeed, else the revert name. */
const wouldRevert = async (p, minOut) => { try { await pub.simulateContract({ address: escrow, abi: ESC, functionName: 'openPot', args: openArgs(p, minOut), account: host.a.address }); return null; } catch (e) { return e.walk?.(x => x?.data?.errorName)?.data?.errorName || e.shortMessage || 'revert'; } };
const sendOpen = async p => { const rc = await mined(await host.w.writeContract({ address: escrow, abi: ESC, functionName: 'openPot', args: openArgs(p), gas: 3_000_000n })); const id = await pub.readContract({ address: escrow, abi: ESC, functionName: 'potCount' }); return { rc, gifts: await pub.readContract({ address: escrow, abi: ESC, functionName: 'getGifts', args: [id] }) }; };
const short = (a, b) => (Number(BigInt(b) - BigInt(a)) * 100 / Number(b)).toFixed(2) + '%';
const names = p => p.stocks.map((s, i) => Object.keys(dep.stocks).find(k => T(k).toLowerCase() === s.toLowerCase()) + ' $' + Number(p.amounts[i]) / 1e6);
const spotMin = (p, bps) => p.quotes.map(q => String(BigInt(q) * (10_000n - bps) / 10_000n)); // how minOut was built before the fix

/* ---- 1. one $20 NVDA gift (the default golden gift of a $50 pot) ---- */
{ const id = await snap();
  const p = await C.plan(mkRoom(), [{ ticker: 'NVDA', value: 20 }, { ticker: 'AAPL', value: 20 }, { ticker: 'MSFT', value: 10 }]);
  const i = p.stocks.findIndex(s => s.toLowerCase() === T('NVDA').toLowerCase());
  check(p.sim.length === 3 && p.sim.every((x, k) => BigInt(x) > 0n && BigInt(x) <= BigInt(p.quotes[k])), `plan carries the simulated outputs: ${names(p).map((n, k) => n + ' ' + short(p.sim[k], p.quotes[k]) + ' under spot').join(', ')}`);
  const bps = slippageBps(marketOpen());
  check(p.minOut.every((m, k) => BigInt(m) === BigInt(p.sim[k]) * (10_000n - bps) / 10_000n), `minOut = simulated output - ${Number(bps) / 100}% (market ${marketOpen() ? 'open' : 'closed'} now), no per-ticker extra`);
  // control: before the fix minOut was spot - 1% - 1% NVDA extra (market open). It reverts exactly when the real swap is over 2% short
  // (2.06% on a fresh fork of Base; earlier tests on the same anvil move this pool, so the expectation follows the measurement).
  const old = await wouldRevert(p, spotMin(p, 200n)), over = bpsMax => p.sim.some((x, k) => BigInt(x) < BigInt(p.quotes[k]) * (10_000n - bpsMax) / 10_000n);
  check((old === 'Slippage') === over(200n), `control, old minOut (spot - 2%, market open) for a $20 NVDA gift that is ${short(p.sim[i], p.quotes[i])} short: ${old || 'opens'}`);
  check((await wouldRevert(p, p.sim.map(x => String(BigInt(x) * 9900n / 10_000n)))) === null && (await wouldRevert(p, p.sim.map(x => String(BigInt(x) * 9800n / 10_000n)))) === null, 'new minOut passes the host\'s openPot at 1% (market open) and at 2% (market closed)');
  check((await wouldRevert(p, p.sim)) === null && (await wouldRevert(p, p.sim.map((x, k) => k === i ? String(BigInt(x) + 1n) : x))) === 'Slippage', 'the simulation is exact: minOut = simulated output passes, one unit more reverts');
  const { rc, gifts } = await sendOpen(p);
  check(gifts.every((g, k) => g.amount === BigInt(p.sim[k]) && g.token.toLowerCase() === p.stocks[k].toLowerCase()), `real openPot on the fork booked exactly the simulated amounts (${gifts.map(g => g.amount).join(', ')}), gas ${rc.gasUsed}`);
  await revert(id); }

/* ---- 2. the same thin stock twice in one pot ---- */
{ const id = await snap();
  const p = await C.plan(mkRoom(), [{ ticker: 'NVDA', value: 20 }, { ticker: 'NVDA', value: 20 }, { ticker: 'MSFT', value: 10 }]);
  const nv = p.stocks.map((s, k) => s.toLowerCase() === T('NVDA').toLowerCase() ? k : -1).filter(k => k >= 0);
  check(nv.length === 2 && BigInt(p.sim[nv[1]]) < BigInt(p.sim[nv[0]]), `2 x NVDA $20: the second swap is priced after the first (${short(p.sim[nv[0]], p.quotes[nv[0]])} then ${short(p.sim[nv[1]], p.quotes[nv[1]])} under spot)`);
  const old = await wouldRevert(p, spotMin(p, 300n)), over = p.sim.some((x, k) => BigInt(x) < BigInt(p.quotes[k]) * 9700n / 10_000n); // before the fix, market closed: spot - 2% - 1% NVDA extra
  check((old === 'Slippage') === over, `control, old minOut (spot - 3%, market closed) for 2 x NVDA (second one ${short(p.sim[nv[1]], p.quotes[nv[1]])} short): ${old || 'opens'}`);
  check((await wouldRevert(p)) === null, 'new minOut: the host\'s openPot simulation passes');
  const { gifts } = await sendOpen(p);
  check(gifts.every((g, k) => g.amount === BigInt(p.sim[k])), '2 x NVDA $20 + MSFT $10 opened for real, every gift exactly as simulated');
  await revert(id); }
{ const id = await snap();
  const p = await C.plan(mkRoom(), [{ ticker: 'NVDA', value: 10 }, { ticker: 'NVDA', value: 10 }, { ticker: 'MSFT', value: 10 }, { ticker: 'MSFT', value: 10 }, { ticker: 'AAPL', value: 10 }]);
  const { gifts } = await sendOpen(p);
  check(gifts.every((g, k) => g.amount === BigInt(p.sim[k])), '2 x NVDA $10 + 2 x MSFT $10 + AAPL $10 (repeats of two stocks) opened, every gift exactly as simulated');
  await revert(id); }

/* ---- 3. the tolerance is still price-move protection; a re-plan re-simulates ---- */
{ const id = await snap();
  const room = mkRoom(), p = await C.plan(room, [{ ticker: 'NVDA', value: 20 }, { ticker: 'AAPL', value: 5 }]);
  const before = [...p.minOut];
  let spent = 0, rv = null; // somebody buys NVDA after the plan, $60 at a time, until the price is past the tolerance
  while (spent < 3000 && rv !== 'Slippage') { await mined(await whale.w.writeContract({ address: router, abi: RTR, functionName: 'swap', args: [T('NVDA'), 60_000_000n, whale.a.address], gas: 2_000_000n })); spent += 60; rv = await wouldRevert(p); }
  check(rv === 'Slippage', `price moved over the tolerance after the plan (a stranger bought $${spent} of NVDA): openPot reverts with Slippage (the host is protected)`);
  await C.replan(room);
  const i = p.stocks.findIndex(s => s.toLowerCase() === T('NVDA').toLowerCase());
  check(BigInt(room._plan.minOut[i]) < BigInt(before[i]) && room._plan.roomId === p.roomId && (await wouldRevert(room._plan)) === null, 'replan re-simulates at the new price (same room id) and the pot opens again');
  const { gifts } = await sendOpen(room._plan);
  check(gifts.every((g, k) => g.amount === BigInt(room._plan.sim[k])), 'opened after the re-plan, exactly as simulated');
  await revert(id); }

/* ---- 4. a pool pushed far off price is refused instead of silently eaten ---- */
{ const id = await snap();
  process.env.MAX_IMPACT_BPS = '20'; // a second chain instance with a 0.2% limit, so the check does not depend on today's pool depth
  const C2 = await initChain({ dir: DIR, log: () => {} }); delete process.env.MAX_IMPACT_BPS;
  let m = null; try { await C2.plan(mkRoom(), [{ ticker: 'NVDA', value: 20 }, { ticker: 'NVDA', value: 20 }, { ticker: 'AAPL', value: 10 }]); } catch (e) { m = e.user && e.message; }
  check(/NVDA is too thinly traded/.test(m || ''), 'a gift further under spot than MAX_IMPACT_BPS (default 5%, 0.2% here) is refused with a clear message: ' + m);
  let ok = null; try { ok = await C.plan(mkRoom(), [{ ticker: 'AAPL', value: 20 }, { ticker: 'TSLA', value: 20 }, { ticker: 'META', value: 10 }]); } catch {}
  check(!!ok, 'deep pools pass the default 5% limit');
  const sims = await C.simSwaps([T('AAPL')], [1_000_000n]);
  check(sims.length === 1 && sims[0] > 0n && (await pub.readContract({ address: MS.usdc, abi: ERC, functionName: 'balanceOf', args: [SIM_ADDR] })) === 0n && (await pub.readContract({ address: T('AAPL'), abi: ERC, functionName: 'balanceOf', args: [escrow] })) === 0n, 'simulating changes nothing on chain (simulator holds 0 USDC, escrow got no stock)');
  await revert(id); }

/* ---- 5. server E2E at the real caps: $50 golden-style pot, NVDA + AAPL only ---- */
const srv = spawn(process.execPath, ['server.mjs'], { cwd: DIR, env: { ...process.env, ...ENV, PORT: String(PORT), DATA_DIR: path.join(TMP, 'data') }, stdio: ['ignore', 'pipe', 'pipe'] });
let slog = ''; srv.stdout.on('data', d => slog += d); srv.stderr.on('data', d => slog += d);
const stop = () => { try { srv.kill('SIGTERM'); } catch {} };
process.on('exit', stop);
try {
  await until(() => /Stockjack on/.test(slog), 30000, 'server boot');
  const WS = 'ws://localhost:' + PORT + '/ws';
  const open = q => new Promise((res, rej) => { const ws = new WebSocket(WS + '?' + q); const st = { ws, errs: [] }; ws.on('message', d => { const x = JSON.parse(d); if (x.t === 'state') st.last = x.s; if (x.t === 'hello') st.hello = x; if (x.t === 'error') st.errs.push(x.err); if (x.t === 'fundPlan') st.plan = x; }); ws.on('open', () => res(st)); ws.on('error', rej); });
  const h = await open('role=phone&create=1&name=Mom'); await until(() => h.hello && h.last);
  const tx = o => h.ws.send(JSON.stringify(o));
  tx({ t: 'fillBots', n: 3 }); await until(() => h.last.players.length === 3);
  tx({ t: 'host', stocks: ['NVDA', 'AAPL'], gifts: 4, mode: 'custom', amounts: [20, 10, 10, 10] }); await until(() => h.last.host.total === 50 && h.last.host.stocks.length === 2);
  tx({ t: 'start' }); await until(() => h.last.host.chain?.status === 'awaiting' || h.errs.length, 30000, 'awaiting');
  const saved = () => JSON.parse(fs.readFileSync(path.join(TMP, 'data', 'rooms', h.hello.code + '.json'), 'utf8')).room;
  await until(() => saved()._plan, 5000, 'plan on disk');
  const pl = saved()._plan, nvda = pl.gifts.filter(g => g.ticker === 'NVDA').reduce((a, g) => a + g.value, 0);
  check(!h.errs.length && nvda > 0 && nvda <= 20 && pl.gifts.every(g => ['NVDA', 'AAPL'].includes(g.ticker)), `$50 pot on NVDA + AAPL: plan holds $${nvda} of NVDA (at most one full $20 gift, the rest moved to AAPL): ${pl.gifts.map(g => g.ticker + ' $' + g.value).join(', ')}`);
  tx({ t: 'fundEligible', eligible: true }); await until(() => h.plan, 10000, 'fundPlan');
  tx({ t: 'fundAddr', address: host.a.address, eligible: true }); await until(() => (h.last.host.chain?.status === 'ready' && h.plan.calls.length === 2) || h.last.host.chain?.err, 20000, 'ready');
  const P = h.plan; // approve + openPot exactly as the wallet would send them
  await mined(await host.w.sendTransaction({ to: P.calls[0].to, data: P.calls[0].data }));
  const h2 = await host.w.sendTransaction({ to: P.calls[1].to, data: P.calls[1].data, gas: BigInt(P.calls[1].gas) });
  const rc = await mined(h2);
  tx({ t: 'fundSent', tx: h2 }); await until(() => h.last.phase === 'play', 30000, 'play');
  check(h.last.host.chain.status === 'funded' && P.totalUsd === 50, `server E2E: $50 pot funded by the host wallet from the fund plan, game started (openPot gas ${rc.gasUsed} of limit ${parseInt(P.calls[1].gas, 16)})`);
} catch (e) { check(false, 'server E2E: ' + e.message + '\n' + slog.split('\n').slice(-12).join('\n')); }
stop();
console.log(fails ? `\n${fails} FAILED, ${passes} passed` : `\nALL PASS ${passes}/${passes} (swap simulation on a local Base fork)`);
process.exit(fails ? 1 : 0);
