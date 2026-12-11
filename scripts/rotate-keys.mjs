// Audit F-05: split the one hot key (owner + oracle + relayer) into three keys. Admin script, run by hand.
//
//   node scripts/rotate-keys.mjs [--dry-run | --send] [--only keys,fund,oracle,owner] [--fund-eth 0.0005] [--fund-owner-eth 0.0001]
//                                [--out-dir DIR] [--old-key FILE] [--owner 0x... --owner-confirm 0x...]
//
// Steps (each one is skipped when it is already done, so the script can be run again after a failure):
//   keys    make a new OWNER, ORACLE and RELAYER key in --out-dir (default ~/.stockjack): <net>-owner.key,
//           <net>-oracle.key, <net>-relayer.key, mode 600, never overwritten, never printed. Only the addresses are shown.
//   fund    send ETH from the old key: to the new relayer until it holds --fund-eth (claim gas), to the new owner until
//           it holds --fund-owner-eth (gas for scripts/admin.mjs: pause, caps, invite list). The oracle needs no ETH.
//   oracle  setOracle(new oracle) on the current escrow (chain file `escrow`) and on every legacyEscrows[] entry. Pots
//           opened BEFORE this keep the old oracle (Pot.oracle), so the server must keep the old key in its keyring:
//           see the env lines printed at the end.
//   owner   setOwner(new owner) on the escrow, every legacyEscrows[] entry and the router. LAST step: after it the old
//           key can change nothing. The new owner is the generated owner key file (read back from disk first, so the
//           key is known to exist). The server never loads it; scripts/admin.mjs does.
//           --owner X --owner-confirm X: hand ownership to an outside address instead (a wallet you hold elsewhere);
//           then no owner key file is made. Not reversible from this server.
// Default steps: all four. Recommended order on a live server:
//   1. --send --only keys,fund      2. put the new key files in the unit's env and restart the server
//   3. --send --only oracle         4. --send --only owner
// (the server refuses new pots while the escrow's oracle is a key it does not hold, so step 3 before step 2 only
//  pauses funding; it never strands a pot. Claims of older pots keep working through the old key in the keyring.)
//
// --dry-run is the default: reads, simulates every call, creates NO files (not-yet-existing keys are replaced by
// throwaway in-memory addresses for the simulation) and sends nothing. --send to a non-local RPC needs CONFIRM_MAINNET=1.
// Env: CHAIN_ID (default 8453), RPC_URL (default https://mainnet.base.org for 8453), CHAIN_FILE (default chain/<id>.json),
//      old key: --old-key, else STOCKJACK_KEY_FILE, else ~/.stockjack/mainnet.key (8453) or ~/.stockjack/relayer.key.
//      It must be the current owner for the oracle / owner steps. Never printed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, http, parseAbi, isAddress, getAddress, parseEther, formatEther } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { readAccount } from '../server/keys.mjs';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const die = m => { console.error('rotate-keys: ' + m); process.exit(1); };
const argv = process.argv.slice(2), opt = {}, VAL = ['--only', '--fund-eth', '--fund-owner-eth', '--owner', '--owner-confirm', '--out-dir', '--old-key'], FLAG = ['--dry-run', '--send'];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (FLAG.includes(a)) opt[a] = true;
  else if (VAL.includes(a)) { if (argv[i + 1] == null || argv[i + 1].startsWith('--')) die(a + ' needs a value'); opt[a] = argv[++i]; }
  else die('unknown argument ' + a + '. See the header of scripts/rotate-keys.mjs');
}
if (opt['--send'] && opt['--dry-run']) die('pick one of --dry-run and --send');
const SEND = !!opt['--send'];
const STEPS = ['keys', 'fund', 'oracle', 'owner'];
const only = opt['--only'] ? opt['--only'].split(',').map(s => s.trim()).filter(Boolean) : STEPS;
if (only.some(s => !STEPS.includes(s))) die('--only takes a comma list of ' + STEPS.join(', '));
const want = s => only.includes(s);

const chainId = +(process.env.CHAIN_ID || 8453), MAINNET = chainId === 8453;
const RPC = process.env.RPC_URL || (MAINNET ? 'https://mainnet.base.org' : chainId === 84532 ? 'https://sepolia.base.org' : 'http://127.0.0.1:8545');
const LOCAL = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(RPC);
if (SEND && !LOCAL && process.env.CONFIRM_MAINNET !== '1') die(RPC + ' is not a local RPC. Set CONFIRM_MAINNET=1 to send with real funds.');
const depFile = process.env.CHAIN_FILE ? path.resolve(process.env.CHAIN_FILE) : path.join(DIR, 'chain', chainId + '.json');
let dep; try { dep = JSON.parse(fs.readFileSync(depFile, 'utf8')); } catch { die('cannot read the deployment file ' + depFile); }
if (dep.chainId && +dep.chainId !== chainId) die(`deployment file is for chain ${dep.chainId}, CHAIN_ID is ${chainId}`);
const oldFile = opt['--old-key'] || process.env.STOCKJACK_KEY_FILE || path.join(os.homedir(), MAINNET ? '.stockjack/mainnet.key' : '.stockjack/relayer.key');
let old; try { old = readAccount(oldFile); } catch (e) { die(e.message); }
const outDir = path.resolve(opt['--out-dir'] || path.join(os.homedir(), '.stockjack')), net = MAINNET ? 'mainnet' : 'chain' + chainId;
const files = { owner: path.join(outDir, net + '-owner.key'), oracle: path.join(outDir, net + '-oracle.key'), relayer: path.join(outDir, net + '-relayer.key') };

let extOwner = null; // an outside owner address instead of a generated owner key
if (opt['--owner'] || opt['--owner-confirm']) {
  const o = opt['--owner'], c = opt['--owner-confirm'];
  if (!o) die('--owner-confirm without --owner');
  if (!isAddress(o) || /^0x0{40}$/i.test(o)) die('--owner is not a valid address (use the checksummed form)');
  if (!c || c !== o) die('--owner-confirm must repeat --owner exactly. Handing ownership to an outside address cannot be undone from here.');
  extOwner = getAddress(o);
}
const eth = f => { try { const v = parseEther(String(opt[f] ?? '0')); if (v < 0n) throw 0; return v; } catch { die(f + ' is not a number'); } };
const fundWei = eth('--fund-eth'), fundOwnerWei = eth('--fund-owner-eth');
if (extOwner && fundOwnerWei) die('--fund-owner-eth only funds the generated owner key, not an outside --owner');
const ROLES = extOwner ? ['oracle', 'relayer'] : ['owner', 'oracle', 'relayer'];

const ABI = parseAbi(['function owner() view returns (address)', 'function oracle() view returns (address)', 'function setOracle(address o)', 'function setOwner(address o)', 'function VERSION() view returns (uint256)']);
const chain = { id: chainId, name: dep.name || 'chain ' + chainId, nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 2, timeout: 20_000 }) });
const wallet = createWalletClient({ account: old, chain, transport: http(RPC, { retryCount: 1, timeout: 20_000 }) });
const short = e => e?.shortMessage || e?.message || String(e);
const got = await pub.getChainId().catch(e => die('rpc unreachable: ' + short(e)));
if (got !== chainId) die(`rpc is chain ${got}, expected ${chainId} (set CHAIN_ID)`);
const rd = (address, functionName) => pub.readContract({ address, abi: ABI, functionName });
const mined = async h => { const r = await pub.waitForTransactionReceipt({ hash: h, timeout: 180_000 }); if (r.status !== 'success') throw new Error('transaction reverted ' + h); return r; };

const escrow = getAddress(dep.escrow), router = getAddress(dep.router);
const legacy = (dep.legacyEscrows || []).map(x => getAddress(x.address));
for (const a of [escrow, router, ...legacy]) if (((await pub.getCode({ address: a })) || '0x').length <= 2) die('no contract at ' + a);
console.log(`${SEND ? 'SEND' : 'DRY RUN'}  chain ${chainId} ${LOCAL ? '(local rpc)' : '(PUBLIC RPC)'}  steps: ${STEPS.filter(want).join(', ')}`);
console.log(`old key ${old.address}  balance ${formatEther(await pub.getBalance({ address: old.address }))} ETH`);
console.log(`escrow ${escrow}  owner ${await rd(escrow, 'owner')}  oracle ${await rd(escrow, 'oracle')}`);
for (const l of legacy) console.log(`legacy escrow ${l}  owner ${await rd(l, 'owner')}  oracle ${await rd(l, 'oracle')}`);
console.log(`router ${router}  owner ${await rd(router, 'owner')}`);

/* ---------------- keys ---------------- */
const acct = {}; let pretend = false;
for (const role of ROLES) {
  const f = files[role];
  if (fs.existsSync(f)) {
    try { acct[role] = readAccount(f); } catch (e) { die(e.message); }
    const mode = fs.statSync(f).mode & 0o777;
    if (mode & 0o077) { if (SEND && want('keys')) fs.chmodSync(f, 0o600); console.log(`keys: WARNING ${f} was readable by others (mode ${mode.toString(8)})${SEND && want('keys') ? ', set to 600' : ''}`); }
    console.log(`keys: ${role} key file exists, reused: ${f} -> ${acct[role].address}`);
  } else if (!want('keys')) die(`${f} does not exist. Run the keys step first (--only keys).`);
  else if (SEND) {
    fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
    let k = generatePrivateKey();
    const fd = fs.openSync(f, 'wx', 0o600); // wx: never overwrite an existing key
    try { fs.writeSync(fd, k + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.chmodSync(f, 0o600);
    acct[role] = privateKeyToAccount(k); k = null;
    if (readAccount(f).address !== acct[role].address) die('read-back of ' + f + ' failed');
    console.log(`keys: NEW ${role} key written to ${f} (mode 600) -> ${acct[role].address}`);
  } else {
    acct[role] = privateKeyToAccount(generatePrivateKey()); pretend = true; // in memory only, gone when this run ends
    console.log(`keys: would create ${f}. For this dry run a THROWAWAY ${role} address stands in: ${acct[role].address} (the real one will differ)`);
  }
}
const newOracle = acct.oracle.address, newRelayer = acct.relayer.address, newOwner = extOwner || acct.owner.address;
if (new Set([newOwner, newOracle, newRelayer, old.address]).size !== 4) die(extOwner && [newOracle, newRelayer, old.address].includes(extOwner) ? '--owner is one of the hot keys (oracle, relayer or the old key). The owner must be a separate key.' : 'the owner key, the oracle key, the relayer key and the old key must be four different keys');

let fails = 0, changed = false;
/* ---------------- fund ---------------- */
if (want('fund')) {
  const reserve = parseEther('0.00003'); // gas for these transfers and the setOracle / setOwner calls
  for (const [who, to, target, why] of [['relayer', newRelayer, fundWei, '--fund-eth). The new relayer needs ETH for claim gas before the server uses it.'], ...(extOwner ? [] : [['owner', newOwner, fundOwnerWei, '--fund-owner-eth). The new owner needs ETH before scripts/admin.mjs can send anything.']])]) {
    const cur = await pub.getBalance({ address: to }), need = target > cur ? target - cur : 0n;
    if (target === 0n) console.log(`fund: ${who} skipped (no ${why}`);
    else if (need === 0n) console.log(`fund: new ${who} already holds ${formatEther(cur)} ETH, nothing to send`);
    else {
      const have = await pub.getBalance({ address: old.address });
      if (have < need + reserve) { console.log(`fund: FAIL the old key holds ${formatEther(have)} ETH, the ${who} needs ${formatEther(need + reserve)} (amount + a little gas)`); fails++; }
      else if (!SEND) console.log(`fund: would send ${formatEther(need)} ETH from ${old.address} to the new ${who} ${to}`);
      else try {
        const h = await wallet.sendTransaction({ to, value: need }); await mined(h);
        console.log(`fund: sent ${formatEther(need)} ETH to the new ${who} ${to} (${h}), it now holds ${formatEther(await pub.getBalance({ address: to }))} ETH`);
      } catch (e) { console.log('fund: FAIL ' + short(e)); fails++; }
    }
  }
}
/* ---------------- oracle ---------------- */
async function ownerCall(step, address, functionName, arg, label) {
  const call = { address, abi: ABI, functionName, args: [arg], account: old };
  try { await pub.simulateContract(call); } catch (e) { console.log(`${step}: FAIL ${label} would revert: ${short(e)}`); fails++; return false; }
  if (!SEND) { console.log(`${step}: would send ${label} from ${old.address} (simulation ok)`); return true; }
  try { const h = await wallet.writeContract(call); const r = await mined(h); console.log(`${step}: ${label} mined in block ${r.blockNumber} (${h})`); changed = true; return true; }
  catch (e) { console.log(`${step}: FAIL ${label}: ${short(e)}`); fails++; return false; }
}
if (want('oracle') && !fails) {
  for (const [name, a] of [['escrow', escrow], ...legacy.map(l => ['legacy escrow', l])]) {
    const cur = getAddress(await rd(a, 'oracle')), ow = getAddress(await rd(a, 'owner'));
    if (cur === newOracle) { console.log(`oracle: the oracle of ${name} ${a} is already ${newOracle}`); continue; }
    if (ow !== old.address) { console.log(`oracle: FAIL the old key is not the owner of ${name} ${a} (owner is ${ow})`); fails++; continue; }
    const ok = await ownerCall('oracle', a, 'setOracle', newOracle, `${name} ${a} setOracle(${newOracle})`);
    if (ok && SEND && getAddress(await rd(a, 'oracle')) !== newOracle) { console.log(`oracle: FAIL read-back of ${name} does not show the new oracle`); fails++; }
    if (ok) console.log(`oracle: pots opened on ${a} before this keep oracle ${cur}. Keep its key file in STOCKJACK_ORACLE_KEY_FILE until they are settled.`);
  }
} else if (want('oracle')) console.log('oracle: skipped because an earlier step failed');
/* ---------------- owner ---------------- */
if (want('owner') && !fails) {
  if (extOwner) {
    const [code, nonce, bal] = await Promise.all([pub.getCode({ address: newOwner }), pub.getTransactionCount({ address: newOwner }), pub.getBalance({ address: newOwner })]);
    if ((code || '0x').length <= 2 && nonce === 0 && bal === 0n) console.log(`owner: WARNING ${newOwner} has no code, no transactions and no ETH on this chain. Be sure you hold its key: this cannot be undone.`);
  } else if (!pretend) {
    // the key that becomes owner must be on disk and readable right now
    let back = null; try { back = readAccount(files.owner).address; } catch {}
    if (back !== newOwner) die('the owner key file ' + files.owner + ' cannot be read back. Ownership NOT moved.');
    if ((await pub.getBalance({ address: newOwner })) === 0n) console.log(`owner: WARNING the new owner ${newOwner} holds no ETH. It cannot send admin calls (pause, caps) until it is funded (--only fund --fund-owner-eth).`);
  }
  for (const [name, a] of [['escrow', escrow], ...legacy.map(l => ['legacy escrow', l]), ['router', router]]) {
    const cur = getAddress(await rd(a, 'owner'));
    if (cur === newOwner) { console.log(`owner: ${name} ${a} is already owned by ${newOwner}`); continue; }
    if (cur !== old.address) { console.log(`owner: FAIL ${name} ${a} is owned by ${cur}, not by the old key. Skipped.`); fails++; continue; }
    const ok = await ownerCall('owner', a, 'setOwner', newOwner, `${name} ${a} setOwner(${newOwner})`);
    if (ok && SEND && getAddress(await rd(a, 'owner')) !== newOwner) { console.log(`owner: FAIL read-back of ${name}`); fails++; }
  }
} else if (want('owner')) console.log('owner: skipped because an earlier step failed');

/* ---------------- summary ---------------- */
const [eo, er, ro] = [getAddress(await rd(escrow, 'owner')), getAddress(await rd(escrow, 'oracle')), getAddress(await rd(router, 'owner'))];
console.log(`\nnow on chain: escrow owner ${eo}  escrow oracle ${er}  router owner ${ro}` + (legacy.length ? '  legacy owners ' + (await Promise.all(legacy.map(l => rd(l, 'owner')))).join(', ') : ''));
if (SEND && changed) {
  try {
    const d = JSON.parse(fs.readFileSync(depFile, 'utf8')), prev = d.oracle;
    Object.assign(d, { owner: eo, oracle: er, relayer: newRelayer });
    if (prev && getAddress(prev) !== er) d.oldOracles = [...new Set([...(d.oldOracles || []), getAddress(prev)])];
    fs.writeFileSync(depFile, JSON.stringify(d, null, 2) + '\n');
    console.log(`updated ${depFile} (owner, oracle, relayer, oldOracles: informational, the server reads the chain). Commit it.`);
  } catch (e) { console.log('could not update ' + depFile + ': ' + short(e)); }
}
{
  console.log(`\nserver env (systemd unit)${pretend ? ' once the key files exist' : ''}, old key kept in the keyring for pots opened before the rotation:`);
  console.log(`  Environment=STOCKJACK_RELAYER_KEY_FILE=${files.relayer}`);
  console.log(`  Environment=STOCKJACK_ORACLE_KEY_FILE=${files.oracle},${oldFile}`);
  console.log(`  (remove the STOCKJACK_KEY_FILE line. Drop ${oldFile} from the list once no pot with oracle ${old.address} has unclaimed gifts.)`);
  if (!extOwner) console.log(`owner key (NOT in the unit, the server never loads it): ${files.owner}\n  kill switch: CONFIRM_MAINNET=1 node scripts/admin.mjs pause --send     (dry run without --send; node scripts/admin.mjs status)`);
}
console.log(fails ? `\n${fails} step(s) FAILED.${SEND ? ' Fix and run again: finished steps are skipped.' : ' Nothing sent.'}` : SEND ? '\ndone.' : '\ndry run ok. Nothing sent, no file written. Run again with --send to do it.');
process.exit(fails ? 1 : 0);
