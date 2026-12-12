// Stockjack on-chain glue (optional). Two ways a pot gets funded:
//  - HOST funds it (default): the server plans the pot (escrow-ordered stocks + amounts + minOut),
//    sends the host's wallet test USDC (+ a tiny ETH drip for gas, capped), the host's wallet calls
//    approve + openPot itself, and the server verifies the PotOpened event against the plan.
//    Pot.host = the host's address, so leftovers and the 14-day reclaim go to the host.
//  - MAINNET, "use stock I own" (escrow v5, c.mode === 'tokens'): no USDC and no swap. The server reads the
//    host wallet's stock balances, re-plans the gifts onto tickers the wallet holds (raw amount = USD value
//    at the router spot quote, floored) and the wallet sends one exact approve per token + openPotTokens.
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
import { Attribution } from 'ox/erc8021';
import { createPublicClient, createWalletClient, http, fallback, parseAbi, isAddress, getAddress, keccak256, toHex, parseEventLogs, formatUnits, encodeFunctionData, decodeFunctionResult, encodeAbiParameters, parseEther } from 'viem';
import { SWAPSIM_CODE, SWAPSIM_ABI } from './swapsim.mjs';
import { loadKeys } from './keys.mjs';

const ABI = parseAbi([
  'function mint(address to, uint256 amount)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function quote(address stock, uint256 usdcIn) view returns (uint256)',
  'function maxPot() view returns (uint256)',
  'function maxGift() view returns (uint256)',
  'function openPaused() view returns (bool)',
  'function allowlistOn() view returns (bool)',
  'function hostAllowed(address) view returns (bool)',
  'function oracle() view returns (address)',
  'function owner() view returns (address)',
  'function uiMultiplier() view returns (uint256)',
  'function openPot(bytes32 room, address[] stocks, uint256[] amounts, uint256[] minOut) returns (uint256)',
  'function openPotTokens(bytes32 room, address[] stocks, uint256[] amounts) returns (uint256)',
  'function VERSION() view returns (uint256)',
  'function claim(uint256 potId, uint256 giftIdx, address to, bytes sig)',
  'function cancel(uint256 potId, bytes sig)',                    // escrow v3..v5
  'function cancel(uint256 potId, uint256 deadline, bytes sig)',  // escrow v6: the ticket expires
  'function cancelled(uint256 potId) view returns (bool)',
  'function claimedCount(uint256 potId) view returns (uint256)',
  'function getGift(uint256 potId, uint256 i) view returns ((address token, uint256 amount, bool claimed))',
  'function getGifts(uint256 potId) view returns ((address token, uint256 amount, bool claimed)[])',
  'function getPot(uint256 potId) view returns ((address host, address oracle, bytes32 room, uint64 createdAt, uint256 total))',
  'event PotOpened(uint256 indexed potId, bytes32 indexed room, address indexed host, uint256 total, uint256 gifts)',
  'event GiftClaimed(uint256 indexed potId, uint256 indexed giftIdx, address indexed to, address token, uint256 amount)',
  'event PotCancelled(uint256 indexed potId, address indexed host)',
]);
const SLIPPAGE_BPS = 100n; // testnet: minOut = router quote - 1% (the mock router has no price impact)

/* ---------------- mainnet mode (CHAIN_ID=8453): pure helpers, exported for tests ---------------- */
export const MAINNET_ID = 8453;
export const WAD = 10n ** 18n;
export const CANCEL_TTL_S = 10 * 60;              // escrow v6: a cancel ticket is valid for 10 minutes
export const PLAN_TTL_MS = 5 * 60e3;            // a mainnet plan (minOut) is stale after 5 minutes
export const FALLBACK_MAX_POT = 50_000_000n;    // $50 when the escrow cap cannot be read
export const FALLBACK_MAX_GIFT = 20_000_000n;   // $20
export const ELIGIBLE_TEXT = "I'm 18+, not a US person, and not in a restricted or sanctioned country";
export const MAINNET_FOOTER = 'Real Coinbase tokenized stocks on Base. Not available to US persons. Beta, pots capped at $50.';
/** NYSE regular hours: Mon-Fri 9:30-16:00 America/New_York (holidays are not modelled). */
export function marketOpen(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now).map(x => [x.type, x.value]));
  if (p.weekday === 'Sat' || p.weekday === 'Sun') return false;
  const m = (+p.hour % 24) * 60 + +p.minute;
  return m >= 570 && m < 960;
}
/** minOut slippage on mainnet: 1% while the US market is open, 2% otherwise. Since audit F-04 this is taken off the
 *  SIMULATED output of the pot's real swaps (price impact and same-stock repeats included), so it is pure room for
 *  the price moving between the plan and the host's transaction. No per-ticker extras any more. */
export const slippageBps = (open = marketOpen()) => (open ? 100n : 200n);
/** Throwaway address the swap simulator's code is placed at inside eth_call (never exists on chain). */
export const SIM_ADDR = '0x5107C15107C15107C15107C15107c15107C15107';
/** Shares shown to people: raw token units * uiMultiplier / 1e18, in the token's decimals. */
export function fmtShares(raw, decimals = 18, mult = WAD) { return formatUnits(BigInt(raw) * BigInt(mult) / WAD, decimals); }
/* ---- tokens mode ("use stock I own"): pure planning helpers ---- */
export const TOKEN_CAP_BPS = 9800n; // plan at 98% of the caps so a spot move before the tx cannot trip the onchain check
const centsDown = u => u / 10_000n * 10_000n; // USDC units floored to the cent
/** Gift values (USD) -> USDC units for a tokens pot: each gift at most 98% of maxGift, and if the pot is over
 *  98% of maxPot every gift is scaled down (floored to the cent). */
export function trimValues(values, maxGift, maxPot, bps = TOKEN_CAP_BPS) {
  const gc = centsDown(BigInt(maxGift) * bps / 10_000n), pc = centsDown(BigInt(maxPot) * bps / 10_000n);
  let u = values.map(v => { const x = BigInt(Math.round(v * 100)) * 10_000n; return x > gc ? gc : x; });
  const sum = u.reduce((a, b) => a + b, 0n);
  if (sum > pc) u = u.map(x => centsDown(x * pc / sum));
  return u;
}
/** Put every gift (USDC units) on a ticker the wallet holds. held = [{ticker, raw, unit}] with unit = raw token
 *  units per 1 USDC (router.quote(stock, 1e6)). A gift on ticker k costs floor(units * unit_k / 1e6) raw, and the
 *  per-ticker sum never exceeds raw. Spreads gifts over tickers when it can. -> [{ticker, amount}] by gift, or null. */
export function fitGifts(units, held) {
  const order = units.map((_, i) => i).sort((a, b) => (units[b] > units[a] ? 1 : units[b] < units[a] ? -1 : a - b));
  const left = held.map(h => BigInt(h.raw)), used = held.map(() => 0), pick = Array(units.length).fill(-1);
  const need = (i, k) => BigInt(units[i]) * BigInt(held[k].unit) / 1_000_000n;
  const usdLeft = k => left[k] * 1_000_000n / BigInt(held[k].unit);
  let nodes = 0;
  const go = d => {
    if (d === order.length) return true;
    if (++nodes > 50_000) return false;
    const i = order[d];
    const ks = held.map((_, k) => k).filter(k => BigInt(held[k].unit) > 0n && need(i, k) > 0n && need(i, k) <= left[k])
      .sort((a, b) => used[a] - used[b] || (usdLeft(b) > usdLeft(a) ? 1 : usdLeft(b) < usdLeft(a) ? -1 : a - b));
    for (const k of ks) { const n = need(i, k); left[k] -= n; used[k]++; pick[i] = k; if (go(d + 1)) return true; left[k] += n; used[k]--; }
    pick[i] = -1; return false;
  };
  return go(0) ? pick.map((k, i) => ({ ticker: held[k].ticker, amount: need(i, k) })) : null;
}
const andList = a => a.length < 2 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a.at(-1);
const usdOf = v => { const n = Number(v) / 1e6; return '$' + (Number.isInteger(n) ? String(n) : n.toFixed(2)); };

export async function initChain({ dir, log = console.log } = {}) {
  const env = process.env;
  if ((env.CHAIN || '').toLowerCase() === 'off') { log('chain: off (CHAIN=off)'); return null; }
  const chainId = +(env.CHAIN_ID || 84532);
  const MAINNET = chainId === MAINNET_ID;
  // RPC_URL is one endpoint or a list (comma / space separated), tried in order: put a keyed RPC first and the public
  // one last (audit F-08). The URLs are never logged or sent to clients (a key may be part of them).
  const rpcs = (env.RPC_URL || '').split(/[\s,]+/).filter(Boolean);
  if (!rpcs.length) rpcs.push(chainId === 84532 ? 'https://sepolia.base.org' : MAINNET ? 'https://mainnet.base.org' : 'http://127.0.0.1:8545');
  const rpc = rpcs[0];
  const transport = o => rpcs.length > 1 ? fallback(rpcs.map(u => http(u, o)), { rank: false }) : http(rpc, o);
  // CHAIN_FILE (mainnet only) points at another deployment file, e.g. a gitignored anvil fork deployment
  const depFile = MAINNET && env.CHAIN_FILE ? path.resolve(env.CHAIN_FILE) : path.join(dir, 'chain', chainId + '.json');
  let dep, keys;
  try { dep = JSON.parse(fs.readFileSync(depFile, 'utf8')); } catch { log('chain: off (no ' + depFile + ')'); return null; }
  // Audit F-05: separate roles (server/keys.mjs). `account` = the RELAYER (sends claims, pays gas, no authority).
  // The ORACLE keyring signs tickets, picked per pot by Pot.oracle. The owner key is never loaded here.
  // mainnet never falls back to the testnet relayer key.
  try { keys = loadKeys(env, MAINNET); } catch (e) { log('chain: off (' + (/cannot read/.test(e.message) ? 'no key file' : e.message) + ')'); return null; }
  const account = keys.relayer, oracles = keys.oracles;
  const explorer = dep.explorer || (chainId === 84532 ? 'https://sepolia.basescan.org' : null);
  const chain = { id: chainId, name: dep.name, nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: rpcs } } };
  const pub = createPublicClient({ chain, transport: transport({ retryCount: 2, timeout: 20_000 }) });
  // Base Builder Code (ERC-8021): every tx the relayer sends carries the attribution suffix. Contracts ignore trailing calldata.
  const BUILDER_CODE = env.BUILDER_CODE ?? 'bc_dqo2e4c9';
  const dataSuffix = BUILDER_CODE ? Attribution.toDataSuffix({ codes: [BUILDER_CODE] }) : undefined;
  const wallet = createWalletClient({ account, chain, transport: transport({ retryCount: 1, timeout: 20_000 }), ...(dataSuffix ? { dataSuffix } : {}) });
  try { const got = await pub.getChainId(); if (got !== chainId) { log(`chain: off (rpc chainId ${got} != ${chainId})`); return null; } }
  catch (e) { log('chain: off (rpc unreachable: ' + e.shortMessage + ')'); return null; }
  const v3 = (dep.escrowVersion || 0) >= 3;
  if (!v3) log('chain: WARNING escrow ' + dep.escrow + ' is not v3 (no minOut / cancel), new pots cannot open. Redeploy: ESCROW_ONLY=1 node contracts/deploy.mjs');

  // Every room remembers the escrow it was funded on (host.chain.escrow): rooms from an older
  // deployment keep claiming there (same claim ABI), only new pots open on dep.escrow.
  const escrowOf = room => (room.host?.chain && typeof room.host.chain === 'object' && room.host.chain.escrow) || dep.escrow;
  const domain = escrow => ({ name: 'Stockjack', version: '1', chainId, verifyingContract: escrow });
  /** The key that may sign for a pot: the escrow checks tickets against Pot.oracle, the oracle recorded when the pot
   *  was opened, so after a key rotation older pots still need the OLD oracle key. Reads getPot(potId).oracle (cached,
   *  it never changes) and picks the matching key from the keyring. No matching key = an error BEFORE anything is
   *  signed or sent. Only when the read itself is impossible and there is a single key, that key is used (as before). */
  const potOracle = new Map(); // escrow:potId -> oracle address
  async function oracleFor(escrow, potId) {
    const k = String(escrow).toLowerCase() + ':' + String(potId);
    let want = potOracle.get(k);
    if (!want) {
      try {
        const pot = await pub.readContract({ address: escrow, abi: ABI, functionName: 'getPot', args: [BigInt(potId)] });
        if (/^0x0{40}$/i.test(pot.oracle)) throw new Error('pot ' + potId + ' does not exist on ' + escrow);
        want = getAddress(pot.oracle); potOracle.set(k, want);
      } catch (e) {
        if (oracles.length === 1 && !/does not exist/.test(e.message)) return oracles[0];
        throw e;
      }
    }
    const signer = oracles.find(o => o.address === want);
    if (!signer) throw new Error(`no oracle key loaded for pot ${potId} on ${escrow} (the pot expects ${want}): add that key file to STOCKJACK_ORACLE_KEY_FILE`);
    return signer;
  }
  const signClaim = async (escrow, potId, giftIdx, to) => (await oracleFor(escrow, potId)).signTypedData({
    domain: domain(escrow),
    types: { Claim: [{ name: 'potId', type: 'uint256' }, { name: 'giftIdx', type: 'uint256' }, { name: 'to', type: 'address' }] },
    primaryType: 'Claim', message: { potId: BigInt(potId), giftIdx: BigInt(giftIdx), to },
  });
  // escrow v6 (audit F-02): Cancel(potId, deadline). Older escrows (v3..v5, rooms funded there keep using them): Cancel(potId).
  const signCancel = async (escrow, potId, deadline) => { const signer = await oracleFor(escrow, potId); return deadline != null
    ? signer.signTypedData({ domain: domain(escrow), types: { Cancel: [{ name: 'potId', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] }, primaryType: 'Cancel', message: { potId: BigInt(potId), deadline: BigInt(deadline) } })
    : signer.signTypedData({ domain: domain(escrow), types: { Cancel: [{ name: 'potId', type: 'uint256' }] }, primaryType: 'Cancel', message: { potId: BigInt(potId) } }); };
  /* New pots record escrow.oracle() as their oracle. If that is not a key we hold (rotation on chain before the server
   * got the new key file), nobody could ever sign a claim for them: refuse to plan pots until it is. Re-read every minute. */
  let oracleOk = true, chainOracle = null;
  async function checkOracle() {
    try {
      const o = getAddress(await pub.readContract({ address: dep.escrow, abi: ABI, functionName: 'oracle' }));
      const ok = oracles.some(x => x.address === o);
      if (o !== chainOracle || ok !== oracleOk) log(ok ? `chain: escrow oracle ${o} is in the keyring (${oracles.length} oracle key${oracles.length > 1 ? 's' : ''} loaded)` : `chain: WARNING the escrow's oracle is ${o} and no loaded oracle key matches. New pots are refused until STOCKJACK_ORACLE_KEY_FILE holds that key.`);
      chainOracle = o; oracleOk = ok;
    } catch {} // an escrow without oracle() or an RPC hiccup is not an answer: keep the last one
    return oracleOk;
  }
  const NO_ORACLE = 'Claims are resting right now. Try again later.';
  /** VERSION() of an escrow (cached). 0 for the early testnet escrows that have no VERSION(). A network error is not
   *  an answer: for the current escrow the deployment file decides, for any other escrow it throws (try again). */
  const versions = new Map();
  async function versionOf(escrow) {
    const k = String(escrow).toLowerCase();
    if (versions.has(k)) return versions.get(k);
    let v;
    try { v = Number(await pub.readContract({ address: escrow, abi: ABI, functionName: 'VERSION' })); }
    catch (e) {
      const noFn = !!e.walk?.(x => x?.name === 'ContractFunctionRevertedError' || x?.name === 'ContractFunctionZeroDataError');
      if (noFn) v = 0; else if (k === String(dep.escrow).toLowerCase() && dep.escrowVersion) return dep.escrowVersion; else throw e;
    }
    versions.set(k, v); return v;
  }
  const txUrl = h => explorer ? `${explorer}/tx/${h}` : null;
  const addrUrl = a => explorer ? `${explorer}/address/${a}` : null;
  /* ---- mainnet: token units (decimals + uiMultiplier), escrow caps, user-facing errors ---- */
  const tickers = Object.keys(dep.stocks || {});
  const byAddr = new Map(Object.entries(dep.stocks || {}).map(([t, x]) => [String(x.address).toLowerCase(), { ticker: t, ...x }]));
  const decOf = token => byAddr.get(String(token).toLowerCase())?.decimals ?? 18;
  const mults = new Map(); // token (lowercase) -> {v, at}
  async function refreshMults() {
    if (!MAINNET) return;
    await Promise.all([...byAddr.keys()].map(async a => {
      try { const v = await pub.readContract({ address: a, abi: ABI, functionName: 'uiMultiplier' }); if (v > 0n) mults.set(a, { v, at: Date.now() }); }
      catch { if (!mults.has(a)) mults.set(a, { v: WAD, at: 0 }); } // fallback 1
    }));
  }
  /** Human amount of a stock token: testnet = raw / 10^decimals, mainnet = shares (raw * uiMultiplier / 1e18). */
  const fmtStock = (token, raw) => MAINNET ? fmtShares(raw, decOf(token), mults.get(String(token).toLowerCase())?.v ?? WAD) : formatUnits(raw, decOf(token));
  const caps = { maxPot: FALLBACK_MAX_POT, maxGift: FALLBACK_MAX_GIFT, openPaused: false, allowlistOn: false, onchain: false, at: 0 };
  async function refreshCaps(maxAgeMs = 0) {
    if (!MAINNET || Date.now() - caps.at < maxAgeMs) return caps;
    const rd = fn => pub.readContract({ address: dep.escrow, abi: ABI, functionName: fn });
    const [mp, mg, pa, al] = await Promise.allSettled([rd('maxPot'), rd('maxGift'), rd('openPaused'), rd('allowlistOn')]);
    // 0 on chain means "no cap": the server still keeps its own $50 / $20
    caps.maxPot = mp.status === 'fulfilled' && mp.value > 0n ? mp.value : FALLBACK_MAX_POT;
    caps.maxGift = mg.status === 'fulfilled' && mg.value > 0n ? mg.value : FALLBACK_MAX_GIFT;
    if (pa.status === 'fulfilled') caps.openPaused = pa.value;
    if (al.status === 'fulfilled') caps.allowlistOn = al.value;
    caps.onchain = mp.status === 'fulfilled' && mg.status === 'fulfilled'; caps.at = Date.now();
    return caps;
  }
  const userErr = m => Object.assign(new Error(m), { user: true });
  /* ---- audit F-04: what will the pot's swaps really give? ----
   * One eth_call with a state override: SwapSim's code at a throwaway address that is given USDC (balance slot
   * override), doing exactly what escrow.openPot does after pulling the host's USDC: router.swap(stock, amount, escrow)
   * for every gift, in escrow order, output measured by the escrow's balance change. The second NVDA gift of a pot is
   * priced after the first one moved the pool. Nothing is sent and no key is involved. */
  /** A gift whose simulated swap lands more than this under the spot quote is refused (pool too thin or pushed off price). */
  const MAX_IMPACT_BPS = BigInt(+(env.MAX_IMPACT_BPS || 500));
  const usdcSlot = BigInt(dep.usdcBalanceSlot ?? 9); // FiatToken (USDC on Base): balances mapping at slot 9
  const simSlot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [SIM_ADDR, usdcSlot]));
  async function simSwaps(stocks, amounts) {
    const total = amounts.reduce((a, b) => a + b, 0n);
    const data = encodeFunctionData({ abi: SWAPSIM_ABI, functionName: 'sim', args: [dep.usdc, dep.router, dep.escrow, stocks, amounts] });
    const stateOverride = [{ address: SIM_ADDR, code: SWAPSIM_CODE }, { address: dep.usdc, stateDiff: [{ slot: simSlot, value: toHex(total, { size: 32 }) }] }];
    let err;
    for (let k = 0; k < 2; k++) {
      try {
        const r = await pub.call({ account: SIM_ADDR, to: SIM_ADDR, data, stateOverride });
        const outs = decodeFunctionResult({ abi: SWAPSIM_ABI, functionName: 'sim', data: r.data });
        if (outs.length !== stocks.length) throw new Error('bad simulation result');
        return [...outs];
      } catch (e) { err = e; }
    }
    throw err;
  }
  /** Mainnet prices for a pot in escrow order: {quotes (spot, for reference), outs (simulated), minOut, bps, open}.
   *  minOut = simulated output minus the slippage tolerance. Fails closed: no simulation, no plan. */
  async function priceSwaps(stocks, amounts) {
    let quotes, outs;
    try {
      [quotes, outs] = await Promise.all([
        Promise.all(stocks.map((s, i) => pub.readContract({ address: dep.router, abi: ABI, functionName: 'quote', args: [s, amounts[i]] }))),
        simSwaps(stocks, amounts),
      ]);
    } catch (e) { log('chain: swap simulation failed: ' + (e.shortMessage || e.message)); throw userErr('Could not get a price for one of the stocks. Try again.'); }
    if (quotes.some(x => x <= 0n) || outs.some(x => x <= 0n)) throw userErr('Could not get a price for one of the stocks. Try again.');
    const thin = outs.findIndex((o, i) => o * 10_000n < quotes[i] * (10_000n - MAX_IMPACT_BPS));
    if (thin >= 0) throw userErr(`${byAddr.get(stocks[thin].toLowerCase())?.ticker || 'One stock'} is too thinly traded for this pot right now. Pick other stocks or lower the pot.`);
    const open = marketOpen(), bps = slippageBps(open);
    return { quotes, outs, minOut: outs.map(o => o * (10_000n - bps) / 10_000n), bps, open };
  }
  /** Mainnet caps for a pot of [{ticker, value}] (USD). Returns a user-facing message or null. Sync, cached caps. */
  function capErr(gifts) {
    if (!MAINNET) return null;
    const bad = gifts.find(g => !dep.stocks[g.ticker]?.address);
    if (bad) return `${bad.ticker} is not in this beta. Pick from ${tickers.join(', ')}.`;
    const units = gifts.map(g => BigInt(Math.round(g.value * 100)) * 10_000n);
    if (units.some(a => a > caps.maxGift)) return `Each gift can be ${usdOf(caps.maxGift)} max in this beta. Lower the amounts.`;
    if (units.reduce((a, b) => a + b, 0n) > caps.maxPot) return `Pots are capped at ${usdOf(caps.maxPot)} in this beta. Lower the pot.`;
    if (caps.openPaused) return 'New pots are paused right now. Try again later.';
    return null;
  }
  async function hostAllowed(address) {
    if (!MAINNET) return true;
    // two reads, never the cached switch: an invite list that was just turned on counts at once. An RPC error is a no.
    try {
      const [on, ok] = await Promise.all([pub.readContract({ address: dep.escrow, abi: ABI, functionName: 'allowlistOn' }), pub.readContract({ address: dep.escrow, abi: ABI, functionName: 'hostAllowed', args: [getAddress(address)] })]);
      caps.allowlistOn = on;
      return !on || ok;
    } catch { return false; }
  }
  if (MAINNET) { await Promise.all([refreshMults(), refreshCaps()]); setInterval(refreshMults, 3600e3).unref(); setInterval(() => refreshCaps().catch(() => {}), 60_000).unref(); }
  await checkOracle(); setInterval(checkOracle, 60_000).unref();
  if (MAINNET) { // audit F-05: the admin key has no business in this process
    try { const ow = getAddress(await pub.readContract({ address: dep.escrow, abi: ABI, functionName: 'owner' }));
      if ([account, ...oracles].some(a => a.address === ow)) log(`chain: WARNING a key loaded by the server (${ow}) is the escrow OWNER. Move ownership to its own key (scripts/rotate-keys.mjs).`); } catch {}
  }
  // "use stock I own" needs openPotTokens (escrow v5): ask the contract, fall back to the deployment file
  let tokensOk = false;
  if (MAINNET) { try { tokensOk = (await pub.readContract({ address: dep.escrow, abi: ABI, functionName: 'VERSION' })) >= 5n; } catch { tokensOk = (dep.escrowVersion || 0) >= 5; } }
  const info = () => MAINNET
    ? { id: chainId, name: dep.name, escrow: dep.escrow, explorer, mainnet: true, marketOpen: marketOpen(), tickers, tokens: tokensOk,
        caps: { maxPot: Number(caps.maxPot) / 1e6, maxGift: Number(caps.maxGift) / 1e6, paused: caps.openPaused, inviteOnly: caps.allowlistOn, onchain: caps.onchain } }
    : { id: chainId, name: dep.name, escrow: dep.escrow, explorer };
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
    // mainnet: the relayer only ever submits claims (and the claims that return leftovers). No mint, no drip, no pot.
    if (MAINNET && params.functionName !== 'claim') return Promise.reject(new Error('mainnet relayer refuses ' + (params.functionName || 'a plain transfer')));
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
  async function plan(room, gifts, { draft = false } = {}) {
    if (!v3) throw new Error('The escrow needs an upgrade. Use a demo pot or try later.');
    if (!oracleOk) throw userErr(NO_ORACLE);
    draft = draft && MAINNET;
    if (MAINNET) { if (!draft) await refreshCaps(30_000); const ce = capErr(gifts); if (ce) throw userErr(ce); }
    if (gifts.some(g => !dep.stocks[g.ticker]?.address)) throw new Error('unknown ticker in catalog');
    // secret random permutation: perm[escrowIdx] = giftId
    const perm = gifts.map((_, i) => i);
    for (let i = perm.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [perm[i], perm[j]] = [perm[j], perm[i]]; }
    const stocks = perm.map(id => getAddress(dep.stocks[gifts[id].ticker].address));
    const amounts = perm.map(id => BigInt(Math.round(gifts[id].value * 100)) * 10_000n);
    if (amounts.some(a => a <= 0n)) throw new Error('gift amount must be > 0');
    if (draft) {
      // Audit F-08: while the escrow is invite only, a room gets its order and amounts but NO prices, and so far not one
      // RPC call was made for it. Prices (simulation), the F-06 record and the wallet calls come in prepareHostMainnet,
      // after the connected address passed the invite list. expiresAt 0 = stale, so it is priced before any use.
      const total = amounts.reduce((a, b) => a + b, 0n), list = gifts.map(g => ({ ticker: g.ticker, value: g.value }));
      const roomId = keccak256(toHex(`stockjack:${room.code}:${room.seed}:${crypto.randomBytes(16).toString('hex')}`));
      return room._plan = { mode: 'usdc', draft: true, roomId, escrow: dep.escrow, perm, gifts: list, base: list.map(g => ({ ...g })), stocks, amounts: amounts.map(String), minOut: null, total: String(total), at: Date.now(), mainnet: true, expiresAt: 0 };
    }
    let quotes, minOut, outs = null, open = false, bps = SLIPPAGE_BPS;
    if (MAINNET) ({ quotes, outs, minOut, bps, open } = await priceSwaps(stocks, amounts));
    else {
      quotes = await Promise.all(stocks.map((s, i) => pub.readContract({ address: dep.router, abi: ABI, functionName: 'quote', args: [s, amounts[i]] })));
      minOut = quotes.map(x => x * (10_000n - bps) / 10_000n);
    }
    const total = amounts.reduce((a, b) => a + b, 0n);
    const roomId = keccak256(toHex(`stockjack:${room.code}:${room.seed}:${crypto.randomBytes(16).toString('hex')}`));
    const base = gifts.map(g => ({ ticker: g.ticker, value: g.value })); // the game's own draw, kept so a tokens plan can be rebuilt or undone
    room._plan = { mode: 'usdc', roomId, escrow: dep.escrow, perm, gifts: gifts.map(g => ({ ticker: g.ticker, value: g.value })), base, stocks, amounts: amounts.map(String), minOut: minOut.map(String), total: String(total), at: Date.now() };
    if (MAINNET) Object.assign(room._plan, { mainnet: true, bps: Number(bps), marketOpen: open, quotes: quotes.map(String), sim: outs.map(String), expiresAt: room._plan.at + PLAN_TTL_MS });
    await issued(room, roomId);
    return room._plan;
  }
  /** Mainnet: is the plan's minOut still fresh (5 minutes)? Testnet plans never expire. */
  const planFresh = room => !MAINNET || !room._plan || Date.now() < (room._plan.expiresAt || 0);
  /** Mainnet: re-quote a stale plan (same room id, order and amounts, new minOut). Not once the wallet has sent it. */
  async function replan(room, { allowed = false } = {}) {
    const p = room._plan;
    if (!MAINNET || !p) return p;
    if (p.draft && !allowed) throw userErr('Connect your wallet first.'); // no prices before the invite check (audit F-08)
    if (room.host?.chain?.status === 'confirming') throw userErr('Your wallet already sent the pot. Waiting for it to land.');
    if (p.mode === 'tokens') { await planTokens(room, p.hostAddr || room.host.chain.hostAddr, { keep: true }); log(`chain: room ${room.code} tokens plan re-priced`); return room._plan; }
    const { quotes, outs, minOut, bps, open } = await priceSwaps(p.stocks, big(p.amounts));
    if (room._plan !== p) return room._plan; // the plan was replaced while the simulation ran
    if (p.draft) { await issued(room, p.roomId); delete p.draft; } // priced for the first time: from here on a wallet may get its room id
    const at = Date.now();
    Object.assign(p, { minOut: minOut.map(String), quotes: quotes.map(String), sim: outs.map(String), bps: Number(bps), marketOpen: open, at, expiresAt: at + PLAN_TTL_MS });
    log(`chain: room ${room.code} plan re-simulated (${open ? 'market open, 1%' : 'market closed, 2%'})`);
    return p;
  }
  const big = a => a.map(BigInt);
  /** What the host's wallet must send: approve(escrow, total) then openPot(...) in escrow order. */
  function hostCalls(room) {
    const p = room._plan;
    if (p.mode === 'tokens') return tokenCalls(room);
    const approve = encodeFunctionData({ abi: ABI, functionName: 'approve', args: [p.escrow, BigInt(p.total)] });
    const open = encodeFunctionData({ abi: ABI, functionName: 'openPot', args: [p.roomId, p.stocks, big(p.amounts), big(p.minOut)] });
    return {
      chainId, chainHex: '0x' + chainId.toString(16), chainName: dep.name, rpc: chainId === 84532 ? 'https://sepolia.base.org' : MAINNET ? 'https://mainnet.base.org' : rpc, explorer,
      ...(MAINNET ? { mainnet: true, expiresAt: p.expiresAt, marketOpen: p.marketOpen, slippageBps: p.bps, caps: info().caps } : {}),
      escrow: p.escrow, usdc: dep.usdc, roomId: p.roomId, total: p.total, totalUsd: Number(BigInt(p.total)) / 1e6, gifts: p.stocks.length,
      calls: [{ to: dep.usdc, data: approve, value: '0x0' }, { to: p.escrow, data: open, value: '0x0', gas: '0x' + (MAINNET ? 400_000 + 450_000 * p.stocks.length : 300_000 + 220_000 * p.stocks.length).toString(16) }],
    };
  }

  /* ---------------- mainnet tokens mode: the host deposits stock it already holds ---------------- */
  /** Stock balances of a wallet: [{ticker, symbol, token, raw, unit, usdUnits}] for raw > 0, in catalog order.
   *  unit = router.quote(stock, 1e6) (raw token units per 1 USDC, 0 when there is no price). */
  async function holdingsOf(address) {
    const to = getAddress(address);
    const rows = await Promise.all(tickers.map(async t => {
      const token = getAddress(dep.stocks[t].address);
      const [raw, unit] = await Promise.all([
        pub.readContract({ address: token, abi: ABI, functionName: 'balanceOf', args: [to] }),
        pub.readContract({ address: dep.router, abi: ABI, functionName: 'quote', args: [token, 1_000_000n] }).catch(() => 0n),
      ]);
      return { ticker: t, symbol: symbolOf(t), token, raw, unit, usdUnits: unit > 0n ? raw * 1_000_000n / unit : 0n };
    }));
    return rows.filter(r => r.raw > 0n);
  }
  const holdView = h => ({ ticker: h.ticker, symbol: h.symbol, raw: String(h.raw), shares: fmtStock(h.token, h.raw), usd: Number(h.usdUnits / 10_000n) / 100 });
  /** Wallet holdings for the fund sheet (host sockets only): {address, at, totalUsd, list:[{ticker, symbol, raw, shares, usd}]}. */
  async function holdings(address) {
    const all = await holdingsOf(address);
    return { address: getAddress(address), at: Date.now(), totalUsd: Number(all.reduce((a, h) => a + h.usdUnits, 0n) / 10_000n) / 100, list: all.map(holdView) };
  }
  /** Re-plan the room's gifts onto stock the wallet holds. Keeps every gift's USD value (trimmed to 98% of the
   *  caps), swaps tickers to held ones, raw amount = value at the spot quote (floored), per-ticker sum <= balance.
   *  keep = same room id and order (a re-price of a stale tokens plan). Throws user-facing errors, and leaves
   *  room._hold = the wallet's holdings either way. */
  async function planTokens(room, address, { keep = false } = {}) {
    if (!MAINNET) throw userErr('Funding with your own stock is for mainnet only');
    if (!tokensOk) throw userErr('Funding with your own stock is not on yet. Pay with USDC.');
    const old = room._plan; if (!old) throw userErr('No pot planned');
    const to = getAddress(address), base = old.base || old.gifts;
    await refreshCaps(30_000);
    if (caps.openPaused) throw userErr('New pots are paused right now. Try again later.');
    const all = await holdingsOf(to);
    room._hold = { address: to, at: Date.now(), totalUsd: Number(all.reduce((a, h) => a + h.usdUnits, 0n) / 10_000n) / 100, list: all.map(holdView) };
    if (!all.length) throw userErr('This wallet holds none of the stocks in this beta. Pay with USDC or use another wallet.');
    const pool = Array.isArray(room.host?.stocks) && room.host.stocks.length ? room.host.stocks : tickers;
    const held = all.filter(h => pool.includes(h.ticker) && h.unit > 0n);
    if (!held.length) throw userErr(`This wallet holds ${andList(all.map(h => h.ticker))}, not the stocks you picked. Pick those or pay with USDC.`);
    const units = trimValues(base.map(g => g.value), caps.maxGift, caps.maxPot);
    if (units.some(u => u <= 0n)) throw userErr('A gift is too small. Raise the pot.');
    const fit = fitGifts(units, held);
    if (!fit) throw userErr(`You have ${andList(held.map(h => usdOf(centsDown(h.usdUnits)) + ' of ' + h.ticker))}. Lower the pot or pick other stocks.`);
    const gifts = base.map((g, i) => ({ ticker: fit[i].ticker, value: Number(units[i]) / 1e6 }));
    let perm = keep && old.mode === 'tokens' && old.perm?.length === gifts.length ? old.perm : null;
    if (!perm) { perm = gifts.map((_, i) => i); for (let i = perm.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [perm[i], perm[j]] = [perm[j], perm[i]]; } }
    const stocks = perm.map(id => getAddress(dep.stocks[gifts[id].ticker].address)), amounts = perm.map(id => fit[id].amount);
    // one exact approve per token: the sum of that token's gifts
    const sums = new Map(); stocks.forEach((s, i) => sums.set(s, (sums.get(s) || 0n) + amounts[i]));
    const approvals = [...sums].map(([token, amount]) => ({ token, ticker: byAddr.get(token.toLowerCase()).ticker, amount: String(amount) }));
    const total = units.reduce((a, b) => a + b, 0n), at = Date.now();
    const roomId = keep && old.mode === 'tokens' ? old.roomId : keccak256(toHex(`stockjack:${room.code}:${room.seed}:${crypto.randomBytes(16).toString('hex')}`));
    room._plan = { mode: 'tokens', roomId, escrow: dep.escrow, perm, gifts, base, stocks, amounts: amounts.map(String), minOut: amounts.map(String), total: String(total), approvals, hostAddr: to,
      trimmed: units.some((u, i) => u !== BigInt(Math.round(base[i].value * 100)) * 10_000n), units: Object.fromEntries(held.map(h => [h.ticker, String(h.unit)])),
      at, mainnet: true, marketOpen: marketOpen(), expiresAt: at + PLAN_TTL_MS, ...(keep && old.mode === 'tokens' && old.fromBlock != null ? { fromBlock: old.fromBlock } : {}) };
    await issued(room, roomId);
    return room._plan;
  }
  /** Tokens plan -> wallet calls: approve(escrow, exact sum) on each stock token used, then openPotTokens (last call). */
  function tokenCalls(room) {
    const p = room._plan, n = p.stocks.length;
    const open = encodeFunctionData({ abi: ABI, functionName: 'openPotTokens', args: [p.roomId, p.stocks, big(p.amounts)] });
    const use = p.approvals.map(a => ({ ticker: a.ticker, symbol: symbolOf(a.ticker), raw: a.amount, shares: fmtStock(a.token, BigInt(a.amount)),
      gifts: p.gifts.filter(g => g.ticker === a.ticker).length, usd: Math.round(p.gifts.filter(g => g.ticker === a.ticker).reduce((s, g) => s + g.value * 100, 0)) / 100 }));
    return {
      chainId, chainHex: '0x' + chainId.toString(16), chainName: dep.name, rpc: 'https://mainnet.base.org', explorer,
      mainnet: true, mode: 'tokens', expiresAt: p.expiresAt, marketOpen: p.marketOpen, caps: info().caps, trimmed: !!p.trimmed, use,
      escrow: p.escrow, usdc: dep.usdc, roomId: p.roomId, total: p.total, totalUsd: Number(BigInt(p.total)) / 1e6, gifts: n,
      calls: [...p.approvals.map(a => ({ to: a.token, data: encodeFunctionData({ abi: ABI, functionName: 'approve', args: [p.escrow, BigInt(a.amount)] }), value: '0x0' })),
        { to: p.escrow, data: open, value: '0x0', gas: '0x' + (400_000 + 300_000 * n).toString(16) }],
    };
  }
  /** Chain facts a host client needs before any calls exist (tokens mode before the wallet is connected). */
  const netCalls = () => ({ chainId, chainHex: '0x' + chainId.toString(16), chainName: dep.name, rpc: chainId === 84532 ? 'https://sepolia.base.org' : MAINNET ? 'https://mainnet.base.org' : rpc, explorer, ...(MAINNET ? { mainnet: true, caps: info().caps } : {}), escrow: dep.escrow });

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
    if (MAINNET) return prepareHostMainnet(room, address, onUpdate);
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

  /** Mainnet: nothing is sent to the host. Checks the invite list, the pause switch and the wallet's real
   *  USDC + ETH, re-quotes a stale plan, then marks the room ready for the host's own approve + openPot. */
  async function prepareHostMainnet(room, address, onUpdate) {
    if (!ready || !oracleOk) throw userErr(NO_ORACLE);
    if (!room._plan) throw userErr('No pot planned');
    const to = getAddress(address), c = room.host.chain;
    c.status = 'preparing'; c.fundedBy = 'host'; c.hostAddr = to; c.hostUrl = addrUrl(to); delete c.err; delete c.hostUsdc; onUpdate(true);
    // invite list FIRST (audit F-08): one read, and nothing else is spent on an address that is not invited
    if (!(await hostAllowed(to))) throw userErr('This beta is invite only');
    if (!(await checkOracle())) throw userErr(NO_ORACLE); // fresh read: a pot opened under an oracle we do not hold could never be claimed
    await refreshCaps();
    if (caps.openPaused) throw userErr('New pots are paused right now. Try again later.');
    if (c.mode === 'tokens') { // use stock the wallet already holds: no USDC needed
      await planTokens(room, to, { keep: room._plan.mode === 'tokens' && room._plan.hostAddr === to });
      const eth = await pub.getBalance({ address: to });
      if (eth === 0n) throw userErr('This wallet needs a little ETH on Base for gas.');
      room._plan.prepTx = []; room._plan.fromBlock ??= Number(await pub.getBlockNumber()) - 2;
      c.status = 'ready'; onUpdate(true);
      log(`chain: room ${room.code} host ${to} ready on mainnet with own stock (${room._plan.approvals.map(a => a.ticker).join(' ')}, nothing sent)`);
      return { to, mode: 'tokens', ethBal: formatUnits(eth, 18), txs: [] };
    }
    if (room._plan.mode === 'tokens') await plan(room, room._plan.base); // switched back to USDC: the game's own draw again
    const ce = capErr(room._plan.gifts); if (ce) throw userErr(ce);
    if (!planFresh(room)) await replan(room, { allowed: true });
    if (room._plan.draft || !room._plan.minOut) throw userErr('Could not get a price for one of the stocks. Try again.');
    const need = BigInt(room._plan.total);
    const [usd, eth] = await Promise.all([pub.readContract({ address: dep.usdc, abi: ABI, functionName: 'balanceOf', args: [to] }), pub.getBalance({ address: to })]);
    c.hostUsdc = formatUnits(usd, 6);
    if (usd < need) throw userErr(`This wallet has ${usdOf(usd)} USDC on Base. The pot needs ${usdOf(need)}.`);
    if (eth === 0n) throw userErr('This wallet needs a little ETH on Base for gas.');
    room._plan.prepTx = []; room._plan.fromBlock = Number(await pub.getBlockNumber()) - 2;
    c.status = 'ready'; onUpdate(true);
    log(`chain: room ${room.code} host ${to} ready on mainnet (usdc ${c.hostUsdc}, nothing sent)`);
    return { to, usdcBal: c.hostUsdc, ethBal: formatUnits(eth, 18), txs: [] };
  }

  /** Check a PotOpened log against the plan: host, room, total, token order, amounts >= minOut. */
  async function verifyPot(room, ev, escrow = escrowOf(room)) {
    const p = room._plan, a = ev.args;
    if (a.room !== p.roomId) return 'wrong room';
    if (room.host.chain.hostAddr && a.host.toLowerCase() !== room.host.chain.hostAddr.toLowerCase()) return 'opened by another address ' + a.host;
    // tokens pots: the escrow's total is the USDC value at the spot of the tx, so only the raw amounts are compared (minOut = amounts)
    if ((p.mode !== 'tokens' && a.total !== BigInt(p.total)) || Number(a.gifts) !== p.stocks.length) return 'amounts do not match the plan';
    const gs = await pub.readContract({ address: escrow, abi: ABI, functionName: 'getGifts', args: [a.potId] });
    for (let i = 0; i < gs.length; i++) {
      if (gs[i].token.toLowerCase() !== p.stocks[i].toLowerCase()) return 'stocks do not match the plan';
      if (gs[i].amount < BigInt(p.minOut[i])) return 'gift ' + i + ' below minOut';
    }
    return null;
  }
  /** Host flow: poll for the host's PotOpened(room) and verify it. Resolves potId, rejects on timeout /
   *  cancel. room._plan.tx (if the client reported it) is checked first for a quick revert signal. */
  /* Audit F-08: anyone can park a room in 'ready' (the allowlisted host address is public), and every watcher polls
   * eth_getLogs. Two brakes: (1) all watchers share one poll gate, so together they poll no faster than
   * HOST_WATCH_ACTIVE (3) watchers would, however many there are; (2) at most HOST_WATCH_MAX watchers (mainnet 8,
   * 0 = no limit): a new one pushes out the oldest that is still only 'ready', else the oldest watching for over
   * 3 minutes (its host reconnects the wallet; a pot that lands anyway is refunded by refundOrphans). Nobody is locked out by somebody else's idle rooms. */
  const WATCH_ACTIVE = Math.max(1, +(env.HOST_WATCH_ACTIVE ?? 3)), WATCH_MAX = +(env.HOST_WATCH_MAX ?? (MAINNET ? 8 : 0));
  const watchers = new Map(); // room -> {at, onUpdate}
  let gate = Promise.resolve();
  const pollSlot = everyMs => { const turn = gate; gate = turn.then(() => sleep(everyMs / WATCH_ACTIVE)); return turn; };
  function watchHost(room, onUpdate, { timeoutMs = 30 * 60e3, everyMs = +(env.FUND_POLL_MS || 2500) } = {}) {
    if (funding.has(room)) return funding.get(room);
    const fail = p => p.catch(e => {
      if (funding.get(room) === p) funding.delete(room);
      if (watchers.get(room) === me) watchers.delete(room);
      if (!e.quiet) { log('chain: host funding failed for ' + room.code + ': ' + e.message); if (typeof room.host.chain === 'object' && room.host.chain.potId == null) { room.host.chain.status = 'awaiting'; room.host.chain.err = e.message; } onUpdate(true); }
    });
    const me = { at: Date.now(), onUpdate };
    if (WATCH_MAX > 0 && watchers.size >= WATCH_MAX) {
      // oldest idle ('ready') room first; else one that claims its pot was sent over 3 minutes ago (Base confirms in seconds)
      const byAge = [...watchers].sort((a, b) => a[1].at - b[1].at);
      const [old, w] = byAge.find(([r]) => r.host?.chain?.status === 'ready') || byAge.find(([, x]) => Date.now() - x.at > 180e3) || [];
      if (!old) { const p = Promise.reject(new Error('Too many pots are being funded right now. Try again in a minute.')); fail(p); return p; }
      watchers.delete(old); funding.delete(old);
      old.host.chain.status = 'awaiting'; old.host.chain.err = 'Connect your wallet again';
      log(`chain: room ${old.code} funding watch dropped (${WATCH_MAX} rooms waiting for a pot)`);
      try { w.onUpdate(true); } catch {}
    }
    watchers.set(room, me);
    const p = (async () => {
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        await pollSlot(everyMs);
        const c = room.host.chain;
        if (watchers.get(room) !== me || typeof c !== 'object' || !room._plan || !['ready', 'confirming'].includes(c.status)) throw Object.assign(new Error('funding stopped'), { quiet: true });
        try {
          const evs = await findLogs('PotOpened', { room: room._plan.roomId }, room._plan.fromBlock, room._plan.escrow);
          for (const ev of evs) {
            if (room._refunds?.[String(ev.args.potId)]) continue; // already being refunded as an orphan
            const bad = await verifyPot(room, ev, room._plan.escrow);
            if (bad) { log(`chain: room ${room.code} pot ${ev.args.potId} rejected: ${bad}`); c.err = 'That pot does not match this game (' + bad + ')'; onUpdate(true); continue; }
            if (watchers.get(room) !== me) throw Object.assign(new Error('funding stopped'), { quiet: true });
            watchers.delete(room);
            room._fund = { roomId: room._plan.roomId, fromBlock: room._plan.fromBlock, tx: ev.transactionHash, at: Date.now() };
            return setFunded(room, ev.args.potId, ev.transactionHash, onUpdate);
          }
          if (room._plan.tx) {
            const r = await pub.getTransactionReceipt({ hash: room._plan.tx }).catch(() => null);
            if (r && r.status !== 'success') { room._plan.tx = null; c.status = 'ready'; c.err = 'The wallet transaction failed. Try again.'; onUpdate(true); }
          }
        } catch (e) { if (e.quiet) throw e; log('chain: watch error ' + (e.shortMessage || e.message) + (e.details ? ' (' + String(e.details).slice(0, 160) + ')' : '')); }
        await sleep(everyMs);
      }
      throw new Error('Funding timed out. Try again.');
    })();
    funding.set(room, p);
    fail(p);
    return p;
  }
  /** Host cancelled funding: forget the plan watcher. */
  function stopWatch(room) { if (room.host?.chain?.potId == null) { funding.delete(room); watchers.delete(room); } }

  /* ---------------- sponsored demo pot (relayer funds it) ---------------- */
  // room._fund = {roomId, fromBlock, tx} is persisted (onUpdate(true) = write to disk now)
  // BEFORE openPot is sent and again right after, so a restart can find the pot instead of paying twice.
  async function openPot(room, onUpdate) {
    if (MAINNET) throw userErr('Demo pots are off on mainnet. Fund the pot from your own wallet.');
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
    if (MAINNET) return false; // no sponsored pots with real money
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
    if (MAINNET) return false; // the relayer never opens pots on mainnet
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
  const doneFrom = (room, giftId, log_) => ({ status: 'done', tx: log_.transactionHash, url: txUrl(log_.transactionHash), to: log_.args.to, symbol: symbolOf(room.gifts[giftId].ticker), amount: fmtStock(log_.args.token, log_.args.amount) });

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
    return { tx: h, url: txUrl(h), to, potId, token: ev.args.token, symbol: symbolOf(ticker), amount: fmtStock(ev.args.token, ev.args.amount) };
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
    const bot = pid => room.players.find(p => p.id === pid)?.bot; // audit F-11: a bot's gift goes back too, nobody can claim it
    const ids = room.gifts.map((g, i) => (!g.open || (g.owner && bot(g.owner)) ? i : -1)).filter(i => i >= 0);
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
      if (g.claimed) { x.done = true; x.amount = fmtStock(g.token, g.amount); x.note = 'already claimed'; continue; }
      const sig = await signClaim(escrow, potId, i, to);
      x.tx = await send({ address: escrow, abi: ABI, functionName: 'claim', args: [BigInt(potId), BigInt(i), to, sig], gas: MAINNET ? 300_000n : 150_000n });
      x.url = txUrl(x.tx); onUpdate(true);
      waits.push([x, null]);
    }
    for (const [x, rc0] of waits) {
      const rc = rc0 || await mined(x.tx);
      const ev = parseEventLogs({ abi: ABI, logs: rc.logs, eventName: 'GiftClaimed' })[0];
      x.done = true; if (ev) x.amount = fmtStock(ev.args.token, ev.args.amount);
    }
    r.status = 'done';
    log(`chain: room ${room.code} returned ${ids.length} unopened gift(s) to host ${to}: ${r.gifts.map(x => x.tx).filter(Boolean).join(' ')}`);
    onUpdate(true);
    return r;
  }

  /* Audit F-06: every roomId handed to a wallet is remembered (room._issued). A pot opened for one of them that the
   * server did not adopt (host cancelled after the wallet sent it, plan refreshed, tx landed after the watch, a double
   * send) would sit in the escrow until the 14 day reclaim. refundOrphans() sends it straight back to Pot.host, gift by
   * gift, with oracle-signed claims paid by the relayer. State: room._refunds[potId] = {status, to, txs}. */
  async function issued(room, roomId) {
    const list = room._issued ||= [];
    if (list.some(x => x.roomId === roomId)) return;
    let fromBlock = null; try { fromBlock = Number(await pub.getBlockNumber()) - 5; } catch {}
    list.push({ roomId, escrow: dep.escrow, fromBlock, at: Date.now() });
    if (list.length > 40) list.splice(0, list.length - 40);
  }
  const refunding = new Set();
  async function refundOrphans(room, onUpdate) {
    const adopted = room.host?.chain?.potId != null ? String(room.host.chain.potId) : null;
    const done = room._refunds ||= {};
    for (const it of room._issued || []) {
      const evs = await findLogs('PotOpened', { room: it.roomId }, it.fromBlock, it.escrow);
      for (const ev of evs) {
        const potId = ev.args.potId, key = String(potId);
        if (key === adopted || done[key]?.status === 'done' || refunding.has(key)) continue;
        // the live plan's own pot: leave it to the watcher unless it is rejected or nobody is watching any more
        if (adopted == null && room._plan?.roomId === it.roomId && (funding.has(room) || ['ready', 'confirming'].includes(room.host?.chain?.status))
          && !(await verifyPot(room, ev, it.escrow))) continue;
        refunding.add(key);
        try {
          const pot = await pub.readContract({ address: it.escrow, abi: ABI, functionName: 'getPot', args: [potId] });
          const gs = await pub.readContract({ address: it.escrow, abi: ABI, functionName: 'getGifts', args: [potId] });
          const to = getAddress(pot.host), rec = done[key] ||= { status: 'pending', to, txs: [], at: Date.now() };
          onUpdate(true);
          for (let i = 0; i < gs.length; i++) {
            if (gs[i].claimed) continue;
            const sig = await signClaim(it.escrow, potId, i, to);
            const h = await send({ address: it.escrow, abi: ABI, functionName: 'claim', args: [potId, BigInt(i), to, sig], gas: MAINNET ? 300_000n : 150_000n });
            rec.txs.push(h); onUpdate(true);
            await mined(h);
          }
          rec.status = 'done';
          log(`chain: room ${room.code} orphan pot ${key} refunded to host ${to}: ${rec.txs.join(' ')}`);
          onUpdate(true);
        } catch (e) { log(`chain: orphan pot ${key} refund failed: ${e.shortMessage || e.message}`); }
        finally { refunding.delete(key); }
      }
    }
  }
  const ORPHAN_MS = +(env.ORPHAN_WATCH_MS || 3 * 3600e3); // how long a room is scanned (and kept in memory) after its last plan
  const orphanWatch = room => (room._issued || []).some(x => Date.now() - x.at < ORPHAN_MS);

  /** Oracle ticket that lets the pot host cancel (refund every gift) while the game is not over and
   *  nothing was claimed. The caller enforces "game not over". Returns {escrow, potId, sig, data}. */
  async function cancelTicket(room) {
    const potId = room.host?.chain?.potId;
    if (potId == null) throw new Error('No pot to cancel');
    const escrow = escrowOf(room);
    if ((await pub.readContract({ address: escrow, abi: ABI, functionName: 'claimedCount', args: [BigInt(potId)] })) > 0n) throw new Error('Someone already claimed. The pot cannot be cancelled.');
    if ((await versionOf(escrow)) >= 6) {
      // deadline on the chain's clock: the escrow compares it with block.timestamp (a wrong server clock must not stretch it)
      const deadline = Number((await pub.getBlock({ blockTag: 'latest' })).timestamp) + CANCEL_TTL_S;
      const sig = await signCancel(escrow, potId, deadline);
      return { escrow, potId, sig, chainId, deadline, args: [BigInt(potId), BigInt(deadline), sig], data: encodeFunctionData({ abi: ABI, functionName: 'cancel', args: [BigInt(potId), BigInt(deadline), sig] }) };
    }
    const sig = await signCancel(escrow, potId);
    return { escrow, potId, sig, chainId, args: [BigInt(potId), sig], data: encodeFunctionData({ abi: ABI, functionName: 'cancel', args: [BigInt(potId), sig] }) };
  }
  /** Sponsored pots: the relayer is the pot host and cancels itself. */
  async function cancelSponsored(room) {
    if (MAINNET) throw userErr('There are no sponsored pots on mainnet');
    const t = await cancelTicket(room);
    const h = await send({ address: t.escrow, abi: ABI, functionName: 'cancel', args: t.args });
    await mined(h); return { tx: h, url: txUrl(h) };
  }
  async function isCancelled(room) {
    const potId = room.host?.chain?.potId; if (potId == null) return false;
    return pub.readContract({ address: escrowOf(room), abi: ABI, functionName: 'cancelled', args: [BigInt(potId)] }).catch(() => false);
  }

  const hostOf = u => { try { return new URL(u).host; } catch { return '?'; } };
  log(`chain: ${dep.name} (${chainId}) escrow ${dep.escrow} v${dep.escrowVersion || 2} relayer ${account.address} oracle ${oracles.map(o => o.address).join(', ')} rpc ${rpcs.map(hostOf).join(' > ')}`);
  return {
    mainnet: MAINNET, tickers, capErr, hostAllowed, planFresh, replan, holdings, planTokens, netCalls, tokensOk: () => tokensOk, refreshCaps, fmtStock, caps: () => ({ ...caps }),
    refundOrphans, orphanWatch, watching: () => watchers.size, simSwaps, lazyPlan: () => MAINNET && caps.allowlistOn,
    info, plan, hostCalls, prepareHost, watchHost, stopWatch, fundRoom, recoverFunding, claim, claimStatus, returnLeftovers, cancelTicket, cancelSponsored, isCancelled,
    escrowOf, versionOf, escIdx, giftOfIdx, txUrl, isReady: () => ready && v3, address: account.address, oracles: () => oracles.map(o => o.address), oracleOk: () => oracleOk, checkOracle, chainId,
    isFunding: room => funding.has(room) || room.host?.chain?.potId != null,
    isAddress: a => typeof a === 'string' && isAddress(a, { strict: false }) && !/^0x0{40}$/i.test(a),
    /** Why a (well-formed) address must not receive a gift: 'checksum' = mixed case whose EIP-55 checksum is wrong (a
     *  typed or damaged address: the stock would go to nobody), 'contract' = one of the game's own contracts or tokens
     *  (pasted from a block explorer by mistake: the stock would be stuck there). null = fine. */
    addrProblem: a => {
      const h = String(a).slice(2);
      if (h !== h.toLowerCase() && h !== h.toUpperCase() && !isAddress(a, { strict: true })) return 'checksum';
      const own = [dep.escrow, dep.router, dep.usdc, ...(dep.legacyEscrows || []).map(x => x.address), ...Object.values(dep.stocks || {}).flatMap(s => [s.address, s.pool])];
      return own.some(x => typeof x === 'string' && x.toLowerCase() === String(a).toLowerCase()) ? 'contract' : null;
    },
  };
}
