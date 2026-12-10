// Stockjack on-chain glue (optional). Two ways a pot gets funded:
//  - HOST funds it (default): the server plans the pot (escrow-ordered stocks + amounts + minOut),
//    sends the host's wallet test USDC (+ a tiny ETH drip for gas, capped), the host's wallet calls
//    approve + openPot itself, and the server verifies the PotOpened event against the plan.
//    Pot.host = the host's address, so leftovers and the 14-day reclaim go to the host.
//  - SPONSORED demo pot (fallback): the relayer mints test USDC and opens the pot itself.
// Claims are gasless: the oracle (same key as the relayer on testnet) signs, the relayer submits.
// Gift ids in the UI are NOT escrow indexes: room._plan.perm[escrowIdx] = giftId is a secret random
// permutation (persisted with the room, never in client state before the game ends).
// Disabled (returns null) when CHAIN=off, or no deployment file / key. If the relayer has no
// ETH it stays dormant and re-checks every minute. Never throws into the game loop.
// Restart safe: funding and claim tx hashes are persisted by the caller (onUpdate(true) / onSent)
// and recoverFunding / claimStatus reconcile them with the chain after a restart.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createPublicClient, createWalletClient, http, parseAbi, isAddress, getAddress, keccak256, toHex, parseEventLogs, formatUnits, encodeFunctionData, parseEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const ABI = parseAbi([
  'function mint(address to, uint256 amount)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function quote(address stock, uint256 usdcIn) view returns (uint256)',
  'function openPot(bytes32 room, address[] stocks, uint256[] amounts, uint256[] minOut) returns (uint256)',
  'function claim(uint256 potId, uint256 giftIdx, address to, bytes sig)',
  'function cancel(uint256 potId, bytes sig)',
  'function cancelled(uint256 potId) view returns (bool)',
  'function claimedCount(uint256 potId) view returns (uint256)',
  'function getGift(uint256 potId, uint256 i) view returns ((address token, uint256 amount, bool claimed))',
  'function getGifts(uint256 potId) view returns ((address token, uint256 amount, bool claimed)[])',
  'function getPot(uint256 potId) view returns ((address host, address oracle, bytes32 room, uint64 createdAt, uint256 total))',
  'event PotOpened(uint256 indexed potId, bytes32 indexed room, address indexed host, uint256 total, uint256 gifts)',
  'event GiftClaimed(uint256 indexed potId, uint256 indexed giftIdx, address indexed to, address token, uint256 amount)',
  'event PotCancelled(uint256 indexed potId, address indexed host)',
]);
const SLIPPAGE_BPS = 100n; // minOut = router quote - 1%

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
  const v3 = (dep.escrowVersion || 0) >= 3;
  if (!v3) log('chain: WARNING escrow ' + dep.escrow + ' is not v3 (no minOut / cancel), new pots cannot open. Redeploy: ESCROW_ONLY=1 node contracts/deploy.mjs');

  // Every room remembers the escrow it was funded on (host.chain.escrow): rooms from an older
  // deployment keep claiming there (same claim ABI), only new pots open on dep.escrow.
  const escrowOf = room => (room.host?.chain && typeof room.host.chain === 'object' && room.host.chain.escrow) || dep.escrow;
  const domain = escrow => ({ name: 'Stockjack', version: '1', chainId, verifyingContract: escrow });
  const signClaim = (escrow, potId, giftIdx, to) => account.signTypedData({
    domain: domain(escrow),
    types: { Claim: [{ name: 'potId', type: 'uint256' }, { name: 'giftIdx', type: 'uint256' }, { name: 'to', type: 'address' }] },
    primaryType: 'Claim', message: { potId: BigInt(potId), giftIdx: BigInt(giftIdx), to },
  });
  const signCancel = (escrow, potId) => account.signTypedData({
    domain: domain(escrow), types: { Cancel: [{ name: 'potId', type: 'uint256' }] }, primaryType: 'Cancel', message: { potId: BigInt(potId) },
  });
  const txUrl = h => explorer ? `${explorer}/tx/${h}` : null;
  const addrUrl = a => explorer ? `${explorer}/address/${a}` : null;
  const info = () => ({ id: chainId, name: dep.name, escrow: dep.escrow, explorer });
  /** Escrow index of a UI gift id (identity for rooms planned before the permutation existed). */
  const escIdx = (room, giftId) => { const p = room._plan?.perm; if (!p) return giftId; const i = p.indexOf(giftId); if (i < 0) throw new Error('gift not in plan'); return i; };
  const giftOfIdx = (room, i) => room._plan?.perm ? room._plan.perm[i] : i;
  let ready = false;
  async function checkFunds() {
    try { const b = await pub.getBalance({ address: account.address }); const was = ready; ready = b > 0n; if (ready !== was) log(`chain: relayer ${account.address} balance ${formatUnits(b, 18)} ETH, ${ready ? 'ENABLED' : 'dormant (needs ETH)'}`); }
    catch (e) { log('chain: balance check failed ' + (e.shortMessage || e.message)); }
  }
  await checkFunds(); if (!ready) log('chain: dormant, relayer has 0 ETH');
  setInterval(checkFunds, 60_000).unref();

  // serialized sender with a local nonce so concurrent rooms/claims/drips never collide
  let q = Promise.resolve(), nonce = null;
  function send(params) {
    const run = q.then(async () => {
      // one retry on a nonce clash (another process using the same relayer key, e.g. a test server)
      for (let k = 0; ; k++) {
        if (nonce == null) nonce = await pub.getTransactionCount({ address: account.address, blockTag: 'pending' });
        try { const h = params.abi ? await wallet.writeContract({ ...params, nonce }) : await wallet.sendTransaction({ ...params, nonce }); nonce++; return h; }
        catch (e) { nonce = null; if (k < 1 && /nonce/i.test(String(e.details || e.shortMessage || e.message))) continue; throw e; }
      }
    });
    q = run.catch(() => {});
    return run;
  }
  const mined = async h => { const r = await pub.waitForTransactionReceipt({ hash: h, timeout: 120_000 }); if (r.status !== 'success') throw new Error('Transaction reverted'); return r; };

  let approved = false;
  const funding = new WeakMap(); // room -> Promise<potId>
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const EV = n => ABI.find(x => x.type === 'event' && x.name === n);
  const STEP = BigInt(+env.LOG_STEP || 200); // sepolia.base.org caps eth_getLogs at 200 blocks
  /** Escrow logs for an event + indexed args, scanned in chunks from fromBlock (public RPCs cap ranges). */
  async function findLogs(name, args, fromBlock, address = dep.escrow) {
    const latest = await pub.getBlockNumber();
    let a = fromBlock != null ? BigInt(Math.max(0, fromBlock - 2)) : (latest > 5000n ? latest - 5000n : 0n);
    for (let i = 0; a <= latest && i < 1000; a += STEP, i++) {
      const b = a + STEP - 1n > latest ? latest : a + STEP - 1n;
      const logs = await pub.getLogs({ address, event: EV(name), args, fromBlock: a, toBlock: b });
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
    room.host.chain.potId = Number(potId); room.host.chain.status = 'funded'; room.host.funded = true; delete room.host.chain.err;
    if (h) { room.host.fundTx = h; room.host.chain.fundUrl = txUrl(h); if (room._fund) room._fund.tx = h; }
    log(`chain: room ${room.code} pot ${room.host.chain.potId} funded by ${room.host.chain.fundedBy || 'sponsor'} ${room.host.chain.hostAddr || account.address} ${h || ''}`);
    onUpdate(true);
    return room.host.chain.potId;
  }

  /* ------------------------------ plan ------------------------------ */
  /** Plan the pot for a room about to start. `gifts` = [{ticker, value}] by UI gift id (from a dry-run start).
   *  Stores room._plan = {roomId, escrow, perm, gifts, stocks, amounts, minOut, total} (server side only). */
  async function plan(room, gifts) {
    if (!v3) throw new Error('The escrow needs an upgrade. Use a demo pot or try later.');
    if (gifts.some(g => !dep.stocks[g.ticker]?.address)) throw new Error('unknown ticker in catalog');
    // secret random permutation: perm[escrowIdx] = giftId
    const perm = gifts.map((_, i) => i);
    for (let i = perm.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [perm[i], perm[j]] = [perm[j], perm[i]]; }
    const stocks = perm.map(id => getAddress(dep.stocks[gifts[id].ticker].address));
    const amounts = perm.map(id => BigInt(Math.round(gifts[id].value * 100)) * 10_000n);
    if (amounts.some(a => a <= 0n)) throw new Error('gift amount must be > 0');
    const quotes = await Promise.all(stocks.map((s, i) => pub.readContract({ address: dep.router, abi: ABI, functionName: 'quote', args: [s, amounts[i]] })));
    const minOut = quotes.map(x => x * (10_000n - SLIPPAGE_BPS) / 10_000n);
    const total = amounts.reduce((a, b) => a + b, 0n);
    const roomId = keccak256(toHex(`stockjack:${room.code}:${room.seed}:${crypto.randomBytes(16).toString('hex')}`));
    room._plan = { roomId, escrow: dep.escrow, perm, gifts: gifts.map(g => ({ ticker: g.ticker, value: g.value })), stocks, amounts: amounts.map(String), minOut: minOut.map(String), total: String(total), at: Date.now() };
    return room._plan;
  }
  const big = a => a.map(BigInt);
  /** What the host's wallet must send: approve(escrow, total) then openPot(...) in escrow order. */
  function hostCalls(room) {
    const p = room._plan;
    const approve = encodeFunctionData({ abi: ABI, functionName: 'approve', args: [p.escrow, BigInt(p.total)] });
    const open = encodeFunctionData({ abi: ABI, functionName: 'openPot', args: [p.roomId, p.stocks, big(p.amounts), big(p.minOut)] });
    return {
      chainId, chainHex: '0x' + chainId.toString(16), chainName: dep.name, rpc: chainId === 84532 ? 'https://sepolia.base.org' : rpc, explorer,
      escrow: p.escrow, usdc: dep.usdc, roomId: p.roomId, total: p.total, totalUsd: Number(BigInt(p.total)) / 1e6, gifts: p.stocks.length,
      calls: [{ to: dep.usdc, data: approve, value: '0x0' }, { to: p.escrow, data: open, value: '0x0', gas: '0x' + (300_000 + 220_000 * p.stocks.length).toString(16) }],
    };
  }

  /* ---------------- host funding: test USDC + capped gas drip, then watch PotOpened ---------------- */
  const DRIP_MIN = parseEther(env.DRIP_MIN_ETH || '0.0003');      // drip only below this balance
  const DRIP_AMT = parseEther(env.DRIP_ETH || '0.0003');          // one drip
  const DRIP_DAY = parseEther(env.DRIP_ADDR_DAY_ETH || '0.0005'); // per address per day
  const DRIP_HOUR = +(env.DRIP_PER_HOUR || 12);                   // drips per hour, all addresses
  const drips = []; // [{at, to, wei}]
  function dripAllowed(to) {
    const now = Date.now();
    while (drips.length && now - drips[0].at > 864e5) drips.shift();
    if (drips.filter(d => now - d.at < 3600e3).length >= DRIP_HOUR) return 'Too many new wallets this hour. Use a demo pot or try later.';
    const day = drips.filter(d => d.to === to).reduce((a, d) => a + d.wei, 0n);
    if (day + DRIP_AMT > DRIP_DAY) return 'This wallet already got test gas today. Top it up or use a demo pot.';
    return null;
  }
  /** Give the host's address what it needs to open the pot: test USDC (owner mint) and, if it is low
   *  on ETH, one small capped gas drip. Waits until mined. Throws with a user-facing message. */
  async function prepareHost(room, address, onUpdate) {
    if (!ready) throw new Error('The testnet relayer is resting. Use a demo pot.');
    if (!room._plan) throw new Error('No pot planned');
    const to = getAddress(address), need = BigInt(room._plan.total);
    room.host.chain.status = 'preparing'; room.host.chain.fundedBy = 'host'; room.host.chain.hostAddr = to; room.host.chain.hostUrl = addrUrl(to); delete room.host.chain.err; onUpdate(true);
    const [usd, eth] = await Promise.all([
      pub.readContract({ address: dep.usdc, abi: ABI, functionName: 'balanceOf', args: [to] }),
      pub.getBalance({ address: to }),
    ]);
    const waits = [], did = {};
    if (usd < need) { waits.push(await send({ address: dep.usdc, abi: ABI, functionName: 'mint', args: [to, need - usd] })); did.usdc = formatUnits(need - usd, 6); }
    if (eth < DRIP_MIN) {
      const why = dripAllowed(to);
      if (why) { if (eth === 0n) throw new Error(why); }
      else { drips.push({ at: Date.now(), to, wei: DRIP_AMT }); waits.push(await send({ to, value: DRIP_AMT })); did.eth = formatUnits(DRIP_AMT, 18); }
    }
    for (const h of waits) await mined(h);
    room._plan.prepTx = waits; room._plan.fromBlock = Number(await pub.getBlockNumber()) - 2;
    room.host.chain.status = 'ready'; onUpdate(true);
    log(`chain: room ${room.code} host ${to} ready (usdc ${did.usdc || 'had it'}, eth ${did.eth || 'had it'}) ${waits.join(' ')}`);
    return { to, ...did, txs: waits.map(txUrl) };
  }

  /** Check a PotOpened log against the plan: host, room, total, token order, amounts >= minOut. */
  async function verifyPot(room, ev, escrow = escrowOf(room)) {
    const p = room._plan, a = ev.args;
    if (a.room !== p.roomId) return 'wrong room';
    if (room.host.chain.hostAddr && a.host.toLowerCase() !== room.host.chain.hostAddr.toLowerCase()) return 'opened by another address ' + a.host;
    if (a.total !== BigInt(p.total) || Number(a.gifts) !== p.stocks.length) return 'amounts do not match the plan';
    const gs = await pub.readContract({ address: escrow, abi: ABI, functionName: 'getGifts', args: [a.potId] });
    for (let i = 0; i < gs.length; i++) {
      if (gs[i].token.toLowerCase() !== p.stocks[i].toLowerCase()) return 'stocks do not match the plan';
      if (gs[i].amount < BigInt(p.minOut[i])) return 'gift ' + i + ' below minOut';
    }
    return null;
  }
  /** Host flow: poll for the host's PotOpened(room) and verify it. Resolves potId, rejects on timeout /
   *  cancel. room._plan.tx (if the client reported it) is checked first for a quick revert signal. */
  function watchHost(room, onUpdate, { timeoutMs = 30 * 60e3, everyMs = +(env.FUND_POLL_MS || 2500) } = {}) {
    if (funding.has(room)) return funding.get(room);
    const p = (async () => {
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        const c = room.host.chain;
        if (typeof c !== 'object' || !room._plan || !['ready', 'confirming'].includes(c.status)) throw Object.assign(new Error('funding stopped'), { quiet: true });
        try {
          const evs = await findLogs('PotOpened', { room: room._plan.roomId }, room._plan.fromBlock, room._plan.escrow);
          for (const ev of evs) {
            const bad = await verifyPot(room, ev, room._plan.escrow);
            if (bad) { log(`chain: room ${room.code} pot ${ev.args.potId} rejected: ${bad}`); c.err = 'That pot does not match this game (' + bad + ')'; onUpdate(true); continue; }
            room._fund = { roomId: room._plan.roomId, fromBlock: room._plan.fromBlock, tx: ev.transactionHash, at: Date.now() };
            return setFunded(room, ev.args.potId, ev.transactionHash, onUpdate);
          }
          if (room._plan.tx) {
            const r = await pub.getTransactionReceipt({ hash: room._plan.tx }).catch(() => null);
            if (r && r.status !== 'success') { room._plan.tx = null; c.status = 'ready'; c.err = 'The wallet transaction failed. Try again.'; onUpdate(true); }
          }
        } catch (e) { log('chain: watch error ' + (e.shortMessage || e.message) + (e.details ? ' (' + String(e.details).slice(0, 160) + ')' : '')); }
        await sleep(everyMs);
      }
      throw new Error('Funding timed out. Try again.');
    })();
    funding.set(room, p);
    p.catch(e => {
      if (funding.get(room) === p) funding.delete(room);
      if (!e.quiet) { log('chain: host funding failed for ' + room.code + ': ' + e.message); if (typeof room.host.chain === 'object' && room.host.chain.potId == null) { room.host.chain.status = 'awaiting'; room.host.chain.err = e.message; } onUpdate(true); }
    });
    return p;
  }
  /** Host cancelled funding: forget the plan watcher. */
  function stopWatch(room) { if (room.host?.chain?.potId == null) funding.delete(room); }

  /* ---------------- sponsored demo pot (relayer funds it) ---------------- */
  // room._fund = {roomId, fromBlock, tx} is persisted (onUpdate(true) = write to disk now)
  // BEFORE openPot is sent and again right after, so a restart can find the pot instead of paying twice.
  async function openPot(room, onUpdate) {
    if (!ready) throw new Error('relayer has no ETH');
    const p = room._plan; if (!p) throw new Error('no plan');
    if (p.escrow.toLowerCase() !== dep.escrow.toLowerCase()) throw new Error('this room was planned on an older escrow ' + p.escrow + ', start a new game');
    const need = BigInt(p.total);
    const bal = await pub.readContract({ address: dep.usdc, abi: ABI, functionName: 'balanceOf', args: [account.address] });
    const waits = [];
    if (bal < need) waits.push(await send({ address: dep.usdc, abi: ABI, functionName: 'mint', args: [account.address, need - bal + 1000n * 1_000_000n] }));
    if (!approved) {
      const al = await pub.readContract({ address: dep.usdc, abi: ABI, functionName: 'allowance', args: [account.address, dep.escrow] });
      if (al < 10n ** 30n) waits.push(await send({ address: dep.usdc, abi: ABI, functionName: 'approve', args: [dep.escrow, 2n ** 256n - 1n] }));
      approved = true;
    }
    for (const h of waits) await mined(h);
    room._fund = { roomId: p.roomId, fromBlock: Number(await pub.getBlockNumber()), tx: null, at: Date.now() };
    onUpdate(true);
    // explicit gas: avoids estimating against a node that has not seen the mint yet
    const h = await send({ address: dep.escrow, abi: ABI, functionName: 'openPot', args: [p.roomId, p.stocks, big(p.amounts), big(p.minOut)], gas: 300_000n + 220_000n * BigInt(p.stocks.length) });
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

  /** Sponsored demo pot for this room (room._plan must exist; call right after game start). */
  function fundRoom(room, onUpdate) {
    if (!ready || !room._plan) return false;
    room.host.funded = false; room.host.fundTx = null; delete room._fund;
    room.host.chain = { ...info(), escrow: room._plan.escrow, potId: null, status: 'funding', fundedBy: 'sponsor', hostAddr: account.address, hostUrl: addrUrl(account.address) };
    track(room, openPot(room, onUpdate), onUpdate);
    return true;
  }

  /** After a restart: finish or repair funding of a room restored from disk without double funding.
   *  Host-funded rooms (lobby, waiting for the host's openPot) just resume watching.
   *  Sponsored: looks for the PotOpened event of room._fund.roomId (and the openPot receipt). Only if the pot
   *  provably does not exist and the relayer has nothing in flight is openPot sent again, with the same roomId. */
  function recoverFunding(room, onUpdate) {
    const c = room.host?.chain;
    if (!c || typeof c !== 'object' || c.potId != null || funding.has(room)) return false;
    // host-funded rooms (still in the lobby) are resumed by the server with watchHost
    if (c.fundedBy === 'host' || ['planning', 'awaiting', 'preparing', 'ready', 'confirming'].includes(c.status)) return false;
    if (c.status === 'error' && !room._fund?.roomId) return false; // failed before openPot was ever sent
    c.status = 'funding';
    const f = room._fund;
    const p = (async () => {
      if (f?.roomId) {
        const find = async () => (await findLogs('PotOpened', { room: f.roomId }, f.fromBlock, escrowOf(room)))[0];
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
      if (!room._plan) throw new Error('room has no pot plan (older server), cannot reopen');
      return openPot(room, onUpdate);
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
  const doneFrom = (room, giftId, log_) => ({ status: 'done', tx: log_.transactionHash, url: txUrl(log_.transactionHash), to: log_.args.to, symbol: symbolOf(room.gifts[giftId].ticker), amount: formatUnits(log_.args.amount, 18) });

  /** Sign + submit a claim of UI gift `giftId`. onSent(hash, fromBlock) fires as soon as the tx is broadcast.
   *  Throws Error with a user-facing message (err.alreadyClaimed when the gift is claimed on chain). */
  async function claim(room, giftId, to, onSent) {
    const potId = await potOf(room);
    to = getAddress(to);
    const escrow = escrowOf(room), i = escIdx(room, giftId);
    const g = await pub.readContract({ address: escrow, abi: ABI, functionName: 'getGift', args: [BigInt(potId), BigInt(i)] });
    if (g.claimed) { const e = new Error('Already claimed'); e.alreadyClaimed = true; throw e; }
    const sig = await signClaim(escrow, potId, i, to);
    const fromBlock = Number(await pub.getBlockNumber());
    const h = await send({ address: escrow, abi: ABI, functionName: 'claim', args: [BigInt(potId), BigInt(i), to, sig] });
    onSent?.(h, fromBlock);
    const r = await mined(h);
    const ev = parseEventLogs({ abi: ABI, logs: r.logs, eventName: 'GiftClaimed' })[0];
    const ticker = room.gifts[giftId].ticker;
    return { tx: h, url: txUrl(h), to, potId, token: ev.args.token, symbol: symbolOf(ticker), amount: formatUnits(ev.args.amount, 18) };
  }

  /** Reconcile a persisted claim record {tx?, fromBlock?} of UI gift giftId with the chain.
   *  -> {status:'done', tx, url, to, symbol, amount} | {status:'none'} (not claimed, safe to retry) | {status:'pending'} */
  async function claimStatus(room, giftId, c = {}) {
    const potId = await potOf(room).catch(() => null);
    if (potId == null) return { status: c.tx ? 'pending' : 'none' };
    if (c.tx) {
      let r; try { r = await receiptOf(c.tx); } catch { return { status: 'pending' }; }
      const ev = r?.status === 'success' && parseEventLogs({ abi: ABI, logs: r.logs, eventName: 'GiftClaimed' })[0];
      if (ev) return doneFrom(room, giftId, ev);
    }
    const i = escIdx(room, giftId);
    const g = await pub.readContract({ address: escrowOf(room), abi: ABI, functionName: 'getGift', args: [BigInt(potId), BigInt(i)] });
    if (!g.claimed) return { status: 'none' };
    const ev = (await findLogs('GiftClaimed', { potId: BigInt(potId), giftIdx: BigInt(i) }, c.fromBlock ?? room._fund?.fromBlock, escrowOf(room)))[0];
    return ev ? doneFrom(room, giftId, ev) : { status: 'done', symbol: symbolOf(room.gifts[giftId].ticker), note: 'returned to host' };
  }

  /** Game over: every gift nobody unwrapped goes back to the POT HOST (the host's wallet, or the relayer
   *  for a sponsored pot) with an oracle-signed claim, so nothing sits idle. State: room.host.returned =
   *  {status, count, to, gifts:[{gift, tx, url, symbol, amount}]}; tx hashes are persisted (onUpdate(true))
   *  as soon as they are sent, and a rerun (restart) skips gifts already claimed on chain. */
  async function returnLeftovers(room, onUpdate) {
    const ids = room.gifts.map((g, i) => (g.open ? -1 : i)).filter(i => i >= 0);
    if (!ids.length) return null;
    const potId = await potOf(room), escrow = escrowOf(room);
    const pot = await pub.readContract({ address: escrow, abi: ABI, functionName: 'getPot', args: [BigInt(potId)] });
    const to = getAddress(pot.host);
    const r = room.host.returned = { ...(room.host.returned || {}), status: 'pending', count: ids.length, to, gifts: room.host.returned?.gifts || [] };
    onUpdate(true);
    const rec = id => { let x = r.gifts.find(x => x.gift === id); if (!x) r.gifts.push(x = { gift: id, symbol: symbolOf(room.gifts[id].ticker) }); return x; };
    const waits = [];
    for (const id of ids) {
      const x = rec(id), i = escIdx(room, id);
      if (x.done) continue;
      if (x.tx) { const rc = await receiptOf(x.tx).catch(() => null); if (rc?.status === 'success') { waits.push([x, rc]); continue; } }
      const g = await pub.readContract({ address: escrow, abi: ABI, functionName: 'getGift', args: [BigInt(potId), BigInt(i)] });
      if (g.claimed) { x.done = true; x.amount = formatUnits(g.amount, 18); x.note = 'already claimed'; continue; }
      const sig = await signClaim(escrow, potId, i, to);
      x.tx = await send({ address: escrow, abi: ABI, functionName: 'claim', args: [BigInt(potId), BigInt(i), to, sig], gas: 150_000n });
      x.url = txUrl(x.tx); onUpdate(true);
      waits.push([x, null]);
    }
    for (const [x, rc0] of waits) {
      const rc = rc0 || await mined(x.tx);
      const ev = parseEventLogs({ abi: ABI, logs: rc.logs, eventName: 'GiftClaimed' })[0];
      x.done = true; if (ev) x.amount = formatUnits(ev.args.amount, 18);
    }
    r.status = 'done';
    log(`chain: room ${room.code} returned ${ids.length} unopened gift(s) to host ${to}: ${r.gifts.map(x => x.tx).filter(Boolean).join(' ')}`);
    onUpdate(true);
    return r;
  }

  /** Oracle ticket that lets the pot host cancel (refund every gift) while the game is not over and
   *  nothing was claimed. The caller enforces "game not over". Returns {escrow, potId, sig, data}. */
  async function cancelTicket(room) {
    const potId = room.host?.chain?.potId;
    if (potId == null) throw new Error('No pot to cancel');
    const escrow = escrowOf(room);
    if ((await pub.readContract({ address: escrow, abi: ABI, functionName: 'claimedCount', args: [BigInt(potId)] })) > 0n) throw new Error('Someone already claimed. The pot cannot be cancelled.');
    const sig = await signCancel(escrow, potId);
    return { escrow, potId, sig, chainId, data: encodeFunctionData({ abi: ABI, functionName: 'cancel', args: [BigInt(potId), sig] }) };
  }
  /** Sponsored pots: the relayer is the pot host and cancels itself. */
  async function cancelSponsored(room) {
    const t = await cancelTicket(room);
    const h = await send({ address: t.escrow, abi: ABI, functionName: 'cancel', args: [BigInt(t.potId), t.sig] });
    await mined(h); return { tx: h, url: txUrl(h) };
  }
  async function isCancelled(room) {
    const potId = room.host?.chain?.potId; if (potId == null) return false;
    return pub.readContract({ address: escrowOf(room), abi: ABI, functionName: 'cancelled', args: [BigInt(potId)] }).catch(() => false);
  }

  log(`chain: ${dep.name} (${chainId}) escrow ${dep.escrow} v${dep.escrowVersion || 2} relayer ${account.address}`);
  return {
    info, plan, hostCalls, prepareHost, watchHost, stopWatch, fundRoom, recoverFunding, claim, claimStatus, returnLeftovers, cancelTicket, cancelSponsored, isCancelled,
    escrowOf, escIdx, giftOfIdx, txUrl, isReady: () => ready && v3, address: account.address, chainId,
    isFunding: room => funding.has(room) || room.host?.chain?.potId != null,
    isAddress: a => typeof a === 'string' && isAddress(a, { strict: false }) && !/^0x0{40}$/i.test(a),
  };
}
