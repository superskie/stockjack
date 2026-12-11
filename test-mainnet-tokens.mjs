// Mainnet mode, "Use stock I own" (escrow v5 openPotTokens) against a LOCAL anvil fork of Base mainnet.
// Never talks to a public chain for writes.
//   ~/.foundry/bin/anvil --fork-url https://mainnet.base.org --port 8572 &
//   (cd contracts && forge build)
//   node test-mainnet-tokens.mjs             # FORK_RPC=http://127.0.0.1:8572 PORT=8899
// Deploys AeroStockRouter + StockjackEscrow v5 on the fork with throwaway keys (never ~/.stockjack), deals the
// host USDC by a storage write, buys TSLAc + AAPLc through the deployed router, then funds pots with that stock.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createPublicClient, createWalletClient, http, parseAbi, keccak256, encodeAbiParameters, toHex, decodeFunctionData, getAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { initChain, trimValues, fitGifts, PLAN_TTL_MS } from './server/chain.mjs';
import { loadFund } from './test-fundcheck.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const RPC = process.env.FORK_RPC || 'http://127.0.0.1:8572', PORT = +(process.env.PORT || 8899);
if (!/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(RPC)) { console.log('FORK_RPC must be a local anvil fork'); process.exit(2); }
let fails = 0; const check = (ok, msg) => { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) fails++; };
const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (f, ms = 30000, what = '') => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return; await wait(100); } throw new Error('timeout ' + what); };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sjt-'));
const chain = { id: 8453, name: 'Base fork', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC) });
const rpc = (method, params) => pub.request({ method, params });
check((await pub.getChainId()) === 8453, 'anvil fork reports chain id 8453');
const ERC = parseAbi(['function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)', 'function approve(address,uint256) returns (bool)']);
const ESC = parseAbi(['function setMaxPot(uint256)', 'function setMaxGift(uint256)', 'function VERSION() view returns (uint256)', 'function cancelled(uint256) view returns (bool)',
  'function openPot(bytes32 room, address[] stocks, uint256[] amounts, uint256[] minOut) returns (uint256)', 'function openPotTokens(bytes32 room, address[] stocks, uint256[] amounts) returns (uint256)',
  'function getGifts(uint256 potId) view returns ((address token, uint256 amount, bool claimed)[])', 'function getPot(uint256 potId) view returns ((address host, address oracle, bytes32 room, uint64 createdAt, uint256 total))']);
const RTR = parseAbi(['function setStock(address stock, address pool, int24 tickSpacing)', 'function quote(address stock, uint256 usdcIn) view returns (uint256)', 'function swap(address stock, uint256 usdcIn, address to) returns (uint256)']);
const newAcct = async (eth = '0x56BC75E2D63100000') => { const k = generatePrivateKey(), a = privateKeyToAccount(k); await rpc('anvil_setBalance', [a.address, eth]); return { k, a, w: createWalletClient({ account: a, chain, transport: http(RPC) }) }; };
const mined = async h => { const r = await pub.waitForTransactionReceipt({ hash: h }); if (r.status !== 'success') throw new Error('reverted ' + h); return r; };
const balOf = (token, who) => pub.readContract({ address: token, abi: ERC, functionName: 'balanceOf', args: [who] });

/* ---------------- deployment on the fork (fresh, or the one deploy-mainnet.mjs made: TEST_KEY_FILE [+ CHAIN_FILE]) ---------------- */
const MS = JSON.parse(fs.readFileSync(path.join(DIR, 'contracts/mainnet-stocks.json'), 'utf8'));
let relayer, router, escrow, depSrc = 'deployed by this test from contracts/out';
if (process.env.TEST_KEY_FILE) {
  let k = fs.readFileSync(process.env.TEST_KEY_FILE, 'utf8').trim(); if (!k.startsWith('0x')) k = '0x' + k;
  const a = privateKeyToAccount(k); await rpc('anvil_setBalance', [a.address, '0x56BC75E2D63100000']);
  relayer = { k, a, w: createWalletClient({ account: a, chain, transport: http(RPC) }) };
  const src = process.env.CHAIN_FILE || path.join(DIR, 'contracts/fork-8453.json'), d = JSON.parse(fs.readFileSync(src, 'utf8'));
  if (((await pub.getCode({ address: d.escrow })) || '0x').length <= 4 || getAddress(d.oracle) !== a.address) { console.log('TEST_KEY_FILE does not match the deployment in ' + src); process.exit(2); }
  router = d.router; escrow = d.escrow; depSrc = src + ', reused';
  // the caps this test expects, and no invite list (as the impersonated owner, on the fork only)
  const OWN = parseAbi(['function owner() view returns (address)', 'function setAllowlistOn(bool)']);
  const oa = await pub.readContract({ address: escrow, abi: OWN, functionName: 'owner' });
  await rpc('anvil_setBalance', [oa, '0x56BC75E2D63100000']); await rpc('anvil_impersonateAccount', [oa]);
  const ow = createWalletClient({ account: oa, chain, transport: http(RPC) });
  await mined(await ow.writeContract({ address: escrow, abi: ESC, functionName: 'setMaxPot', args: [25_000_000n] }));
  await mined(await ow.writeContract({ address: escrow, abi: ESC, functionName: 'setMaxGift', args: [10_000_000n] }));
  await mined(await ow.writeContract({ address: escrow, abi: OWN, functionName: 'setAllowlistOn', args: [false] }));
} else {
  relayer = await newAcct(); const owner = await newAcct();
  const art = n => { const j = JSON.parse(fs.readFileSync(path.join(DIR, `contracts/out/${n}.sol/${n}.json`), 'utf8')); return { abi: j.abi, bytecode: j.bytecode.object }; };
  const deploy = async (n, args) => (await mined(await owner.w.deployContract({ ...art(n), args }))).contractAddress;
  router = await deploy('AeroStockRouter', [owner.a.address, MS.usdc, MS.aeroRouter]);
  for (const s of MS.stocks) await mined(await owner.w.writeContract({ address: router, abi: RTR, functionName: 'setStock', args: [s.address, s.pool, s.tickSpacing] }));
  escrow = await deploy('StockjackEscrow', [owner.a.address, MS.usdc, router, relayer.a.address]);
  await mined(await owner.w.writeContract({ address: escrow, abi: ESC, functionName: 'setMaxPot', args: [25_000_000n] }));
  await mined(await owner.w.writeContract({ address: escrow, abi: ESC, functionName: 'setMaxGift', args: [10_000_000n] }));
}
const keyFile = path.join(TMP, 'relayer.key'); fs.writeFileSync(keyFile, relayer.k, { mode: 0o600 });
const version = Number(await pub.readContract({ address: escrow, abi: ESC, functionName: 'VERSION' }));
check(version === 6, 'escrow VERSION() = ' + version + ' (openPotTokens since v5, cancel deadline since v6)');
const dep = { chainId: 8453, name: 'Base', explorer: 'https://basescan.org', usdc: MS.usdc, router, escrow, escrowVersion: version, oracle: relayer.a.address, relayer: relayer.a.address, deployBlock: Number(await pub.getBlockNumber()),
  stocks: Object.fromEntries(MS.stocks.map(s => [s.ticker, { address: s.address, symbol: s.symbol, name: s.name, decimals: s.decimals, pool: s.pool, tickSpacing: s.tickSpacing }])) };
const depFile = path.join(TMP, 'fork-8453.json'); fs.writeFileSync(depFile, JSON.stringify(dep, null, 2));
console.log(`deployment (${depSrc}): escrow ${dep.escrow} router ${dep.router}`);
const ENV = { CHAIN_ID: '8453', RPC_URL: RPC, CHAIN_FILE: depFile, STOCKJACK_KEY_FILE: keyFile, FUND_POLL_MS: '400' };
Object.assign(process.env, ENV); delete process.env.CHAIN;
const T = t => getAddress(dep.stocks[t].address);
const tickerOf = a => Object.keys(dep.stocks).find(k => dep.stocks[k].address.toLowerCase() === a.toLowerCase());
const unitOf = t => pub.readContract({ address: router, abi: RTR, functionName: 'quote', args: [T(t), 1_000_000n] });
/** A fork wallet that owns stock: USDC by storage write, then real swaps through the deployed router. */
async function holder(buys) {
  const w = await newAcct(), need = Object.values(buys).reduce((a, b) => a + b, 0);
  const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [w.a.address, 9n])); // FiatToken balances slot 9
  await rpc('anvil_setStorageAt', [dep.usdc, slot, toHex(BigInt(need) * 1_000_000n, { size: 32 })]);
  await mined(await w.w.writeContract({ address: dep.usdc, abi: ERC, functionName: 'approve', args: [router, BigInt(need) * 1_000_000n] }));
  for (const [t, usd] of Object.entries(buys)) await mined(await w.w.writeContract({ address: router, abi: RTR, functionName: 'swap', args: [T(t), BigInt(usd) * 1_000_000n, w.a.address], gas: 900_000n }));
  return w;
}

/* ---------------- pure helpers ---------------- */
{ const u = trimValues([10, 10, 5], 10_000_000n, 25_000_000n);
  check(trimValues([10, 4, 4], 10_000_000n, 25_000_000n).join() === '9800000,4000000,4000000', 'trimValues: a $10 gift becomes $9.80 (98% of the $10 gift cap)');
  check(u.join() === '9760000,9760000,4970000' && u.reduce((a, b) => a + b, 0n) <= 24_500_000n, 'trimValues: $10 $10 $5 becomes $9.76 $9.76 $4.97 (pot at most $24.50, 98% of the $25 cap)');
  check(trimValues([1, 5, 8, 5], 10_000_000n, 25_000_000n).join() === '1000000,5000000,8000000,5000000', 'trimValues leaves a pot under the caps alone');
  const s = trimValues([9, 9, 9], 10_000_000n, 25_000_000n), sum = s.reduce((a, b) => a + b, 0n);
  check(sum <= 24_500_000n && sum > 24_400_000n && s.every(x => x % 10_000n === 0n), 'trimValues scales a $27 pot down to ' + Number(sum) / 1e6 + ' in whole cents');
  const held = [{ ticker: 'AAPL', raw: 3_000_000n, unit: 333_333n }, { ticker: 'TSLA', raw: 3_500_000n, unit: 250_000n }]; // $9 of AAPL, $14 of TSLA
  const f = fitGifts([1_000_000n, 5_000_000n, 8_000_000n, 5_000_000n], held);
  const sumT = t => f.filter(x => x.ticker === t).reduce((a, x) => a + x.amount, 0n);
  check(f && f[2].ticker === 'TSLA' && sumT('AAPL') <= 3_000_000n && sumT('TSLA') <= 3_500_000n && f[0].amount === 1_000_000n * (f[0].ticker === 'AAPL' ? 333_333n : 250_000n) / 1_000_000n, 'fitGifts packs $1 $5 $8 $5 into $9 AAPL + $14 TSLA: ' + f.map(x => x.ticker).join(' '));
  check(fitGifts([8_000_000n, 8_000_000n, 8_000_000n], held) === null && fitGifts([10_000_000n, 9_500_000n], held) === null, 'fitGifts refuses $8 $8 $8 and $10 $9.50 (per-ticker balance, not the wallet total)');
  check(fitGifts([9_000_000n, 7_000_000n, 7_000_000n], held).map(x => x.ticker).join(' ') === 'AAPL TSLA TSLA', 'fitGifts backtracks to the only packing (AAPL TSLA TSLA)');
}

/* ---------------- chain.mjs: holdings, tokens plan, refusals ---------------- */
const logs = [];
const C = await initChain({ dir: DIR, log: m => logs.push(m) });
check(!!C && C.mainnet === true && C.tokensOk() === true && C.info().tokens === true, 'chain.mjs boots in mainnet mode, tokens funding on (escrow v5 read on chain)' + (C ? '' : ' :: ' + logs.join(' | ')));
if (!C) process.exit(1);
const host = await holder({ TSLA: 14, AAPL: 9 });
const bal0 = { TSLA: await balOf(T('TSLA'), host.a.address), AAPL: await balOf(T('AAPL'), host.a.address) };
check(bal0.TSLA > 0n && bal0.AAPL > 0n && (await balOf(dep.usdc, host.a.address)) === 0n, `fork host bought TSLAc (${C.fmtStock(T('TSLA'), bal0.TSLA)} sh) and AAPLc (${C.fmtStock(T('AAPL'), bal0.AAPL)} sh) through the router, 0 USDC left`);
const H = await C.holdings(host.a.address);
check(H.list.length === 2 && H.list.map(h => h.ticker).join() === 'AAPL,TSLA' && H.list[0].raw === String(bal0.AAPL) && H.list[1].raw === String(bal0.TSLA), 'holdings(): exactly the tickers the wallet owns, raw 8-decimal balances');
check(H.list[0].usd > 8.8 && H.list[0].usd <= 9 && H.list[1].usd > 13.7 && H.list[1].usd <= 14 && Math.abs(H.totalUsd - H.list[0].usd - H.list[1].usd) < 0.011 && H.list[0].shares === C.fmtStock(T('AAPL'), bal0.AAPL),
  `holdings valued at router.quote(stock, 1e6): AAPL $${H.list[0].usd}, TSLA $${H.list[1].usd}, total $${H.totalUsd}`);
const mkRoom = (stocks) => ({ code: 'TEST', seed: 1, host: { chain: { mode: 'tokens' }, ...(stocks ? { stocks } : {}) }, gifts: [] });
const refuses = async (f, re) => { try { await f(); return false; } catch (e) { return re.test(e.message) && e.user === true ? e.message : false; } };
let m;
{ // the game drew NVDA / MSFT / GOOGL / META: the tokens plan moves every gift onto TSLA / AAPL
  const room = mkRoom(), base = [{ ticker: 'NVDA', value: 1 }, { ticker: 'MSFT', value: 5 }, { ticker: 'GOOGL', value: 8 }, { ticker: 'META', value: 5 }];
  const p0 = await C.plan(room, base);
  check(p0.mode === 'usdc' && p0.base.length === 4, 'USDC plan first (mode usdc, the draw is kept as base)');
  const p = await C.planTokens(room, host.a.address);
  const unit = { TSLA: await unitOf('TSLA'), AAPL: await unitOf('AAPL') };
  check(p.mode === 'tokens' && p.gifts.every(g => ['TSLA', 'AAPL'].includes(g.ticker)) && p.gifts.map(g => g.value).join() === '1,5,8,5' && p.roomId !== p0.roomId, 'tokens plan only uses held tickers, same USD values: ' + p.gifts.map(g => g.ticker + ' $' + g.value).join(', '));
  check(p.gifts.some(g => g.ticker === 'TSLA') && p.gifts.some(g => g.ticker === 'AAPL'), 'gifts are spread over both held stocks');
  check(p.stocks.every((s, i) => { const g = p.gifts[p.perm[i]]; return s === T(g.ticker) && BigInt(p.amounts[i]) === BigInt(Math.round(g.value * 100)) * 10_000n * unit[g.ticker] / 1_000_000n; }), 'escrow order follows the secret permutation, raw amount = floor(USD value x spot quote)');
  const sum = t => p.stocks.reduce((a, s, i) => a + (s === T(t) ? BigInt(p.amounts[i]) : 0n), 0n);
  check(sum('TSLA') <= bal0.TSLA && sum('AAPL') <= bal0.AAPL && p.approvals.length === 2 && p.approvals.every(a => BigInt(a.amount) === sum(a.ticker)), `per-ticker sums fit the balances (TSLA ${sum('TSLA')} <= ${bal0.TSLA}, AAPL ${sum('AAPL')} <= ${bal0.AAPL}), approvals are those exact sums`);
  check(p.expiresAt - p.at === PLAN_TTL_MS && C.planFresh(room), 'tokens plan expires after 5 minutes like the USDC plan');
  const hc = C.hostCalls(room), last = hc.calls.at(-1), d = decodeFunctionData({ abi: ESC, data: last.data });
  check(hc.mode === 'tokens' && hc.calls.length === 3 && hc.calls.slice(0, 2).every((c, i) => c.to === p.approvals[i].token && c.data.startsWith('0x095ea7b3') && c.data.endsWith(BigInt(p.approvals[i].amount).toString(16).padStart(64, '0')) && c.data.includes(dep.escrow.slice(2).toLowerCase())),
    'wallet calls: one approve(escrow, exact sum) per stock token');
  check(last.to === dep.escrow && d.functionName === 'openPotTokens' && d.args[0] === p.roomId && d.args[1].join() === p.stocks.join() && d.args[2].join() === p.amounts.join() && parseInt(last.gas, 16) === 400_000 + 300_000 * 4, 'last call is openPotTokens(room, stocks, amounts) on the escrow, gas limit ' + parseInt(last.gas, 16));
  check(hc.use.length === 2 && hc.use.reduce((a, u) => a + u.gifts, 0) === 4 && Math.abs(hc.use.reduce((a, u) => a + u.usd, 0) - 19) < 1e-9 && hc.totalUsd === 19 && hc.use.every(u => +u.shares > 0 && /c$/.test(u.symbol)), 'plan summary: ' + hc.use.map(u => `${u.gifts} x ${u.ticker} $${u.usd} (${u.shares} sh)`).join(', '));
  // stale -> re-priced with the same room id and order
  const id = p.roomId, perm = p.perm.join(); room._plan.expiresAt = Date.now() - 1;
  const stale = !C.planFresh(room); await C.replan(room);
  check(stale && C.planFresh(room) && room._plan.roomId === id && room._plan.perm.join() === perm && room._plan.mode === 'tokens', 'stale tokens plan is re-priced (same room id and order)');
  // back to USDC
  room.host.chain.mode = 'usdc';
}
check(m = await refuses(async () => { const r = mkRoom(); await C.plan(r, [{ ticker: 'NVDA', value: 10 }, { ticker: 'MSFT', value: 10 }, { ticker: 'META', value: 5 }]); await C.planTokens(r, host.a.address); }, /^You have \$(8\.\d\d|9(\.0\d)?) of AAPL and \$1[34](\.\d\d)? of TSLA\. Lower the pot or pick other stocks\.$/), 'not enough stock for a $25 pot refused: ' + m);
check(m = await refuses(async () => { const r = mkRoom(['AAPL']); await C.plan(r, [{ ticker: 'AAPL', value: 5 }, { ticker: 'AAPL', value: 5 }, { ticker: 'AAPL', value: 1 }]); await C.planTokens(r, host.a.address); }, /^You have \$(8\.\d\d|9(\.0\d)?) of AAPL\. Lower the pot or pick other stocks\.$/), 'host picked only AAPL, $11 pot, $9 held: ' + m);
check(m = await refuses(async () => { const r = mkRoom(['NVDA', 'META']); await C.plan(r, [{ ticker: 'NVDA', value: 1 }, { ticker: 'META', value: 1 }]); await C.planTokens(r, host.a.address); }, /holds AAPL and TSLA, not the stocks you picked/), 'picked stocks not in the wallet: ' + m);
{ const r = mkRoom(), poor = privateKeyToAccount(generatePrivateKey()).address; await C.plan(r, [{ ticker: 'NVDA', value: 1 }, { ticker: 'META', value: 1 }]);
  check(m = await refuses(() => C.planTokens(r, poor), /holds none of the stocks/), 'wallet without stock: ' + m);
  check(r._hold?.list.length === 0 && r._plan.mode === 'usdc', 'a refused tokens plan leaves the USDC plan in place and records the (empty) holdings'); }
{ // caps: a $25 pot from a wallet that can afford it is planned at 98% and opens on chain
  const whale = await holder({ TSLA: 13, AAPL: 13, MSFT: 13 });
  const r = mkRoom(); await C.plan(r, [{ ticker: 'NVDA', value: 10 }, { ticker: 'NVDA', value: 10 }, { ticker: 'META', value: 5 }]);
  const p = await C.planTokens(r, whale.a.address), hc = C.hostCalls(r);
  check(p.trimmed === true && hc.trimmed === true && p.gifts.map(g => g.value).sort().join() === '4.97,9.76,9.76' && hc.totalUsd === 24.49, 'cap margin: $10 $10 $5 planned as ' + p.gifts.map(g => '$' + g.value).join(' ') + ' = $' + hc.totalUsd);
  for (const c of hc.calls.slice(0, -1)) await mined(await whale.w.sendTransaction({ to: c.to, data: c.data }));
  const rc = await mined(await whale.w.sendTransaction({ to: hc.calls.at(-1).to, data: hc.calls.at(-1).data, gas: BigInt(hc.calls.at(-1).gas) }));
  check(rc.status === 'success', `the 98% pot passes the onchain $10 / $25 cap check: openPotTokens(3) used ${rc.gasUsed} gas (limit ${parseInt(hc.calls.at(-1).gas, 16)})`);
  // without the margin the same wallet trips the cap when asked for more than $10 of one stock
  const over = 10_100_000n * (await unitOf('TSLA')) / 1_000_000n;
  await mined(await whale.w.writeContract({ address: T('TSLA'), abi: ERC, functionName: 'approve', args: [escrow, over] }));
  const sim = await pub.simulateContract({ account: whale.a.address, address: escrow, abi: ESC, functionName: 'openPotTokens', args: [keccak256('0x01'), [T('TSLA')], [over]] }).then(() => 'ok', e => String(e.shortMessage || e.message));
  check(sim !== 'ok', 'the escrow itself refuses a $10.10 gift of stock: ' + sim.slice(0, 90));
}

/* ---------------- server E2E on the fork: mode toggle, refusal, fund with stock, cancel, play, claim, leftovers ---------------- */
const srv = spawn(process.execPath, ['server.mjs'], { cwd: DIR, env: { ...process.env, ...ENV, PORT: String(PORT), DATA_DIR: path.join(TMP, 'data') }, stdio: ['ignore', 'pipe', 'pipe'] });
let slog = ''; srv.stdout.on('data', d => slog += d); srv.stderr.on('data', d => slog += d);
const stop = () => { try { srv.kill('SIGTERM'); } catch {} };
process.on('exit', stop);
try {
  await until(() => /Stockjack on/.test(slog), 30000, 'server boot');
  const BASE = 'http://localhost:' + PORT, WS = BASE.replace(/^http/, 'ws') + '/ws';
  const api = await (await fetch(BASE + '/api/chain')).json();
  check(api.mainnet === true && api.tokens === true, '/api/chain says tokens funding is available');
  const open = q => new Promise((res, rej) => { const ws = new WebSocket(WS + '?' + q); const st = { ws, msgs: [], errs: [] }; ws.on('message', d => { const x = JSON.parse(d); st.msgs.push(x); if (x.t === 'state') st.last = x.s; if (x.t === 'hello') st.hello = x; if (x.t === 'error') st.errs.push(x.err); if (x.t === 'fundPlan') st.plan = x; if (x.t === 'fundHoldings') st.hold = x; }); ws.on('open', () => res(st)); ws.on('error', rej); });
  const h = await open('role=phone&create=1&name=Mom'); await until(() => h.hello && h.last);
  const guest = await open('role=phone&code=' + h.hello.code + '&name=Leo'); await until(() => guest.hello);
  const tx = o => h.ws.send(JSON.stringify(o));
  const chainSt = () => h.last.host.chain;
  check(h.last.net?.tokens === true, 'state.net.tokens tells the sheet to show the toggle');
  tx({ t: 'speed', ms: 300 }); tx({ t: 'fillBots', n: 3 }); await until(() => h.last.players.length === 3);

  // 1) a pot the wallet cannot cover
  tx({ t: 'host', gifts: 4, mode: 'custom', amounts: [10, 10, 1, 3] }); await until(() => h.last.host.total === 24);
  tx({ t: 'start' }); await until(() => chainSt()?.status === 'awaiting', 30000, 'awaiting');
  tx({ t: 'fundMode', mode: 'tokens' }); await until(() => chainSt().mode === 'tokens');
  tx({ t: 'fundEligible', eligible: true }); await until(() => h.plan, 10000, 'pending plan');
  check(h.plan.mode === 'tokens' && h.plan.pending === true && h.plan.calls.length === 0 && h.plan.chainHex === '0x2105', 'tokens mode before the wallet is known: plan is pending, no wallet calls');
  tx({ t: 'fundAddr', address: host.a.address, eligible: true });
  await until(() => chainSt().err, 20000, 'not enough');
  check(/^You have \$(8\.\d\d|9(\.0\d)?) of AAPL and \$1[34](\.\d\d)? of TSLA\. Lower the pot or pick other stocks\.$/.test(chainSt().err) && chainSt().status === 'awaiting', 'server refuses a $24 pot from $23 of stock: "' + chainSt().err + '"');
  await until(() => h.hold, 5000, 'holdings msg');
  check(h.hold.address === host.a.address && h.hold.list.map(x => x.ticker).join() === 'AAPL,TSLA' && h.hold.list.every(x => +x.shares > 0 && x.usd > 0) && !guest.msgs.some(x => x.t === 'fundHoldings' || x.t === 'fundPlan') && !JSON.stringify(guest.last).includes(h.hold.list[0].raw),
    'host sockets get fundHoldings (ticker, shares, usd), other players do not: ' + h.hold.list.map(x => `${x.ticker} ${x.shares} sh ~$${x.usd}`).join(', '));
  // switch to USDC and back: wallet calls follow the mode
  h.plan = null; tx({ t: 'fundMode', mode: 'usdc' });
  await until(() => chainSt().mode === 'usdc' && chainSt().err && h.plan, 20000, 'usdc mode');
  check(/has \$0 USDC on Base\. The pot needs \$24/.test(chainSt().err) && h.plan.mode === 'usdc' && h.plan.calls.length === 2 && decodeFunctionData({ abi: ESC, data: h.plan.calls[1].data }).functionName === 'openPot', 'toggle to USDC re-checks the wallet at once: "' + chainSt().err + '", plan is approve + openPot');
  tx({ t: 'fundCancel' }); await until(() => typeof h.last.host.chain !== 'object');

  // 2) a pot the wallet can cover, funded with stock, then cancelled by the host (refund)
  const fundWithStock = async () => {
    h.plan = null; h.hold = null;
    tx({ t: 'start' }); await until(() => chainSt()?.status === 'awaiting', 30000, 'awaiting');
    tx({ t: 'fundEligible', eligible: true }); await until(() => h.plan, 10000, 'usdc plan');
    const usdcPlan = h.plan; h.plan = null;
    tx({ t: 'fundMode', mode: 'tokens' }); await until(() => h.plan?.pending, 10000, 'pending');
    tx({ t: 'fundAddr', address: host.a.address, eligible: true });
    await until(() => chainSt().status === 'ready' && h.plan && !h.plan.pending && h.hold, 20000, 'ready');
    const P = h.plan;
    for (const c of P.calls.slice(0, -1)) await mined(await host.w.sendTransaction({ to: c.to, data: c.data }));
    const hash = await host.w.sendTransaction({ to: P.calls.at(-1).to, data: P.calls.at(-1).data, gas: BigInt(P.calls.at(-1).gas) });
    const rc = await mined(hash);
    tx({ t: 'fundSent', tx: hash });
    await until(() => h.last.phase === 'play', 30000, 'play');
    return { P, rc, usdcPlan };
  };
  tx({ t: 'host', gifts: 4, mode: 'custom', amounts: [1, 5, 8, 5] }); await until(() => h.last.host.total === 19);
  const A = await fundWithStock();
  check(loadFund(h.last)._check(A.P) === '' && loadFund(h.last)._check(A.usdcPlan) === '', 'the fund sheet\'s own check (public/fund.js) accepts the server\'s real stock plan and its USDC plan');
  check(A.usdcPlan.mode === 'usdc' && A.P.mode === 'tokens' && A.P.roomId !== A.usdcPlan.roomId && A.P.calls.length === A.P.use.length + 1 && A.P.gifts === 4 && A.P.totalUsd === 19 && A.P.ttlMs > 200000 && A.P.ttlMs <= PLAN_TTL_MS,
    `server tokens plan: ${A.P.calls.length - 1} approves + openPotTokens, ${A.P.use.map(u => `${u.gifts} x ${u.ticker} $${u.usd}`).join(', ')}, ttl ${Math.round(A.P.ttlMs / 1000)} s`);
  const potA = chainSt().potId, giftsA = await pub.readContract({ address: escrow, abi: ESC, functionName: 'getGifts', args: [BigInt(potA)] });
  const dA = decodeFunctionData({ abi: ESC, data: A.P.calls.at(-1).data });
  check(chainSt().status === 'funded' && chainSt().fundedBy === 'host' && chainSt().mode === 'tokens' && giftsA.length === 4 && giftsA.every((g, i) => g.token === dA.args[1][i] && g.amount === dA.args[2][i]), `pot ${potA} funded with the host's own stock, openPotTokens(4) used ${A.rc.gasUsed} gas, escrow gifts match the plan exactly`);
  const spent = async t => bal0[t] - await balOf(T(t), host.a.address);
  const useRaw = (P, t) => BigInt(P.use.find(u => u.ticker === t)?.raw || 0);
  check((await spent('TSLA')) === useRaw(A.P, 'TSLA') && (await spent('AAPL')) === useRaw(A.P, 'AAPL') && (await pub.readContract({ address: T('TSLA'), abi: ERC, functionName: 'allowance', args: [host.a.address, escrow] })) === 0n && (await pub.readContract({ address: T('AAPL'), abi: ERC, functionName: 'allowance', args: [host.a.address, escrow] })) === 0n,
    'host wallet paid exactly the approved stock amounts, no allowance left');
  const potInfo = await pub.readContract({ address: escrow, abi: ESC, functionName: 'getPot', args: [BigInt(potA)] });
  check(potInfo.host === host.a.address && potInfo.total <= 19_000_000n && potInfo.total > 18_990_000n, 'onchain pot host is the wallet, pot value at spot $' + Number(potInfo.total) / 1e6);
  h.cancel = null; h.ws.on('message', d => { const x = JSON.parse(d); if (x.t === 'cancelTicket') h.cancel = x; });
  tx({ t: 'abort' }); await until(() => h.cancel, 15000, 'cancel ticket');
  await mined(await host.w.sendTransaction({ to: h.cancel.escrow, data: h.cancel.data }));
  tx({ t: 'abortSent' }); await until(() => h.last.phase === 'lobby' && typeof h.last.host.chain !== 'object', 30000, 'lobby after cancel');
  check((await spent('TSLA')) === 0n && (await spent('AAPL')) === 0n && await pub.readContract({ address: escrow, abi: ESC, functionName: 'cancelled', args: [BigInt(potA)] }), 'host cancel refunds every stock gift to the wallet (balances back to the start)');

  // 3) fund again with stock and play to the end
  const B = await fundWithStock();
  for (const st of [h, guest]) { const f = () => { const s = st.last; if (s?.phase === 'play' && s.chooser === st.hello.pid && st.b !== s.events.at(-1)?.id) { st.b = s.events.at(-1)?.id; st.ws.send(JSON.stringify(s.finalSwap ? { t: 'keep' } : { t: 'unwrap', gift: s.gifts.find(x => !x.open).id })); } }; st.ws.on('message', f); f(); }
  await until(() => h.last.phase === 'end', 90000, 'end');
  const potB = chainSt().potId, giftsB = await pub.readContract({ address: escrow, abi: ESC, functionName: 'getGifts', args: [BigInt(potB)] });
  const saved = JSON.parse(fs.readFileSync(path.join(TMP, 'data', 'rooms', h.hello.code + '.json'), 'utf8')).room;
  const unit = { TSLA: await unitOf('TSLA'), AAPL: await unitOf('AAPL') };
  const opened = h.last.gifts.filter(g => g.open);
  check(potB !== potA && saved._plan.mode === 'tokens' && saved.gifts.every(g => ['TSLA', 'AAPL'].includes(g.ticker)) && saved.gifts.map(g => g.value).sort((a, b) => a - b).join() === '1,5,5,8' && opened.every(g => ['TSLA', 'AAPL'].includes(g.ticker)),
    'the game played with the funded gifts: ' + saved.gifts.map(g => g.ticker + ' $' + g.value).join(', '));
  check(saved.gifts.every(g => { const i = saved._plan.perm.indexOf(g.id), e = giftsB[i]; return h.last.gifts[g.id].escrowIdx === i && tickerOf(e.token) === g.ticker && e.amount === BigInt(Math.round(g.value * 100)) * 10_000n * unit[g.ticker] / 1_000_000n; }),
    'every UI gift maps through the permutation to an escrow gift of the same ticker and raw amount = floor(value x quote)');
  const mine = h.last.gifts.find(g => g.owner === h.hello.pid), tok = T(mine.ticker), dest = privateKeyToAccount(generatePrivateKey()).address;
  const post = body => fetch(BASE + '/api/claim', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, ...(await r.json()) }));
  const c0 = await post({ code: h.hello.code, pid: h.hello.pid, key: h.hello.key, address: dest });
  check(c0.status === 403 && c0.needEligible === true, 'claim without the eligibility tick still refused: ' + c0.err);
  const c1 = await post({ code: h.hello.code, pid: h.hello.pid, key: h.hello.key, address: dest, eligible: true });
  const raw = await balOf(tok, dest), want = giftsB[saved._plan.perm.indexOf(mine.id)].amount;
  check(c1.ok && raw === want && c1.amount === C.fmtStock(tok, raw) && /c$/.test(c1.symbol), `claim lands: ${c1.amount} shares of ${c1.symbol} ($${mine.value}) in a fresh wallet, raw ${raw} = the escrow gift` + (c1.ok ? '' : ' :: ' + c1.err));
  await until(() => h.last.host.returned?.status === 'done' || h.last.host.returned?.status === 'error', 60000, 'leftovers');
  const isBack = id => { const g = h.last.gifts[id]; return !g.open || !!h.last.players.find(p => p.id === g.owner)?.bot; };
  const rt = h.last.host.returned, backIds = saved.gifts.filter(g => isBack(g.id)).map(g => g.id);
  const claimedOut = giftsB.filter((g, i) => !backIds.includes(saved._plan.perm[i])).reduce((a, g) => { a[tickerOf(g.token)] = (a[tickerOf(g.token)] || 0n) + g.amount; return a; }, {});
  const okAmts = rt.gifts.every(x => x.amount === C.fmtStock(T(saved.gifts[x.gift].ticker), giftsB[saved._plan.perm.indexOf(x.gift)].amount));
  check(rt.status === 'done' && rt.count === backIds.length && backIds.length >= 1 && rt.to === host.a.address && okAmts, `unopened + bot-held gifts (${rt.count}) went back to the host wallet: ${rt.gifts.map(x => x.amount + ' ' + x.symbol).join(', ')}`);
  check((await spent('TSLA')) === (claimedOut.TSLA || 0n) && (await spent('AAPL')) === (claimedOut.AAPL || 0n), `host wallet is down by exactly the ${4 - backIds.length} gifts humans hold, the other ${backIds.length} are back`);
  guest.ws.close(); h.ws.close();
} catch (e) { check(false, 'server E2E: ' + e.message + '\n' + slog.split('\n').slice(-12).join('\n')); }
stop();
console.log(fails ? `\n${fails} FAILED` : '\nALL PASS (mainnet tokens mode on a local Base fork)');
process.exit(fails ? 1 : 0);
