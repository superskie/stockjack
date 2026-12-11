// Audit F-06 / F-11 on a LOCAL anvil fork of Base mainnet: a pot the server did not adopt (host cancelled after the wallet
// sent it) is refunded to the host automatically, the normal pot still plays, and bot-held gifts go back to the host.
// Setup lines are shared with test-mainnet-config.mjs.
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
import { createPublicClient, createWalletClient, http, parseAbi, parseEventLogs, keccak256, encodeAbiParameters, toHex, getAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const RPC = process.env.FORK_RPC || 'http://127.0.0.1:8572', PORT = +(process.env.PORT || 8897);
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
const EGET = parseAbi(['function getGifts(uint256) view returns ((address token, uint256 amount, bool claimed)[])', 'event PotOpened(uint256 indexed potId, bytes32 indexed room, address indexed host, uint256 total, uint256 gifts)']);
const srv = spawn(process.execPath, ['server.mjs'], { cwd: DIR, env: { ...process.env, ...ENV, PORT: String(PORT), DATA_DIR: path.join(TMP, 'data'), ORPHAN_SCAN_MS: '1500' }, stdio: ['ignore', 'pipe', 'pipe'] });
let slog = ''; srv.stdout.on('data', d => slog += d); srv.stderr.on('data', d => slog += d);
const stop = () => { try { srv.kill('SIGTERM'); } catch {} };
process.on('exit', stop);
const bal = (tok, who) => pub.readContract({ address: tok, abi: ERC, functionName: 'balanceOf', args: [who] });
try {
  await until(() => /Stockjack on/.test(slog), 30000, 'server boot');
  const BASE = 'http://localhost:' + PORT, WS = BASE.replace(/^http/, 'ws') + '/ws';
  const open = q => new Promise((res, rej) => { const ws = new WebSocket(WS + '?' + q); const st = { ws, msgs: [], errs: [] }; ws.on('message', d => { const x = JSON.parse(d); st.msgs.push(x); if (x.t === 'state') st.last = x.s; if (x.t === 'hello') st.hello = x; if (x.t === 'error') st.errs.push(x.err); if (x.t === 'fundPlan') st.plan = x; }); ws.on('open', () => res(st)); ws.on('error', rej); });
  const h = await open('role=phone&create=1&name=Mom'); await until(() => h.hello && h.last);
  const tx = o => h.ws.send(JSON.stringify(o));
  tx({ t: 'speed', ms: 300 }); tx({ t: 'fillBots', n: 3 }); await until(() => h.last.players.length === 3);
  tx({ t: 'host', gifts: 3, mode: 'custom', amounts: [1, 1, 1], stocks: ['AAPL', 'TSLA', 'AMZN'] }); await until(() => h.last.host.total === 3);
  const fundTo = async () => {
    h.plan = null; tx({ t: 'start' }); await until(() => h.last.host.chain?.status === 'awaiting', 30000, 'awaiting');
    tx({ t: 'fundEligible', eligible: true }); await until(() => h.plan, 10000, 'fundPlan');
    tx({ t: 'fundAddr', address: host.a.address, eligible: true }); await until(() => h.last.host.chain?.status === 'ready', 20000, 'ready');
    return h.plan;
  };
  // 1) orphan: the wallet's pot lands after the host pressed Cancel
  const P1 = await fundTo();
  tx({ t: 'fundCancel' }); await until(() => typeof h.last.host.chain !== 'object' || h.last.host.chain.status !== 'ready', 10000, 'cancelled');
  await mined(await host.w.sendTransaction({ to: P1.calls[0].to, data: P1.calls[0].data }));
  const r1 = await mined(await host.w.sendTransaction({ to: P1.calls[1].to, data: P1.calls[1].data, gas: BigInt(P1.calls[1].gas) }));
  const ev = parseEventLogs({ abi: EGET, logs: r1.logs, eventName: 'PotOpened' })[0];
  const orphan = ev.args.potId;
  check(ev.args.host === host.a.address, `orphan pot ${orphan} landed after Cancel ($3 from the host)`);
  await until(async () => (await pub.readContract({ address: dep.escrow, abi: EGET, functionName: 'getGifts', args: [orphan] })).every(g => g.claimed), 60000, 'orphan refund');
  const gs = await pub.readContract({ address: dep.escrow, abi: EGET, functionName: 'getGifts', args: [orphan] });
  const back = await Promise.all(gs.map(g => bal(g.token, host.a.address)));
  check(back.every((b, i) => b >= gs[i].amount), 'orphan refunded automatically: every gift back in the host wallet (' + back.map(String).join(', ') + ' raw)');
  await until(() => /orphan pot .* refunded to host/.test(slog), 15000, 'refund log').catch(() => {});
  check(/orphan pot .* refunded to host/.test(slog), 'server log: orphan pot refunded');
  // 2) a normal pot still gets adopted and played, not refunded
  const P2 = await fundTo();
  await mined(await host.w.sendTransaction({ to: P2.calls[0].to, data: P2.calls[0].data }));
  const h2 = await host.w.sendTransaction({ to: P2.calls[1].to, data: P2.calls[1].data, gas: BigInt(P2.calls[1].gas) });
  await mined(h2); tx({ t: 'fundSent', tx: h2 });
  await until(() => h.last.phase === 'play', 30000, 'play');
  const pot2 = h.last.host.chain.potId;
  await wait(5000);
  const g2 = await pub.readContract({ address: dep.escrow, abi: EGET, functionName: 'getGifts', args: [BigInt(pot2)] });
  check(String(pot2) !== String(orphan) && g2.every(g => !g.claimed), `live pot ${pot2} adopted and left alone by the orphan scan`);
  check(/Players still have gifts|still running/.test(await (async () => { const n = h.errs.length; tx({ t: 'again' }); await until(() => h.errs.length > n, 10000, 'again err'); return h.errs.at(-1); })()), 'Play again refused while the game runs (F-01): ' + h.errs.at(-1));
  const f = () => { const s = h.last; if (s?.phase === 'play' && s.chooser === h.hello.pid && h.b !== s.events.at(-1)?.id) { h.b = s.events.at(-1)?.id; if (s.finalSwap) tx({ t: 'keep' }); else tx({ t: 'unwrap', gift: s.gifts.find(x => !x.open).id }); } };
  h.ws.on('message', f); f();
  await until(() => h.last.phase === 'end', 90000, 'end');
  await until(() => ['done', 'error'].includes(h.last.host.returned?.status), 60000, 'leftovers');
  const botHeld = h.last.gifts.filter(g => g.open && g.owner && h.last.players.find(p => p.id === g.owner)?.bot).length;
  check(h.last.host.returned.status === 'done' && h.last.host.returned.count === botHeld && botHeld === 2, `bot-held gifts went back to the host at game end (F-11): ${h.last.host.returned.count} of ${botHeld}`);
  check(/Players still have gifts/.test(await (async () => { const n = h.errs.length; tx({ t: 'again' }); await until(() => h.errs.length > n, 10000, 'again err2'); return h.errs.at(-1); })()), 'Play again refused while the host has not claimed (F-01)');
  const g3 = await pub.readContract({ address: dep.escrow, abi: EGET, functionName: 'getGifts', args: [BigInt(pot2)] });
  check(g3.filter(g => !g.claimed).length === 1, 'only the human player gift is still waiting for its claim');
} catch (e) { check(false, 'E2E: ' + e.message + '\n' + slog.split('\n').slice(-15).join('\n')); }
stop();
console.log(fails ? `\n${fails} FAILED` : '\nALL PASS (orphan refund, bot gifts, play again guard on a local Base fork)');
process.exit(fails ? 1 : 0);
