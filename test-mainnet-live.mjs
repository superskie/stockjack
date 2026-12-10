// LIVE Base mainnet smoke test with real money (small). Uses the relayer wallet (~/.stockjack/mainnet.key) as the host.
// 1) swap ETH -> ~3 USDC on Uniswap v3, 2) allowlist the relayer as a host, 3) run a real mainnet server on PORT,
// play a 3 x $1 game (host + 1 bot), fund it from the wallet, claim the host's gift to CLAIM_TO, unopened gift returns.
// Never prints the key. Run: CONFIRM_LIVE=1 CLAIM_TO=0x... node test-mainnet-live.mjs
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { createPublicClient, createWalletClient, http, parseAbi, getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
if (process.env.CONFIRM_LIVE !== '1') { console.log('set CONFIRM_LIVE=1'); process.exit(2); }
const RPC = 'https://mainnet.base.org', PORT = +(process.env.PORT || 8821), DIR = path.dirname(new URL(import.meta.url).pathname);
const CLAIM_TO = getAddress(process.env.CLAIM_TO);
const dep = JSON.parse(fs.readFileSync(path.join(DIR, 'chain/8453.json'), 'utf8'));
let key = fs.readFileSync(path.join(os.homedir(), '.stockjack/mainnet.key'), 'utf8').trim(); if (!key.startsWith('0x')) key = '0x' + key;
const acct = privateKeyToAccount(key); key = null;
const chain = { id: 8453, name: 'Base', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC) }), w = createWalletClient({ account: acct, chain, transport: http(RPC) });
const ERC = parseAbi(['function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)']);
const ESC = parseAbi(['function hostAllowed(address) view returns (bool)', 'function setHostAllowed(address,bool)']);
const UNI = parseAbi(['function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256)']);
const mined = async h => { const r = await pub.waitForTransactionReceipt({ hash: h, timeout: 120000 }); if (r.status !== 'success') throw new Error('tx failed ' + h); console.log('  tx', 'https://basescan.org/tx/' + h, 'gas', r.gasUsed); return r; };
const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (f, ms = 20000, what = '') => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('timeout ' + what); await wait(100); } };
console.log('host/relayer', acct.address, 'ETH', Number(await pub.getBalance({ address: acct.address })) / 1e18);
// 1) ETH -> USDC
let usdc = await pub.readContract({ address: dep.usdc, abi: ERC, functionName: 'balanceOf', args: [acct.address] });
if (usdc < 3_000_000n) {
  console.log('swap 0.0021 ETH -> USDC (min 2.95)');
  await mined(await w.writeContract({ address: '0x2626664c2603336E57B271c5C0b26F421741e481', abi: UNI, functionName: 'exactInputSingle', value: 2_100_000_000_000_000n,
    args: [{ tokenIn: '0x4200000000000000000000000000000000000006', tokenOut: dep.usdc, fee: 500, recipient: acct.address, amountIn: 2_100_000_000_000_000n, amountOutMinimum: 2_950_000n, sqrtPriceLimitX96: 0n }] }));
  usdc = await pub.readContract({ address: dep.usdc, abi: ERC, functionName: 'balanceOf', args: [acct.address] });
}
console.log('USDC', Number(usdc) / 1e6);
// 2) allowlist
if (!(await pub.readContract({ address: dep.escrow, abi: ESC, functionName: 'hostAllowed', args: [acct.address] }))) {
  console.log('allowlist the test host'); await mined(await w.writeContract({ address: dep.escrow, abi: ESC, functionName: 'setHostAllowed', args: [acct.address, true] }));
}
// 3) server + game
const DATA = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'sjlive-'));
const srv = spawn(process.execPath, ['server.mjs'], { cwd: DIR, env: { ...process.env, CHAIN_ID: '8453', RPC_URL: RPC, STOCKJACK_KEY_FILE: path.join(os.homedir(), '.stockjack/mainnet.key'), PORT: String(PORT), DATA_DIR: DATA }, stdio: ['ignore', 'pipe', 'pipe'] });
let slog = ''; srv.stdout.on('data', d => slog += d); srv.stderr.on('data', d => slog += d);
process.on('exit', () => { try { srv.kill('SIGTERM'); } catch {} });
try {
  await until(() => /Stockjack on/.test(slog), 30000, 'boot');
  const BASE = 'http://localhost:' + PORT;
  const h = await new Promise((res, rej) => { const ws = new WebSocket(BASE.replace(/^http/, 'ws') + '/ws?role=phone&create=1&name=Sen'); const st = { ws, errs: [] }; ws.on('message', d => { const x = JSON.parse(d); if (x.t === 'state') st.last = x.s; if (x.t === 'hello') st.hello = x; if (x.t === 'error') { st.errs.push(x.err); console.log('  server says:', x.err); } if (x.t === 'fundPlan') st.plan = x; }); ws.on('open', () => res(st)); ws.on('error', rej); });
  await until(() => h.hello && h.last);
  const tx = o => h.ws.send(JSON.stringify(o));
  tx({ t: 'speed', ms: 400 }); tx({ t: 'fillBots', n: 3 }); await until(() => h.last.players.length === 3);
  tx({ t: 'host', stocks: ['TSLA', 'AAPL', 'AMZN'] }); await wait(300);
  tx({ t: 'host', gifts: 3, mode: 'custom', amounts: [1, 1, 1] }); await until(() => h.last.host.total === 3, 10000, 'total');
  tx({ t: 'start' }); await until(() => h.last.host.chain?.status === 'awaiting', 30000, 'awaiting');
  tx({ t: 'fundEligible', eligible: true }); await until(() => h.plan, 20000, 'plan');
  tx({ t: 'fundAddr', address: acct.address, eligible: true }); await until(() => h.last.host.chain?.status === 'ready', 30000, 'ready');
  const P = h.plan; console.log('plan', P.totalUsd, 'USD', P.gifts, 'gifts, calls', P.calls.length);
  await mined(await w.sendTransaction({ to: P.calls[0].to, data: P.calls[0].data }));
  const hp = await w.sendTransaction({ to: h.plan.calls[1].to, data: h.plan.calls[1].data, gas: BigInt(h.plan.calls[1].gas) });
  console.log('openPot sent'); await mined(hp); tx({ t: 'fundSent', tx: hp });
  await until(() => h.last.phase === 'play', 60000, 'play');
  console.log('funded pot', h.last.host.chain.potId);
  const f = () => { const s = h.last; if (s?.phase === 'play' && s.chooser === h.hello.pid && h.b !== s.events.at(-1)?.id) { h.b = s.events.at(-1)?.id; if (s.finalSwap) tx({ t: 'keep' }); else { const g = s.gifts.find(x => !x.open); if (g) tx({ t: 'unwrap', gift: g.id }); else tx({ t: 'keep' }); } } };
  h.ws.on('message', f); f();
  await until(() => h.last.phase === 'end', 180000, 'end');
  const mine = h.last.gifts.find(g => g.owner === h.hello.pid);
  console.log('host won', mine && mine.ticker, mine && mine.value);
  const c = await (await fetch(BASE + '/api/claim', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: h.hello.code, pid: h.hello.pid, key: h.hello.key, address: CLAIM_TO, eligible: true }) })).json();
  console.log('claim', JSON.stringify(c));
  await until(() => ['done', 'error'].includes(h.last.host.returned?.status) || !h.last.host.returned, 90000, 'returned').catch(() => {});
  console.log('returned', JSON.stringify(h.last.host.returned || null));
  console.log('room', h.hello.code, 'pot', h.last.host.chain.potId);
} catch (e) { console.log('FAIL', e.message); console.log(slog.split('\n').slice(-15).join('\n')); }
srv.kill('SIGTERM');
console.log('end ETH', Number(await pub.getBalance({ address: acct.address })) / 1e18, 'USDC', Number(await pub.readContract({ address: dep.usdc, abi: ERC, functionName: 'balanceOf', args: [acct.address] })) / 1e6);
process.exit(0);
