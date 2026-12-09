// Stockjack on-chain glue (optional). The relayer wallet funds each room's pot in the escrow
// on game start and submits gasless claims signed by the oracle key (same key, testnet).
// Disabled (returns null) when CHAIN=off, or no deployment file / key. If the relayer has no
// ETH it stays dormant and re-checks every minute. Never throws into the game loop.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPublicClient, createWalletClient, http, parseAbi, isAddress, getAddress, keccak256, toHex, parseEventLogs, formatUnits } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const ABI = parseAbi([
  'function mint(address to, uint256 amount)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function openPot(bytes32 room, address[] stocks, uint256 perGift) returns (uint256)',
  'function claim(uint256 potId, uint256 giftIdx, address to, bytes sig)',
  'function getGift(uint256 potId, uint256 i) view returns ((address token, uint256 amount, bool claimed))',
  'event PotOpened(uint256 indexed potId, bytes32 indexed room, address indexed host, uint256 perGift, uint256 gifts)',
  'event GiftClaimed(uint256 indexed potId, uint256 indexed giftIdx, address indexed to, address token, uint256 amount)',
]);

export async function initChain({ dir, log = console.log } = {}) {
  const env = process.env;
  if ((env.CHAIN || '').toLowerCase() === 'off') { log('chain: off (CHAIN=off)'); return null; }
  const chainId = +(env.CHAIN_ID || 84532);
  const rpc = env.RPC_URL || (chainId === 84532 ? 'https://sepolia.base.org' : 'http://127.0.0.1:8545');
  const depFile = path.join(dir, 'chain', chainId + '.json');
  const keyFile = env.STOCKJACK_KEY_FILE || path.join(os.homedir(), '.stockjack/relayer.key');
  let dep, key;
  try { dep = JSON.parse(fs.readFileSync(depFile, 'utf8')); } catch { log('chain: off (no ' + depFile + ')'); return null; }
  try { key = fs.readFileSync(keyFile, 'utf8').trim(); if (!key.startsWith('0x')) key = '0x' + key; } catch { log('chain: off (no key file)'); return null; }
  const account = privateKeyToAccount(key); key = null;
  const explorer = dep.explorer || (chainId === 84532 ? 'https://sepolia.basescan.org' : null);
  const chain = { id: chainId, name: dep.name, nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } };
  const pub = createPublicClient({ chain, transport: http(rpc, { retryCount: 2, timeout: 20_000 }) });
  const wallet = createWalletClient({ account, chain, transport: http(rpc, { retryCount: 1, timeout: 20_000 }) });
  try { const got = await pub.getChainId(); if (got !== chainId) { log(`chain: off (rpc chainId ${got} != ${chainId})`); return null; } }
  catch (e) { log('chain: off (rpc unreachable: ' + e.shortMessage + ')'); return null; }

  const txUrl = h => explorer ? `${explorer}/tx/${h}` : null;
  const info = () => ({ id: chainId, name: dep.name, escrow: dep.escrow, explorer });
  let ready = false;
  async function checkFunds() {
    try { const b = await pub.getBalance({ address: account.address }); const was = ready; ready = b > 0n; if (ready !== was) log(`chain: relayer ${account.address} balance ${formatUnits(b, 18)} ETH, ${ready ? 'ENABLED' : 'dormant (needs ETH)'}`); }
    catch (e) { log('chain: balance check failed ' + (e.shortMessage || e.message)); }
  }
  await checkFunds(); if (!ready) log('chain: dormant, relayer has 0 ETH');
  setInterval(checkFunds, 60_000).unref();

  // serialized sender with a local nonce so concurrent rooms/claims never collide
  let q = Promise.resolve(), nonce = null;
  function send(params) {
    const run = q.then(async () => {
      if (nonce == null) nonce = await pub.getTransactionCount({ address: account.address, blockTag: 'pending' });
      try { const h = await wallet.writeContract({ ...params, nonce }); nonce++; return h; }
      catch (e) { nonce = null; throw e; }
    });
    q = run.catch(() => {});
    return run;
  }
  const mined = async h => { const r = await pub.waitForTransactionReceipt({ hash: h, timeout: 120_000 }); if (r.status !== 'success') throw new Error('Transaction reverted'); return r; };

  let approved = false;
  const funding = new WeakMap(); // room -> Promise

  /** Fund a pot for this room (call right after game start). onUpdate() is called when state changes. */
  function fundRoom(room, onUpdate) {
    if (!ready) return false;
    const tickers = room.gifts.map(g => g.ticker);
    const stocks = tickers.map(t => dep.stocks[t]?.address);
    if (stocks.some(a => !a)) { log('chain: unknown ticker in catalog, skipping'); return false; }
    const perGift = BigInt(Math.round(room.host.perGift * 1e6));
    const roomId = keccak256(toHex(`stockjack:${room.code}:${room.seed}:${Date.now()}`));
    room.host.funded = false; room.host.fundTx = null;
    room.host.chain = { ...info(), potId: null, status: 'funding' };
    const p = (async () => {
      const need = perGift * BigInt(stocks.length);
      const bal = await pub.readContract({ address: dep.usdc, abi: ABI, functionName: 'balanceOf', args: [account.address] });
      const waits = [];
      if (bal < need) waits.push(await send({ address: dep.usdc, abi: ABI, functionName: 'mint', args: [account.address, need - bal + 1000n * 1_000_000n] }));
      if (!approved) {
        const al = await pub.readContract({ address: dep.usdc, abi: ABI, functionName: 'allowance', args: [account.address, dep.escrow] });
        if (al < 10n ** 30n) waits.push(await send({ address: dep.usdc, abi: ABI, functionName: 'approve', args: [dep.escrow, 2n ** 256n - 1n] }));
        approved = true;
      }
      for (const h of waits) await mined(h);
      // explicit gas: avoids estimating against a node that has not seen the mint yet
      const h = await send({ address: dep.escrow, abi: ABI, functionName: 'openPot', args: [roomId, stocks, perGift], gas: 250_000n + 180_000n * BigInt(stocks.length) });
      room.host.fundTx = h; room.host.chain.fundUrl = txUrl(h); onUpdate();
      const r = await mined(h);
      const ev = parseEventLogs({ abi: ABI, logs: r.logs, eventName: 'PotOpened' })[0];
      room.host.chain.potId = Number(ev.args.potId); room.host.chain.status = 'funded';
      room.host.funded = true;
      log(`chain: room ${room.code} pot ${room.host.chain.potId} funded ${h}`);
      onUpdate();
      return room.host.chain.potId;
    })();
    p.catch(e => { log('chain: funding failed for ' + room.code + ': ' + (e.shortMessage || e.message)); if (room.host.chain) room.host.chain.status = 'error'; onUpdate(); });
    funding.set(room, p);
    return true;
  }

  /** Sign + submit a claim. Throws Error with a user-facing message. */
  async function claim(room, giftIdx, to) {
    const p = funding.get(room);
    if (!p) throw new Error('This game was not funded on chain');
    let potId;
    try { potId = await Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 90_000))]); }
    catch { throw new Error('The pot is not funded yet. Try again in a minute.'); }
    to = getAddress(to);
    const sig = await account.signTypedData({
      domain: { name: 'Stockjack', version: '1', chainId, verifyingContract: dep.escrow },
      types: { Claim: [{ name: 'potId', type: 'uint256' }, { name: 'giftIdx', type: 'uint256' }, { name: 'to', type: 'address' }] },
      primaryType: 'Claim', message: { potId: BigInt(potId), giftIdx: BigInt(giftIdx), to },
    });
    const h = await send({ address: dep.escrow, abi: ABI, functionName: 'claim', args: [BigInt(potId), BigInt(giftIdx), to, sig] });
    const r = await mined(h);
    const ev = parseEventLogs({ abi: ABI, logs: r.logs, eventName: 'GiftClaimed' })[0];
    const ticker = room.gifts[giftIdx].ticker;
    return { tx: h, url: txUrl(h), to, potId, token: ev.args.token, symbol: dep.stocks[ticker]?.symbol || 't' + ticker, amount: formatUnits(ev.args.amount, 18) };
  }

  log(`chain: ${dep.name} (${chainId}) escrow ${dep.escrow} relayer ${account.address}`);
  return { info, fundRoom, claim, isReady: () => ready, isFunding: room => funding.has(room), address: account.address, isAddress: a => typeof a === 'string' && isAddress(a, { strict: false }) && !/^0x0{40}$/i.test(a) };
}
