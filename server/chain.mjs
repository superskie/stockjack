// Stockjack on-chain glue (optional). The relayer wallet funds each room's pot in the escrow
// on game start and submits gasless claims signed by the oracle key (same key, testnet).
// Disabled (returns null) when CHAIN=off, or no deployment file / key. If the relayer has no
// ETH it stays dormant and re-checks every minute. Never throws into the game loop.
// Restart safe: funding and claim tx hashes are persisted by the caller (onUpdate(true) / onSent)
// and recoverFunding / claimStatus reconcile them with the chain after a restart.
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
  const funding = new WeakMap(); // room -> Promise<potId>
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const EV = n => ABI.find(x => x.type === 'event' && x.name === n);
  const STEP = BigInt(+env.LOG_STEP || 2000);
  /** Escrow logs for an event + indexed args, scanned in chunks from fromBlock (public RPCs cap ranges). */
  async function findLogs(name, args, fromBlock) {
    const latest = await pub.getBlockNumber();
    let a = fromBlock != null ? BigInt(Math.max(0, fromBlock - 2)) : (latest > 5000n ? latest - 5000n : 0n);
    for (let i = 0; a <= latest && i < 1000; a += STEP, i++) {
      const b = a + STEP - 1n > latest ? latest : a + STEP - 1n;
      const logs = await pub.getLogs({ address: dep.escrow, event: EV(name), args, fromBlock: a, toBlock: b });
      if (logs.length) return logs;
    }
    return [];
  }
  /** Receipt of a tx we sent earlier: waits while it is still pending, null if the node does not know it. */
  async function receiptOf(hash, timeout = 120_000) {
    try { return await pub.getTransactionReceipt({ hash }); } catch {}
    const tx = await pub.getTransaction({ hash }).catch(() => null);
    if (!tx) return null;
    return pub.waitForTransactionReceipt({ hash, timeout });
  }
  /** Wait until the relayer has no pending (unmined) txs, so nothing we sent before a restart is still in flight. */
  async function waitIdle(ms = 10 * 60_000) {
    const t = Date.now();
    while (Date.now() - t < ms) {
      const [l, p] = await Promise.all([pub.getTransactionCount({ address: account.address, blockTag: 'latest' }), pub.getTransactionCount({ address: account.address, blockTag: 'pending' })]);
      if (l >= p) return true;
      await sleep(2000);
    }
    return false;
  }
  function setFunded(room, potId, h, onUpdate) {
    room.host.chain.potId = Number(potId); room.host.chain.status = 'funded'; room.host.funded = true;
    if (h) { room.host.fundTx = h; room.host.chain.fundUrl = txUrl(h); if (room._fund) room._fund.tx = h; }
    log(`chain: room ${room.code} pot ${room.host.chain.potId} funded ${h || ''}`);
    onUpdate(true);
    return room.host.chain.potId;
  }

  // Open the pot. room._fund = {roomId, fromBlock, tx} is persisted (onUpdate(true) = write to disk now)
  // BEFORE openPot is sent and again right after, so a restart can find the pot instead of paying twice.
  async function openPot(room, onUpdate, roomId) {
    if (!ready) throw new Error('relayer has no ETH');
    const stocks = room.gifts.map(g => dep.stocks[g.ticker]?.address);
    if (stocks.some(a => !a)) throw new Error('unknown ticker in catalog');
    const perGift = BigInt(Math.round(room.host.perGift * 1e6));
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
    room._fund = { roomId, fromBlock: Number(await pub.getBlockNumber()), tx: null, at: Date.now() };
    onUpdate(true);
    // explicit gas: avoids estimating against a node that has not seen the mint yet
    const h = await send({ address: dep.escrow, abi: ABI, functionName: 'openPot', args: [roomId, stocks, perGift], gas: 250_000n + 180_000n * BigInt(stocks.length) });
    room._fund.tx = h; room.host.fundTx = h; room.host.chain.fundUrl = txUrl(h); onUpdate(true);
    const r = await mined(h);
    const ev = parseEventLogs({ abi: ABI, logs: r.logs, eventName: 'PotOpened' })[0];
    return setFunded(room, ev.args.potId, h, onUpdate);
  }
  function track(room, p, onUpdate) {
    p.catch(e => { log('chain: funding failed for ' + room.code + ': ' + (e.shortMessage || e.message)); if (room.host.chain) room.host.chain.status = 'error'; onUpdate(true); });
    funding.set(room, p);
    return p;
  }

  /** Fund a pot for this room (call right after game start). onUpdate(urgent) is called when state changes. */
  function fundRoom(room, onUpdate) {
    if (!ready) return false;
    if (room.gifts.some(g => !dep.stocks[g.ticker]?.address)) { log('chain: unknown ticker in catalog, skipping'); return false; }
    const roomId = keccak256(toHex(`stockjack:${room.code}:${room.seed}:${Date.now()}`));
    room.host.funded = false; room.host.fundTx = null; delete room._fund;
    room.host.chain = { ...info(), potId: null, status: 'funding' };
    track(room, openPot(room, onUpdate, roomId), onUpdate);
    return true;
  }

  /** After a restart: finish or repair funding of a room restored from disk without double funding.
   *  Looks for the PotOpened event of room._fund.roomId (and the openPot receipt). Only if the pot
   *  provably does not exist and the relayer has nothing in flight is openPot sent again, with the same roomId. */
  function recoverFunding(room, onUpdate) {
    const c = room.host?.chain;
    if (!c || typeof c !== 'object' || c.potId != null || funding.has(room)) return false;
    if (c.status === 'error' && !room._fund?.roomId) return false; // failed before openPot was ever sent
    c.status = 'funding';
    const f = room._fund;
    const p = (async () => {
      if (f?.roomId) {
        const find = async () => (await findLogs('PotOpened', { room: f.roomId }, f.fromBlock))[0];
        let ev = await find();
        if (!ev && f.tx) {
          const r = await receiptOf(f.tx).catch(() => null);
          if (r?.status === 'success') ev = parseEventLogs({ abi: ABI, logs: r.logs, eventName: 'PotOpened' })[0];
        }
        if (!ev) {
          if (!(await waitIdle())) throw new Error('relayer still has pending txs, not refunding');
          ev = await find();
        }
        if (ev) { log(`chain: recovered pot for ${room.code}`); return setFunded(room, ev.args.potId, ev.transactionHash, onUpdate); }
        log(`chain: no pot on chain for ${room.code}, opening it now`);
      }
      return openPot(room, onUpdate, f?.roomId || keccak256(toHex(`stockjack:${room.code}:${room.seed}:${Date.now()}`)));
    })();
    track(room, p, onUpdate);
    return true;
  }

  async function potOf(room) {
    if (room.host?.chain?.potId != null) return room.host.chain.potId;
    const p = funding.get(room);
    if (!p) throw new Error('This game was not funded on chain');
    try { return await Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 90_000))]); }
    catch { throw new Error('The pot is not funded yet. Try again in a minute.'); }
  }
  const symbolOf = t => dep.stocks[t]?.symbol || 't' + t;
  const doneFrom = (room, giftIdx, log_) => ({ status: 'done', tx: log_.transactionHash, url: txUrl(log_.transactionHash), to: log_.args.to, symbol: symbolOf(room.gifts[giftIdx].ticker), amount: formatUnits(log_.args.amount, 18) });

  /** Sign + submit a claim. onSent(hash, fromBlock) fires as soon as the tx is broadcast.
   *  Throws Error with a user-facing message (err.alreadyClaimed when the gift is claimed on chain). */
  async function claim(room, giftIdx, to, onSent) {
    const potId = await potOf(room);
    to = getAddress(to);
    const g = await pub.readContract({ address: dep.escrow, abi: ABI, functionName: 'getGift', args: [BigInt(potId), BigInt(giftIdx)] });
    if (g.claimed) { const e = new Error('Already claimed'); e.alreadyClaimed = true; throw e; }
    const sig = await account.signTypedData({
      domain: { name: 'Stockjack', version: '1', chainId, verifyingContract: dep.escrow },
      types: { Claim: [{ name: 'potId', type: 'uint256' }, { name: 'giftIdx', type: 'uint256' }, { name: 'to', type: 'address' }] },
      primaryType: 'Claim', message: { potId: BigInt(potId), giftIdx: BigInt(giftIdx), to },
    });
    const fromBlock = Number(await pub.getBlockNumber());
    const h = await send({ address: dep.escrow, abi: ABI, functionName: 'claim', args: [BigInt(potId), BigInt(giftIdx), to, sig] });
    onSent?.(h, fromBlock);
    const r = await mined(h);
    const ev = parseEventLogs({ abi: ABI, logs: r.logs, eventName: 'GiftClaimed' })[0];
    const ticker = room.gifts[giftIdx].ticker;
    return { tx: h, url: txUrl(h), to, potId, token: ev.args.token, symbol: symbolOf(ticker), amount: formatUnits(ev.args.amount, 18) };
  }

  /** Reconcile a persisted claim record {tx?, fromBlock?} with the chain.
   *  -> {status:'done', tx, url, to, symbol, amount} | {status:'none'} (not claimed, safe to retry) | {status:'pending'} */
  async function claimStatus(room, giftIdx, c = {}) {
    const potId = await potOf(room).catch(() => null);
    if (potId == null) return { status: c.tx ? 'pending' : 'none' };
    if (c.tx) {
      let r; try { r = await receiptOf(c.tx); } catch { return { status: 'pending' }; }
      const ev = r?.status === 'success' && parseEventLogs({ abi: ABI, logs: r.logs, eventName: 'GiftClaimed' })[0];
      if (ev) return doneFrom(room, giftIdx, ev);
    }
    const g = await pub.readContract({ address: dep.escrow, abi: ABI, functionName: 'getGift', args: [BigInt(potId), BigInt(giftIdx)] });
    if (!g.claimed) return { status: 'none' };
    const ev = (await findLogs('GiftClaimed', { potId: BigInt(potId), giftIdx: BigInt(giftIdx) }, c.fromBlock ?? room._fund?.fromBlock))[0];
    return ev ? doneFrom(room, giftIdx, ev) : { status: 'done', symbol: symbolOf(room.gifts[giftIdx].ticker), note: 'returned to host' };
  }

  log(`chain: ${dep.name} (${chainId}) escrow ${dep.escrow} relayer ${account.address}`);
  return {
    info, fundRoom, recoverFunding, claim, claimStatus, isReady: () => ready, address: account.address,
    isFunding: room => funding.has(room) || room.host?.chain?.potId != null,
    isAddress: a => typeof a === 'string' && isAddress(a, { strict: false }) && !/^0x0{40}$/i.test(a),
  };
}
