// Deploy Stockjack testnet contracts and write app/chain/<chainId>.json (addresses only, no secrets).
// Usage (from app/): forge build in contracts/, then
//   RPC_URL=http://127.0.0.1:8545 node contracts/deploy.mjs
//   RPC_URL=https://sepolia.base.org node contracts/deploy.mjs
//   ESCROW_ONLY=1 RPC_URL=... node contracts/deploy.mjs   redeploy only the escrow, reuse USDC/router/stocks
//     from chain/<chainId>.json. The previous escrow is kept in `legacyEscrows` so rooms funded on it
//     can still claim (rooms store the escrow they were funded on).
// Key: read from STOCKJACK_KEY_FILE (default ~/.stockjack/relayer.key). The deployer is the
// owner, the USDC minter, the pot host (sponsor) and the claim oracle.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { STOCKS } from '../server/game.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RPC = process.env.RPC_URL || 'http://127.0.0.1:8545';
const KEYF = process.env.STOCKJACK_KEY_FILE || path.join(os.homedir(), '.stockjack/relayer.key');
let key = fs.readFileSync(KEYF, 'utf8').trim(); if (!key.startsWith('0x')) key = '0x' + key;
const account = privateKeyToAccount(key);
const pub = createPublicClient({ transport: http(RPC) });
const chainId = await pub.getChainId();
const chain = { id: chainId, name: 'chain' + chainId, nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const wallet = createWalletClient({ account, chain, transport: http(RPC) });
const art = (file, name) => { const j = JSON.parse(fs.readFileSync(path.join(HERE, 'out', file, name + '.json'), 'utf8')); return { abi: j.abi, bytecode: j.bytecode.object }; };

// Demo USD prices (testnet only, plausible not live).
const PRICES = { NVDA: 180, AAPL: 250, TSLA: 400, GOOGL: 300, AMZN: 230, META: 650, MSFT: 480, NFLX: 95, COIN: 270, AMD: 210, DIS: 112, NKE: 65 };
const LONG = { NVDA: 'NVIDIA' };
// v3: openPot(room, stocks, amounts, minOut) + checked transfers + oracle-signed host cancel
// v4: same openPot/claim/cancel ABI, plus owner guards (maxPot, maxGift, openPaused, host allowlist), all off by default
const ESCROW_VERSION = 6;

let nonce = await pub.getTransactionCount({ address: account.address, blockTag: 'pending' });
const wait = h => pub.waitForTransactionReceipt({ hash: h, timeout: 120_000 }).then(r => { if (r.status !== 'success') throw new Error('tx failed ' + h); return r; });
async function deploy(file, name, args) {
  const { abi, bytecode } = art(file, name);
  const hash = await wallet.deployContract({ abi, bytecode, args, nonce: nonce++ });
  const r = await wait(hash); console.log('deployed', name, name === 'TestStock' ? args[2] : '', r.contractAddress); return r.contractAddress;
}
async function call(address, file, name, fn, args) {
  const { abi } = art(file, name);
  return wallet.writeContract({ address, abi, functionName: fn, args, nonce: nonce++ });
}

console.log('chain', chainId, 'deployer', account.address, 'balance', await pub.getBalance({ address: account.address }));
const dir = path.join(HERE, '..', 'chain'); fs.mkdirSync(dir, { recursive: true });
if (process.env.ESCROW_ONLY) {
  const f = path.join(dir, chainId + '.json'), cur = JSON.parse(fs.readFileSync(f, 'utf8'));
  const { abi } = art('TestStockRouter.sol', 'TestStockRouter');
  for (const [t, s] of Object.entries(cur.stocks)) { const p = await pub.readContract({ address: cur.router, abi, functionName: 'priceOf', args: [s.address] }); if (p === 0n) throw new Error('router has no price for ' + t); }
  const escrow = await deploy('StockjackEscrow.sol', 'StockjackEscrow', [account.address, cur.usdc, cur.router, account.address]);
  const legacy = [...(cur.legacyEscrows || []), { address: cur.escrow, deployBlock: cur.escrowDeployBlock || cur.deployBlock, deployedAt: cur.escrowDeployedAt || cur.deployedAt, version: cur.escrowVersion || 2, openPot: (cur.escrowVersion || 2) >= 3 ? 'minOut' : 'perGift' }];
  const block = await pub.getBlockNumber();
  const out = { ...cur, escrow, escrowVersion: ESCROW_VERSION, escrowDeployBlock: Number(block), escrowDeployedAt: new Date().toISOString(), legacyEscrows: legacy };
  fs.writeFileSync(f, JSON.stringify(out, null, 2) + '\n');
  console.log('wrote chain/' + chainId + '.json escrow', escrow, '(legacy', legacy.map(l => l.address).join(', ') + ')');
  process.exit(0);
}
const usdc = await deploy('Tokens.sol', 'TestUSDC', [account.address]);
const router = await deploy('TestStockRouter.sol', 'TestStockRouter', [account.address, usdc]);
const escrow = await deploy('StockjackEscrow.sol', 'StockjackEscrow', [account.address, usdc, router, account.address]);
const stocks = {};
for (const [t, s] of Object.entries(STOCKS)) {
  const name = `${LONG[t] || s.name} testnet stock (Stockjack)`, symbol = 't' + t;
  const addr = await deploy('Tokens.sol', 'TestStock', [account.address, name, symbol, t]);
  stocks[t] = { address: addr, symbol, name, price: PRICES[t] };
}
// configure: batch the setup txs, then wait for all
const pending = [];
for (const [t, s] of Object.entries(stocks)) {
  pending.push(await call(s.address, 'Tokens.sol', 'TestStock', 'setMinter', [router]));
  pending.push(await call(router, 'TestStockRouter.sol', 'TestStockRouter', 'setPrice', [s.address, BigInt(PRICES[t]) * 1_000_000n]));
}
for (const h of pending) await wait(h);
const block = await pub.getBlockNumber();
const out = { chainId, name: chainId === 84532 ? 'Base Sepolia' : chainId === 8453 ? 'Base' : 'Local testnet',
  explorer: chainId === 84532 ? 'https://sepolia.basescan.org' : null, usdc, router, escrow, escrowVersion: ESCROW_VERSION, oracle: account.address, relayer: account.address,
  stocks, deployBlock: Number(block), deployedAt: new Date().toISOString(), note: 'Testnet mocks. tSTOCK tokens are not Coinbase tokenized stocks and have no value.' };
fs.writeFileSync(path.join(dir, chainId + '.json'), JSON.stringify(out, null, 2) + '\n');
console.log('wrote chain/' + chainId + '.json escrow', escrow);
