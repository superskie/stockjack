// scripts/refund-pot.mjs on a LOCAL anvil fork of Base mainnet: a pot with gifts nobody claimed is returned to Pot.host.
//   ~/.foundry/bin/anvil --fork-url https://mainnet.base.org --port 8572 &
//   (cd contracts && forge build)
//   node test-refund-pot.mjs                 # FORK_RPC=http://127.0.0.1:8572
// Deploys AeroStockRouter + StockjackEscrow on the fork with throwaway keys (never ~/.stockjack), the host opens a real
// 3 x $1 pot (real B20 swaps), one gift is claimed by a player, then the script refunds the other two.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, http, parseAbi, parseEventLogs, keccak256, encodeAbiParameters, toHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const RPC = process.env.FORK_RPC || 'http://127.0.0.1:8572';
if (!/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(RPC)) { console.log('FORK_RPC must be a local anvil fork'); process.exit(2); }
let fails = 0; const check = (ok, msg) => { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) fails++; };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sjr-'));
const chain = { id: 8453, name: 'Base fork', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC) });
const rpc = (method, params) => pub.request({ method, params });
check((await pub.getChainId()) === 8453, 'anvil fork reports chain id 8453');
const ABI = parseAbi(['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)', 'function setStock(address stock, address pool, int24 tickSpacing)',
  'function openPot(bytes32 room, address[] stocks, uint256[] amounts, uint256[] minOut) returns (uint256)', 'function claim(uint256 potId, uint256 giftIdx, address to, bytes sig)',
  'function getGifts(uint256) view returns ((address token, uint256 amount, bool claimed)[])', 'event PotOpened(uint256 indexed potId, bytes32 indexed room, address indexed host, uint256 total, uint256 gifts)']);
const newAcct = async (eth = '0x56BC75E2D63100000') => { const k = generatePrivateKey(), a = privateKeyToAccount(k); await rpc('anvil_setBalance', [a.address, eth]); return { k, a, w: createWalletClient({ account: a, chain, transport: http(RPC) }) }; };
const mined = async h => { const r = await pub.waitForTransactionReceipt({ hash: h }); if (r.status !== 'success') throw new Error('reverted ' + h); return r; };
const bal = (t, who) => pub.readContract({ address: t, abi: ABI, functionName: 'balanceOf', args: [who] });

// TEST_KEY_FILE (+ CHAIN_FILE, default contracts/fork-8453.json): use the deployment contracts/deploy-mainnet.mjs made on this fork
const host = await newAcct(), stranger = await newAcct();
const MS = JSON.parse(fs.readFileSync(path.join(DIR, 'contracts/mainnet-stocks.json'), 'utf8'));
const S = ['AAPL', 'TSLA', 'AMZN'].map(t => MS.stocks.find(s => s.ticker === t));
let relayer, escrow;
if (process.env.TEST_KEY_FILE) {
  let k = fs.readFileSync(process.env.TEST_KEY_FILE, 'utf8').trim(); if (!k.startsWith('0x')) k = '0x' + k;
  const a = privateKeyToAccount(k); await rpc('anvil_setBalance', [a.address, '0x56BC75E2D63100000']);
  relayer = { k, a, w: createWalletClient({ account: a, chain, transport: http(RPC) }) };
  const d = JSON.parse(fs.readFileSync(process.env.CHAIN_FILE || path.join(DIR, 'contracts/fork-8453.json'), 'utf8'));
  escrow = d.escrow;
  const OWN = parseAbi(['function owner() view returns (address)', 'function setHostAllowed(address,bool)']);
  const oa = await pub.readContract({ address: escrow, abi: OWN, functionName: 'owner' });
  await rpc('anvil_setBalance', [oa, '0x56BC75E2D63100000']); await rpc('anvil_impersonateAccount', [oa]);
  await mined(await createWalletClient({ account: oa, chain, transport: http(RPC) }).writeContract({ address: escrow, abi: OWN, functionName: 'setHostAllowed', args: [host.a.address, true] }));
  console.log('deployment (reused): escrow ' + escrow);
} else {
  relayer = await newAcct(); const owner = await newAcct();
  const art = n => { const j = JSON.parse(fs.readFileSync(path.join(DIR, `contracts/out/${n}.sol/${n}.json`), 'utf8')); return { abi: j.abi, bytecode: j.bytecode.object }; };
  const deploy = async (n, args) => (await mined(await owner.w.deployContract({ ...art(n), args }))).contractAddress;
  const router = await deploy('AeroStockRouter', [owner.a.address, MS.usdc, MS.aeroRouter]);
  for (const s of S) await mined(await owner.w.writeContract({ address: router, abi: ABI, functionName: 'setStock', args: [s.address, s.pool, s.tickSpacing] }));
  escrow = await deploy('StockjackEscrow', [owner.a.address, MS.usdc, router, relayer.a.address]);
}
const keyFile = path.join(TMP, 'relayer.key'); fs.writeFileSync(keyFile, relayer.k, { mode: 0o600 });
const strangerKey = path.join(TMP, 'stranger.key'); fs.writeFileSync(strangerKey, stranger.k, { mode: 0o600 });
await rpc('anvil_setStorageAt', [MS.usdc, keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [host.a.address, 9n])), toHex(10_000_000n, { size: 32 })]);
await mined(await host.w.writeContract({ address: MS.usdc, abi: ABI, functionName: 'approve', args: [escrow, 3_000_000n] }));
const r0 = await mined(await host.w.writeContract({ address: escrow, abi: ABI, functionName: 'openPot', args: [keccak256(toHex('refund-test')), S.map(s => s.address), [1_000_000n, 1_000_000n, 1_000_000n], [1n, 1n, 1n]], gas: 2_000_000n }));
const potId = parseEventLogs({ abi: ABI, logs: r0.logs, eventName: 'PotOpened' })[0].args.potId;
// a player claims gift 1 (like pot 1 on mainnet: 3 gifts, 1 claimed, 2 left)
const player = privateKeyToAccount(generatePrivateKey()).address;
const sig = await relayer.a.signTypedData({ domain: { name: 'Stockjack', version: '1', chainId: 8453, verifyingContract: escrow },
  types: { Claim: [{ name: 'potId', type: 'uint256' }, { name: 'giftIdx', type: 'uint256' }, { name: 'to', type: 'address' }] }, primaryType: 'Claim', message: { potId, giftIdx: 1n, to: player } });
await mined(await relayer.w.writeContract({ address: escrow, abi: ABI, functionName: 'claim', args: [potId, 1n, player, sig] }));
const gs = await pub.readContract({ address: escrow, abi: ABI, functionName: 'getGifts', args: [potId] });
check(gs.length === 3 && gs[1].claimed && !gs[0].claimed && !gs[2].claimed, `fork pot ${potId} on ${escrow}: 3 gifts, 1 claimed by a player, 2 left in the escrow`);

const run = (args, env = {}) => { const r = spawnSync(process.execPath, ['scripts/refund-pot.mjs', ...args], { cwd: DIR, encoding: 'utf8', env: { ...process.env, CHAIN_ID: '8453', RPC_URL: RPC, STOCKJACK_KEY_FILE: keyFile, CONFIRM_MAINNET: '', ...env } }); return { code: r.status, out: (r.stdout || '') + (r.stderr || '') }; };
const state = async () => ({ n: await pub.getTransactionCount({ address: relayer.a.address }), left: (await pub.readContract({ address: escrow, abi: ABI, functionName: 'getGifts', args: [potId] })).filter(g => !g.claimed).length, b: await Promise.all(S.map(s => bal(s.address, host.a.address))) });
const s0 = await state(), e0 = [await bal(S[0].address, escrow), await bal(S[2].address, escrow)];
check(s0.left === 2 && s0.b.every(b => b === 0n), 'before: host holds none of the stock');

let r = run([escrow, String(potId)]);
let s1 = await state();
check(r.code === 0 && /DRY RUN/.test(r.out) && /dry run ok: 2 gift\(s\) would go back/.test(r.out) && s1.n === s0.n && s1.left === 2, 'default is a dry run: lists 2 gifts, simulation ok, relayer sent 0 transactions');
r = run([escrow, String(potId), '--dry-run']); s1 = await state();
check(r.code === 0 && /Nothing sent/.test(r.out) && s1.n === s0.n && s1.left === 2, '--dry-run sends nothing');
check(!r.out.includes(relayer.k) && !r.out.includes(relayer.k.slice(2)), 'output never contains the key');
r = run([escrow, String(potId), '--send'], { STOCKJACK_KEY_FILE: strangerKey }); s1 = await state();
check(r.code === 1 && /not the oracle of that pot/.test(r.out) && s1.left === 2, 'a key that is not the pot oracle is refused before anything is sent');
r = run([escrow, String(potId), '--send'], { RPC_URL: 'http://192.0.2.1:8545' }); s1 = await state();
check(r.code === 1 && /not a local RPC\. Set CONFIRM_MAINNET=1/.test(r.out) && s1.left === 2, '--send to a non-local RPC refused without CONFIRM_MAINNET=1');
r = run([escrow, '999999']);
check(r.code === 1 && /does not exist/.test(r.out), 'unknown pot refused');
r = run([escrow, String(potId), '--yolo']);
check(r.code === 1 && /usage/.test(r.out), 'unknown flag refused');

r = run([escrow, String(potId), '--send']); s1 = await state();
check(r.code === 0 && /done: 2 gift\(s\) returned/.test(r.out) && s1.left === 0 && s1.n === s0.n + 2, '--send: 2 claims sent by the relayer, pot fully claimed\n' + r.out.split('\n').filter(l => /gift \d: (sent|mined)|done:/.test(l)).join('\n'));
check(s1.b[0] === gs[0].amount && s1.b[2] === gs[2].amount && s1.b[1] === 0n && (await bal(S[1].address, player)) === gs[1].amount, `host got exactly gifts 0 and 2 back (${s1.b[0]} raw AAPLc, ${s1.b[2]} raw AMZNc), the player keeps gift 1`);
check(e0[0] - (await bal(S[0].address, escrow)) === gs[0].amount && e0[1] - (await bal(S[2].address, escrow)) === gs[2].amount, 'escrow holds nothing of that pot any more (its balances dropped by exactly the two gifts)');
r = run([escrow, String(potId), '--send']); const s2 = await state();
check(r.code === 0 && /nothing to refund/.test(r.out) && s2.n === s1.n, 'second run: nothing to refund, no transaction');
console.log(fails ? `\n${fails} FAILED` : '\nALL PASS (refund-pot.mjs on a local Base fork)');
process.exit(fails ? 1 : 0);
