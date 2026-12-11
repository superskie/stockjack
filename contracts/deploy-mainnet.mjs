// Deploy the Stockjack MAINNET contract layer on Base (chain 8453): AeroStockRouter + StockjackEscrow v6.
// Real money. This script refuses to talk to a non-local RPC unless CONFIRM_MAINNET=1 is set.
//
//   forge build   (in contracts/)
//   Local fork rehearsal (writes contracts/fork-8453.json, never chain/):
//     anvil --fork-url https://mainnet.base.org --port 8571
//     RPC_URL=http://127.0.0.1:8571 STOCKJACK_KEY_FILE=<anvil test key file> HOSTS=0x... node contracts/deploy-mainnet.mjs
//   Estimate only (no tx sent):  DRY_RUN=1 RPC_URL=... node contracts/deploy-mainnet.mjs
//   Real deploy (writes chain/8453.json):
//     CONFIRM_MAINNET=1 RPC_URL=https://mainnet.base.org HOSTS=0xHost1,0xHost2 node contracts/deploy-mainnet.mjs
//   Escrow upgrade that keeps the deployed router (v6): add ROUTER=0x13ec78af5E133f0D893805b3A4Ab12605c8B3BB5
//     Only the escrow is deployed. The router is checked (code, usdc, aeroRouter, every stock's pool, a live quote),
//     never written to. The previous escrow of chain/8453.json moves to `legacyEscrows` (rooms funded on it keep
//     claiming there: every room stores its escrow address).
//
// Env: RPC_URL, STOCKJACK_KEY_FILE (default ~/.stockjack/mainnet.key, never printed), HOSTS (comma list of
// allowed host wallets), ORACLE (claim signer, default deployer), RELAYER (written to the json only, default
// deployer), OWNER (final owner of the deployed contracts, default deployer), MAX_POT (default 50e6), MAX_GIFT (default 20e6),
// ROUTER (reuse this AeroStockRouter instead of deploying one).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, http, getAddress, isAddress, encodeDeployData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RPC = process.env.RPC_URL || 'http://127.0.0.1:8571';
const LOCAL = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(RPC);
const DRY = !!process.env.DRY_RUN;
if (!LOCAL && !DRY && process.env.CONFIRM_MAINNET !== '1') { console.error('refusing: ' + RPC + ' is not a local RPC. Set CONFIRM_MAINNET=1 to deploy with real funds (or DRY_RUN=1 to only estimate).'); process.exit(1); }
const KEYF = process.env.STOCKJACK_KEY_FILE || path.join(os.homedir(), '.stockjack/mainnet.key');
let key = fs.readFileSync(KEYF, 'utf8').trim(); if (!key.startsWith('0x')) key = '0x' + key;
const account = privateKeyToAccount(key); key = null;
const cfg = JSON.parse(fs.readFileSync(path.join(HERE, 'mainnet-stocks.json'), 'utf8'));
const addrEnv = (n, d) => { const v = process.env[n]; if (!v) return d; if (!isAddress(v)) throw new Error(n + ' is not an address'); return getAddress(v); };
const ORACLE = addrEnv('ORACLE', account.address), RELAYER = addrEnv('RELAYER', account.address), OWNER = addrEnv('OWNER', account.address);
const HOSTS = (process.env.HOSTS || '').split(',').map(s => s.trim()).filter(Boolean).map(h => { if (!isAddress(h)) throw new Error('bad HOSTS entry ' + h); return getAddress(h); });
const MAX_POT = BigInt(process.env.MAX_POT || 50_000_000), MAX_GIFT = BigInt(process.env.MAX_GIFT || 20_000_000);
const ESCROW_VERSION = 6;
const REUSE = addrEnv('ROUTER', null); // keep this router, deploy only the escrow

const pub = createPublicClient({ transport: http(RPC) });
const chainId = await pub.getChainId();
if (chainId !== cfg.chainId) throw new Error('RPC is chain ' + chainId + ', expected ' + cfg.chainId + ' (Base mainnet or a fork of it)');
const chain = { id: chainId, name: 'Base', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const wallet = createWalletClient({ account, chain, transport: http(RPC) });
const art = name => { const j = JSON.parse(fs.readFileSync(path.join(HERE, 'out', name + '.sol', name + '.json'), 'utf8')); return { abi: j.abi, bytecode: j.bytecode.object }; };
const R = art('AeroStockRouter'), E = art('StockjackEscrow');
const POOL_ABI = [
  { type: 'function', name: 'token0', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'token1', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'tickSpacing', stateMutability: 'view', inputs: [], outputs: [{ type: 'int24' }] },
  { type: 'function', name: 'liquidity', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint128' }] },
  { type: 'function', name: 'factory', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
];
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

const bal = await pub.getBalance({ address: account.address });
const gasPrice = await pub.getGasPrice();
console.log('chain', chainId, LOCAL ? '(local fork)' : '(PUBLIC RPC)', 'deployer', account.address, 'balance wei', bal.toString());
console.log('oracle', ORACLE, 'relayer', RELAYER, 'owner', OWNER, 'hosts', HOSTS.length ? HOSTS.join(',') : '(none: nobody can open a pot until setHostAllowed)');

// preflight: every pool is the Aerodrome USDC/stock pool and has in-range liquidity (read-only)
for (const s of cfg.stocks) {
  const rd = fn => pub.readContract({ address: s.pool, abi: POOL_ABI, functionName: fn });
  const [t0, t1, ts, liq, fac] = await Promise.all(['token0', 'token1', 'tickSpacing', 'liquidity', 'factory'].map(rd));
  const ok = same(fac, cfg.aeroFactory) && ts === s.tickSpacing && ((same(t0, cfg.usdc) && same(t1, s.address)) || (same(t1, cfg.usdc) && same(t0, s.address)));
  if (!ok) throw new Error('pool check failed for ' + s.ticker);
  if (liq === 0n) throw new Error('pool for ' + s.ticker + ' has no in-range liquidity right now');
}
console.log('preflight ok:', cfg.stocks.length, 'pools match factory/tokens/tickSpacing and have liquidity');
// reused router: it must be the AeroStockRouter this config describes (read-only checks)
async function checkRouter(address) {
  if (((await pub.getCode({ address })) || '0x').length <= 2) throw new Error('ROUTER ' + address + ' has no code on this chain');
  const rd = (fn, args = []) => pub.readContract({ address, abi: R.abi, functionName: fn, args });
  const [u, ar, fac] = await Promise.all([rd('usdc'), rd('aeroRouter'), rd('factory')]);
  if (!same(u, cfg.usdc) || !same(ar, cfg.aeroRouter) || !same(fac, cfg.aeroFactory)) throw new Error('ROUTER ' + address + ' is not wired to this USDC / Aerodrome router / factory');
  for (const s of cfg.stocks) {
    const [pool, ts] = await rd('stockPool', [s.address]);
    if (!same(pool, s.pool) || ts !== s.tickSpacing) throw new Error('ROUTER has another pool for ' + s.ticker);
    if ((await rd('quote', [s.address, 1_000_000n])) === 0n) throw new Error('ROUTER gives a zero quote for ' + s.ticker);
  }
  console.log('reusing router', address, 'owner', await rd('owner'), ': usdc, aeroRouter, factory and all', cfg.stocks.length, 'stock pools match, quotes are live');
}
if (REUSE) await checkRouter(REUSE);

// estimated deploy gas (the two creations are estimated exactly, the setup txs from fork measurements)
const estR = REUSE ? 0n : await pub.estimateGas({ account: account.address, data: encodeDeployData({ abi: R.abi, bytecode: R.bytecode, args: [account.address, cfg.usdc, cfg.aeroRouter] }) });
const estE = await pub.estimateGas({ account: account.address, data: encodeDeployData({ abi: E.abi, bytecode: E.bytecode, args: [account.address, cfg.usdc, cfg.aeroRouter /* placeholder router */, ORACLE] }) });
const estSetup = (REUSE ? 0n : 75_000n * BigInt(cfg.stocks.length)) + 50_000n * 3n + 30_000n + 26_000n * BigInt(HOSTS.length) + (same(OWNER, account.address) ? 0n : 60_000n);
const estTotal = estR + estE + estSetup;
console.log('estimated gas: router', estR.toString(), 'escrow', estE.toString(), 'setup ~' + estSetup.toString(), 'total ~' + estTotal.toString(),
  '= ~' + (Number(estTotal * gasPrice) / 1e18).toFixed(8), 'ETH at gas price', gasPrice.toString(), 'wei (L2 execution only, L1 data fee not included)');
if (DRY) { console.log('DRY_RUN: nothing sent'); process.exit(0); }
if (bal < estTotal * gasPrice * 2n) throw new Error('deployer balance too low for 2x the estimated cost');

let nonce = await pub.getTransactionCount({ address: account.address, blockTag: 'pending' });
let gasUsed = 0n;
const wait = h => pub.waitForTransactionReceipt({ hash: h, timeout: 120_000 }).then(r => { if (r.status !== 'success') throw new Error('tx failed ' + h); gasUsed += r.gasUsed; return r; });
async function deploy(a, name, args) {
  const r = await wait(await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode, args, nonce: nonce++ }));
  console.log('deployed', name, r.contractAddress, 'gas', r.gasUsed.toString()); return { address: getAddress(r.contractAddress), block: r.blockNumber };
}
// simulate first (catches a revert before paying for it), then send and wait: one tx at a time
async function send(address, a, fn, args) {
  await pub.simulateContract({ account, address, abi: a.abi, functionName: fn, args });
  await wait(await wallet.writeContract({ address, abi: a.abi, functionName: fn, args, nonce: nonce++ }));
  console.log('  ', fn, JSON.stringify(args, (k, v) => typeof v === 'bigint' ? v.toString() : v));
}

const router = REUSE ? { address: REUSE, block: null } : await deploy(R, 'AeroStockRouter', [account.address, cfg.usdc, cfg.aeroRouter]);
const escrow = await deploy(E, 'StockjackEscrow', [account.address, cfg.usdc, router.address, ORACLE]);
if (!REUSE) for (const s of cfg.stocks) await send(router.address, R, 'setStock', [s.address, s.pool, s.tickSpacing]);
await send(escrow.address, E, 'setMaxPot', [MAX_POT]);
await send(escrow.address, E, 'setMaxGift', [MAX_GIFT]);
await send(escrow.address, E, 'setAllowlistOn', [true]);
if (HOSTS.length) await send(escrow.address, E, 'setHostsAllowed', [HOSTS, true]);
if (!same(OWNER, account.address)) { if (!REUSE) await send(router.address, R, 'setOwner', [OWNER]); await send(escrow.address, E, 'setOwner', [OWNER]); }

// read everything back from the chain before writing the file
const rdE = (fn, args = []) => pub.readContract({ address: escrow.address, abi: E.abi, functionName: fn, args });
const [ver, mp, mg, alOn, paused, orc, rtr, usdcOn, own] = await Promise.all(['VERSION', 'maxPot', 'maxGift', 'allowlistOn', 'openPaused', 'oracle', 'router', 'usdc', 'owner'].map(f => rdE(f)));
if (ver !== BigInt(ESCROW_VERSION) || mp !== MAX_POT || mg !== MAX_GIFT || !alOn || paused || !same(orc, ORACLE) || !same(rtr, router.address) || !same(usdcOn, cfg.usdc) || !same(own, OWNER)) throw new Error('escrow readback mismatch');
for (const h of HOSTS) if (!(await rdE('hostAllowed', [h]))) throw new Error('host not allowed after setup: ' + h);
const stocks = {};
for (const s of cfg.stocks) {
  const [pool, ts] = await pub.readContract({ address: router.address, abi: R.abi, functionName: 'stockPool', args: [s.address] });
  if (!same(pool, s.pool) || ts !== s.tickSpacing) throw new Error('router readback mismatch for ' + s.ticker);
  const q = await pub.readContract({ address: router.address, abi: R.abi, functionName: 'quote', args: [s.address, 1_000_000n] });
  if (q === 0n) throw new Error('zero quote for ' + s.ticker);
  console.log('  ', s.ticker, '$1 ->', q.toString(), 'raw (8 dec), implied price $' + (1e8 / Number(q)).toFixed(2));
  stocks[s.ticker] = { address: s.address, symbol: s.symbol, name: s.name, decimals: s.decimals, pool: s.pool, tickSpacing: s.tickSpacing };
}
// the deployment this one replaces (the real chain/8453.json, also in a fork rehearsal so the output looks the same)
let prev = null; try { prev = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'chain', chainId + '.json'), 'utf8')); } catch {}
const legacy = prev?.escrow && !same(prev.escrow, escrow.address)
  ? [...(prev.legacyEscrows || []), { address: prev.escrow, version: prev.escrowVersion, deployBlock: prev.escrowDeployBlock || prev.deployBlock, deployedAt: prev.escrowDeployedAt || prev.deployedAt }] : (prev?.legacyEscrows || []);
const keepRouter = REUSE && prev?.router && same(prev.router, REUSE);
const out = { chainId, name: 'Base', explorer: 'https://basescan.org', usdc: cfg.usdc, router: router.address, escrow: escrow.address, escrowVersion: ESCROW_VERSION,
  oracle: ORACLE, relayer: RELAYER, deployBlock: keepRouter ? prev.deployBlock : Number(router.block ?? escrow.block), stocks, deployedAt: keepRouter ? prev.deployedAt : new Date().toISOString(),
  ...(REUSE ? { escrowDeployBlock: Number(escrow.block), escrowDeployedAt: new Date().toISOString() } : {}),
  aeroRouter: cfg.aeroRouter, maxPot: MAX_POT.toString(), maxGift: MAX_GIFT.toString(), allowlistOn: true, hosts: HOSTS, owner: OWNER,
  ...(legacy.length ? { legacyEscrows: legacy } : {}),
  note: LOCAL ? 'LOCAL ANVIL FORK rehearsal. These addresses do not exist on Base mainnet.' : 'Base mainnet. Coinbase tokenized stocks (B20, 8 decimals) bought on Aerodrome Slipstream.' };
const file = LOCAL ? path.join(HERE, 'fork-' + chainId + '.json') : path.join(HERE, '..', 'chain', chainId + '.json');
if (!LOCAL) fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(out, null, 2) + '\n');
console.log('total gas used', gasUsed.toString(), '(estimated ~' + estTotal.toString() + ')');
console.log('wrote', path.relative(path.join(HERE, '..'), file), 'router', router.address, REUSE ? '(reused)' : '(new)', 'escrow', escrow.address, 'v' + ESCROW_VERSION);
