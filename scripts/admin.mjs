// Owner actions on the Stockjack escrow, signed with the OWNER key (audit F-05). Run by hand; the server never loads this key.
//
//   node scripts/admin.mjs status                              who is owner / oracle, pause, caps, invite list (reads only)
//   node scripts/admin.mjs pause | unpause                     setOpenPaused: the kill switch for NEW pots (claims, cancels
//                                                              and reclaims of open pots keep working)
//   node scripts/admin.mjs caps [--max-pot 50] [--max-gift 20] caps in USDC dollars (0 = no cap)
//   node scripts/admin.mjs allowlist on | off                  invite-only switch
//   node scripts/admin.mjs allow 0xHost[,0xHost...]            invite hosts          (disallow ... removes them)
// Options: --send (default is a DRY RUN: every call is simulated from the owner address, nothing is sent)
//          --escrow <address | all>   default: the current escrow of the chain file; a legacyEscrows[] address or `all`
//          --key FILE                 owner key file
// --send to a non-local RPC needs CONFIRM_MAINNET=1.
// Env: CHAIN_ID (default 8453), RPC_URL (default https://mainnet.base.org for 8453), CHAIN_FILE (default chain/<id>.json),
//      owner key: --key, else STOCKJACK_OWNER_KEY_FILE, else ~/.stockjack/<net>-owner.key (made by rotate-keys.mjs), else
//      (before the rotation) the old single key STOCKJACK_KEY_FILE / ~/.stockjack/mainnet.key. Never printed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, http, parseAbi, isAddress, getAddress, parseUnits, formatUnits, formatEther } from 'viem';
import { readAccount } from '../server/keys.mjs';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const die = m => { console.error('admin: ' + m); process.exit(1); };
const argv = process.argv.slice(2), opt = {}, pos = [], VAL = ['--escrow', '--key', '--max-pot', '--max-gift'];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--send' || a === '--dry-run') opt[a] = true;
  else if (VAL.includes(a)) { if (argv[i + 1] == null || argv[i + 1].startsWith('--')) die(a + ' needs a value'); opt[a] = argv[++i]; }
  else if (a.startsWith('--')) die('unknown option ' + a + '. See the header of scripts/admin.mjs');
  else pos.push(a);
}
if (opt['--send'] && opt['--dry-run']) die('pick one of --dry-run and --send');
const SEND = !!opt['--send'], cmd = pos[0];
const CMDS = ['status', 'pause', 'unpause', 'caps', 'allowlist', 'allow', 'disallow'];
if (!CMDS.includes(cmd)) die('usage: node scripts/admin.mjs <' + CMDS.join(' | ') + '> [--send]. See the header of scripts/admin.mjs');

const chainId = +(process.env.CHAIN_ID || 8453), MAINNET = chainId === 8453;
const RPC = process.env.RPC_URL || (MAINNET ? 'https://mainnet.base.org' : chainId === 84532 ? 'https://sepolia.base.org' : 'http://127.0.0.1:8545');
const LOCAL = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(RPC);
if (SEND && !LOCAL && process.env.CONFIRM_MAINNET !== '1') die(RPC + ' is not a local RPC. Set CONFIRM_MAINNET=1 to send with real funds.');
const depFile = process.env.CHAIN_FILE ? path.resolve(process.env.CHAIN_FILE) : path.join(DIR, 'chain', chainId + '.json');
let dep; try { dep = JSON.parse(fs.readFileSync(depFile, 'utf8')); } catch { die('cannot read the deployment file ' + depFile); }
if (dep.chainId && +dep.chainId !== chainId) die(`deployment file is for chain ${dep.chainId}, CHAIN_ID is ${chainId}`);

const current = getAddress(dep.escrow), legacy = (dep.legacyEscrows || []).map(x => getAddress(x.address));
let targets = [current];
if (opt['--escrow'] === 'all') targets = [current, ...legacy];
else if (opt['--escrow']) {
  if (!isAddress(opt['--escrow'], { strict: false })) die('--escrow is not an address (or `all`)');
  const e = getAddress(opt['--escrow'].toLowerCase());
  if (![current, ...legacy].includes(e)) die(e + ' is not an escrow of ' + depFile);
  targets = [e];
}

/* ---- what to call (checked before any key or network use) ---- */
const usd = (f) => { const v = opt[f]; if (!/^\d+(\.\d{1,6})?$/.test(v)) die(f + ' takes dollars, e.g. 50 or 12.5'); return parseUnits(v, 6); };
const hosts = () => { const l = (pos[1] || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!l.length || pos.length !== 2) die(cmd + ' takes one argument: an address or a comma list of addresses');
  for (const a of l) if (!isAddress(a, { strict: false }) || /^0x0{40}$/i.test(a)) die(a + ' is not an address');
  return [...new Set(l.map(a => getAddress(a.toLowerCase())))]; };
let calls = []; // [functionName, args, label, alreadyDone(state)]
if (cmd === 'pause' || cmd === 'unpause') { if (pos.length !== 1) die(cmd + ' takes no argument'); const v = cmd === 'pause'; calls = [['setOpenPaused', [v], `setOpenPaused(${v})`, s => s.paused === v]]; }
else if (cmd === 'caps') {
  if (pos.length !== 1 || (opt['--max-pot'] == null && opt['--max-gift'] == null)) die('caps needs --max-pot and / or --max-gift (dollars)');
  if (opt['--max-pot'] != null) { const v = usd('--max-pot'); calls.push(['setMaxPot', [v], `setMaxPot(${v}) = $${formatUnits(v, 6)}`, s => s.maxPot === v]); }
  if (opt['--max-gift'] != null) { const v = usd('--max-gift'); calls.push(['setMaxGift', [v], `setMaxGift(${v}) = $${formatUnits(v, 6)}`, s => s.maxGift === v]); }
} else if (cmd === 'allowlist') { if (pos.length !== 2 || !['on', 'off'].includes(pos[1])) die('allowlist takes on or off'); const v = pos[1] === 'on'; calls = [['setAllowlistOn', [v], `setAllowlistOn(${v})`, s => s.allowlistOn === v]]; }
else if (cmd === 'allow' || cmd === 'disallow') { const v = cmd === 'allow'; calls = hosts().map(h => ['setHostAllowed', [h, v], `setHostAllowed(${h}, ${v})`, null, h]); }
else if (pos.length !== 1) die('status takes no argument');
if (cmd !== 'caps' && (opt['--max-pot'] != null || opt['--max-gift'] != null)) die('--max-pot / --max-gift belong to the caps command');

const ABI = parseAbi(['function owner() view returns (address)', 'function oracle() view returns (address)', 'function VERSION() view returns (uint256)',
  'function openPaused() view returns (bool)', 'function allowlistOn() view returns (bool)', 'function hostAllowed(address) view returns (bool)',
  'function maxPot() view returns (uint256)', 'function maxGift() view returns (uint256)', 'function potCount() view returns (uint256)',
  'function setOpenPaused(bool v)', 'function setAllowlistOn(bool v)', 'function setHostAllowed(address host, bool v)', 'function setMaxPot(uint256 v)', 'function setMaxGift(uint256 v)']);
const chain = { id: chainId, name: dep.name || 'chain ' + chainId, nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 2, timeout: 20_000 }) });
const short = e => e?.shortMessage || e?.message || String(e);
const got = await pub.getChainId().catch(e => die('rpc unreachable: ' + short(e)));
if (got !== chainId) die(`rpc is chain ${got}, expected ${chainId} (set CHAIN_ID)`);
const rd = (address, functionName, args = []) => pub.readContract({ address, abi: ABI, functionName, args });
const state = async a => { const [owner, oracle, paused, allowlistOn, maxPot, maxGift, pots] = await Promise.all([rd(a, 'owner'), rd(a, 'oracle'), rd(a, 'openPaused'), rd(a, 'allowlistOn'), rd(a, 'maxPot'), rd(a, 'maxGift'), rd(a, 'potCount')]);
  return { owner: getAddress(owner), oracle: getAddress(oracle), paused, allowlistOn, maxPot, maxGift, pots }; };
const show = (a, s) => console.log(`${a === current ? 'escrow' : 'legacy escrow'} ${a}\n  owner ${s.owner}  oracle ${s.oracle}\n  new pots ${s.paused ? 'PAUSED' : 'open'}  invite list ${s.allowlistOn ? 'ON' : 'off'}  max pot $${formatUnits(s.maxPot, 6)}  max gift $${formatUnits(s.maxGift, 6)}  pots so far ${s.pots}`);

console.log(`${cmd === 'status' ? 'STATUS' : SEND ? 'SEND' : 'DRY RUN'}  chain ${chainId} ${LOCAL ? '(local rpc)' : '(PUBLIC RPC)'}`);
if (cmd === 'status') {
  for (const a of [current, ...legacy].filter(a => !opt['--escrow'] || targets.includes(a))) {
    const s = await state(a); show(a, s);
    if (a === current) for (const h of dep.hosts || []) console.log(`  host ${h} ${(await rd(a, 'hostAllowed', [getAddress(h)])) ? 'invited' : 'NOT invited'}`);
  }
  if (dep.router) console.log(`router ${dep.router}  owner ${await rd(getAddress(dep.router), 'owner')}`);
  process.exit(0);
}

const own = path.join(os.homedir(), '.stockjack', (MAINNET ? 'mainnet' : 'chain' + chainId) + '-owner.key');
const keyFile = opt['--key'] || process.env.STOCKJACK_OWNER_KEY_FILE || (fs.existsSync(own) ? own : process.env.STOCKJACK_KEY_FILE || path.join(os.homedir(), MAINNET ? '.stockjack/mainnet.key' : '.stockjack/relayer.key'));
let account; try { account = readAccount(keyFile); } catch (e) { die(e.message); }
const wallet = createWalletClient({ account, chain, transport: http(RPC, { retryCount: 1, timeout: 20_000 }) });
console.log(`owner key ${keyFile} -> ${account.address}  balance ${formatEther(await pub.getBalance({ address: account.address }))} ETH`);

let fails = 0, sent = 0;
for (const a of targets) {
  const s = await state(a); show(a, s);
  if (s.owner !== account.address) { console.log(`  FAIL this key is not the owner of ${a} (owner is ${s.owner}). Nothing sent for it.`); fails++; continue; }
  for (const [functionName, args, label, done, host] of calls) {
    if (host ? (await rd(a, 'hostAllowed', [host])) === args[1] : done(s)) { console.log(`  ${label}: already so, nothing to send`); continue; }
    const call = { address: a, abi: ABI, functionName, args, account };
    try { await pub.simulateContract(call); } catch (e) { console.log(`  FAIL ${label} would revert: ${short(e)}`); fails++; continue; }
    if (!SEND) { console.log(`  would send ${label} from ${account.address} (simulation ok)`); continue; }
    try {
      const h = await wallet.writeContract(call), r = await pub.waitForTransactionReceipt({ hash: h, timeout: 180_000 });
      if (r.status !== 'success') throw new Error('transaction reverted ' + h);
      console.log(`  ${label} mined in block ${r.blockNumber} (${h})`); sent++;
    } catch (e) { console.log(`  FAIL ${label}: ${short(e)}`); fails++; }
  }
  if (sent) show(a, await state(a));
}
console.log(fails ? `\n${fails} call(s) FAILED.${SEND ? '' : ' Nothing sent.'}` : SEND ? `\ndone, ${sent} transaction(s) sent.` : '\ndry run ok. Nothing sent. Run again with --send to do it.');
process.exit(fails ? 1 : 0);
