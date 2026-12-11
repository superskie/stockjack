// Return every unclaimed gift of one pot to the pot's host (Pot.host), gift by gift, with oracle-signed claims
// paid by the relayer. Same signing as server/chain.mjs (EIP-712 Claim(potId, giftIdx, to), domain Stockjack / 1).
// The escrow's claim() only needs the oracle signature, so this works on any escrow version (v3..v6) and at any time.
// It can only ever send a gift to Pot.host as stored on chain: there is no address argument.
//
//   node scripts/refund-pot.mjs <escrow> <potId>             dry run (default): reads, signs, simulates, sends nothing
//   node scripts/refund-pot.mjs <escrow> <potId> --send      sends one claim per unclaimed gift, waits for each
//
// Env: RPC_URL (default https://mainnet.base.org when CHAIN_ID=8453, like the server), CHAIN_ID (default 8453),
//      STOCKJACK_KEY_FILE (default ~/.stockjack/mainnet.key for 8453, ~/.stockjack/relayer.key otherwise; never printed),
//      or the split keys of server/keys.mjs: STOCKJACK_ORACLE_KEY_FILE (one file or a comma list: the key that matches
//      Pot.oracle signs) and STOCKJACK_RELAYER_KEY_FILE (sends and pays gas).
// --send to a non-local RPC needs CONFIRM_MAINNET=1 (real funds).
// Note: the relayer key is the running server's relayer too. Run this while no game is claiming (the server retries once on a
// nonce clash, this script sends one tx at a time and waits for each receipt).
import { createPublicClient, createWalletClient, http, parseAbi, isAddress, getAddress, hashTypedData, parseEventLogs, formatUnits } from 'viem';
import { loadKeys } from '../server/keys.mjs';

const args = process.argv.slice(2), flags = args.filter(a => a.startsWith('--')), pos = args.filter(a => !a.startsWith('--'));
const die = m => { console.error('refund-pot: ' + m); process.exit(1); };
const bad = flags.find(f => !['--dry-run', '--send'].includes(f));
if (bad || pos.length !== 2 || !isAddress(pos[0]) || !/^\d+$/.test(pos[1])) die('usage: node scripts/refund-pot.mjs <escrow> <potId> [--dry-run | --send]' + (bad ? ' (unknown flag ' + bad + ')' : ''));
if (flags.includes('--send') && flags.includes('--dry-run')) die('pick one of --dry-run and --send');
const SEND = flags.includes('--send');
const escrow = getAddress(pos[0]), potId = BigInt(pos[1]);
const chainId = +(process.env.CHAIN_ID || 8453), MAINNET = chainId === 8453;
const RPC = process.env.RPC_URL || (MAINNET ? 'https://mainnet.base.org' : chainId === 84532 ? 'https://sepolia.base.org' : 'http://127.0.0.1:8545');
const LOCAL = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(RPC);
if (SEND && !LOCAL && process.env.CONFIRM_MAINNET !== '1') die(RPC + ' is not a local RPC. Set CONFIRM_MAINNET=1 to send with real funds.');
let keys; try { keys = loadKeys(process.env, MAINNET); } catch (e) { die(/cannot read/.test(e.message) ? 'cannot read the key file (STOCKJACK_KEY_FILE)' : 'the key file does not hold a valid key'); }
const account = keys.relayer; // sends the claims, pays the gas

const ABI = parseAbi([
  'function claim(uint256 potId, uint256 giftIdx, address to, bytes sig)',
  'function claimDigest(uint256 potId, uint256 giftIdx, address to) view returns (bytes32)',
  'function getGifts(uint256 potId) view returns ((address token, uint256 amount, bool claimed)[])',
  'function getPot(uint256 potId) view returns ((address host, address oracle, bytes32 room, uint64 createdAt, uint256 total))',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function balanceOf(address) view returns (uint256)',
  'event GiftClaimed(uint256 indexed potId, uint256 indexed giftIdx, address indexed to, address token, uint256 amount)',
]);
const chain = { id: chainId, name: 'chain ' + chainId, nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 2, timeout: 20_000 }) });
const wallet = createWalletClient({ account, chain, transport: http(RPC, { retryCount: 1, timeout: 20_000 }) });
const short = e => e?.shortMessage || e?.message || String(e);

const got = await pub.getChainId().catch(e => die('rpc unreachable: ' + short(e)));
if (got !== chainId) die(`rpc is chain ${got}, expected ${chainId} (set CHAIN_ID)`);
if (((await pub.getCode({ address: escrow })) || '0x').length <= 2) die('no contract at ' + escrow);
const rd = (functionName, a = []) => pub.readContract({ address: escrow, abi: ABI, functionName, args: a });
const pot = await rd('getPot', [potId]).catch(e => die('getPot failed: ' + short(e)));
if (/^0x0{40}$/i.test(pot.host)) die(`pot ${potId} does not exist on ${escrow}`);
const host = getAddress(pot.host);
const gifts = await rd('getGifts', [potId]);
console.log(`${SEND ? 'SEND' : 'DRY RUN'}  chain ${chainId} ${LOCAL ? '(local rpc)' : '(PUBLIC RPC)'}  escrow ${escrow}  pot ${potId}`);
console.log(`pot host ${host}  pot oracle ${pot.oracle}  opened ${new Date(Number(pot.createdAt) * 1000).toISOString()}  gifts ${gifts.length}`);
const signer = keys.oracles.find(o => o.address === getAddress(pot.oracle));
console.log(signer && signer.address === account.address ? `signer / relayer ${account.address}` : `signer ${signer ? signer.address : '(none of ' + keys.oracles.map(o => o.address).join(', ') + ')'}  relayer ${account.address}`);
if (!signer) die('this key is not the oracle of that pot: its claims would be rejected (BadSig). Nothing sent.');

const types = { Claim: [{ name: 'potId', type: 'uint256' }, { name: 'giftIdx', type: 'uint256' }, { name: 'to', type: 'address' }] };
const domain = { name: 'Stockjack', version: '1', chainId, verifyingContract: escrow };
const meta = new Map();
const tokenOf = async t => { if (!meta.has(t)) meta.set(t, { symbol: await pub.readContract({ address: t, abi: ABI, functionName: 'symbol' }).catch(() => '?'), decimals: await pub.readContract({ address: t, abi: ABI, functionName: 'decimals' }).catch(() => 18) }); return meta.get(t); };
const todo = [];
for (let i = 0; i < gifts.length; i++) {
  const g = gifts[i], m = await tokenOf(g.token);
  console.log(`  gift ${i}: ${g.amount} raw ${m.symbol} (${formatUnits(g.amount, m.decimals)}) ${g.token}  ${g.claimed ? 'already claimed, skipped' : 'UNCLAIMED -> ' + host}`);
  if (!g.claimed) todo.push(i);
}
if (!todo.length) { console.log('nothing to refund: every gift of this pot is already claimed.'); process.exit(0); }

let fails = 0, sent = 0;
for (const i of todo) {
  const g = gifts[i], message = { potId, giftIdx: BigInt(i), to: host };
  // the digest we sign must be the one the escrow checks
  const digest = await rd('claimDigest', [potId, BigInt(i), host]);
  if (digest !== hashTypedData({ domain, types, primaryType: 'Claim', message })) { console.log(`  gift ${i}: FAIL digest mismatch with the escrow (wrong chain id or contract?)`); fails++; continue; }
  const sig = await signer.signTypedData({ domain, types, primaryType: 'Claim', message });
  const call = { address: escrow, abi: ABI, functionName: 'claim', args: [potId, BigInt(i), host, sig], account };
  try { await pub.simulateContract(call); } catch (e) { console.log(`  gift ${i}: FAIL simulation reverted: ${short(e)}`); fails++; continue; }
  if (!SEND) { console.log(`  gift ${i}: would send claim(${potId}, ${i}, ${host}, <oracle sig>) from ${account.address} (simulation ok)`); continue; }
  try {
    const before = await pub.readContract({ address: g.token, abi: ABI, functionName: 'balanceOf', args: [host] });
    const gas = (await pub.estimateContractGas(call)) * 3n / 2n + 50_000n;
    const h = await wallet.writeContract({ ...call, gas });
    console.log(`  gift ${i}: sent ${h}`);
    const r = await pub.waitForTransactionReceipt({ hash: h, timeout: 180_000 });
    if (r.status !== 'success') throw new Error('transaction reverted');
    const ev = parseEventLogs({ abi: ABI, logs: r.logs, eventName: 'GiftClaimed' })[0];
    const after = await pub.readContract({ address: g.token, abi: ABI, functionName: 'balanceOf', args: [host] });
    console.log(`  gift ${i}: mined in block ${r.blockNumber}, gas ${r.gasUsed}, ${ev ? ev.args.amount + ' raw to ' + ev.args.to : 'NO GiftClaimed event'} (host balance ${before} -> ${after})`);
    if (!ev || getAddress(ev.args.to) !== host) fails++; else sent++;
  } catch (e) { console.log(`  gift ${i}: FAIL ${short(e)}`); fails++; }
}
if (SEND) {
  const left = (await rd('getGifts', [potId])).filter(g => !g.claimed).length;
  console.log(`done: ${sent} gift(s) returned to ${host}, ${fails} failed, ${left} still unclaimed in the pot.`);
  process.exit(fails || left ? 1 : 0);
}
console.log(fails ? `dry run: ${fails} of ${todo.length} would FAIL. Nothing sent.` : `dry run ok: ${todo.length} gift(s) would go back to ${host}. Nothing sent. Run again with --send to do it.`);
process.exit(fails ? 1 : 0);
