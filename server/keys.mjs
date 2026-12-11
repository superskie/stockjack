// Stockjack keys (audit F-05): three roles, three keys.
//   ORACLE   signs claim / cancel tickets. Holds no ETH and sends nothing. Pots remember the oracle that was set when
//            they were opened (Pot.oracle), so after a rotation the OLD oracle key must stay in the keyring until every
//            pot it guards is settled (claims, or the host's reclaim after 14 days).
//   RELAYER  sends the claim transactions and pays their gas. No authority on any contract (on testnet it is also the
//            owner of the mock USDC and funds demo pots).
//   OWNER    escrow / router admin (setOracle, caps, invite list, setOwner). Used by admin scripts only: the server
//            process never reads STOCKJACK_OWNER_KEY_FILE.
// Env (paths, never contents; a key is never logged or returned):
//   STOCKJACK_KEY_FILE          the old single key file. Default for both roles below, so nothing changes unless set.
//                               Default path: ~/.stockjack/mainnet.key (Base mainnet) or ~/.stockjack/relayer.key.
//   STOCKJACK_RELAYER_KEY_FILE  relayer key file.
//   STOCKJACK_ORACLE_KEY_FILE   oracle key file, or a comma separated list (the keyring: current + old oracles, any order).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { privateKeyToAccount } from 'viem/accounts';

const expand = p => (p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);
/** Key file paths for the server roles. */
export function keyPaths(env = process.env, mainnet = false) {
  const def = env.STOCKJACK_KEY_FILE || path.join(os.homedir(), mainnet ? '.stockjack/mainnet.key' : '.stockjack/relayer.key');
  const oracles = String(env.STOCKJACK_ORACLE_KEY_FILE || '').split(/[,\n]+/).map(s => s.trim()).filter(Boolean).map(expand);
  return { relayer: expand(env.STOCKJACK_RELAYER_KEY_FILE || def), oracles: oracles.length ? oracles : [expand(def)] };
}
/** viem account from a key file. Throws a message that names the path, never the content. */
export function readAccount(file) {
  let k;
  try { k = fs.readFileSync(file, 'utf8').trim(); } catch { throw new Error('cannot read key file ' + file); }
  if (!k.startsWith('0x')) k = '0x' + k;
  try { return privateKeyToAccount(k); } catch { throw new Error('key file ' + file + ' does not hold a valid key'); } finally { k = null; }
}
/** {relayer: account, oracles: [account, ...]} (oracles deduplicated by address). */
export function loadKeys(env = process.env, mainnet = false) {
  const p = keyPaths(env, mainnet), cache = new Map();
  const acct = f => { if (!cache.has(f)) cache.set(f, readAccount(f)); return cache.get(f); };
  const relayer = acct(p.relayer), oracles = [];
  for (const f of p.oracles) { const a = acct(f); if (!oracles.some(o => o.address === a.address)) oracles.push(a); }
  return { relayer, oracles, paths: p };
}
