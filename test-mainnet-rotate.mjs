// Audit F-05: key split and rotation on a LOCAL anvil fork of Base mainnet. Never writes to a public chain, never
// touches ~/.stockjack: every key (the "old single key" too) is a throwaway in a temp dir.
//   ~/.foundry/bin/anvil --fork-url https://mainnet.base.org --port 8572 &
//   (cd contracts && forge build) && node test-mainnet-rotate.mjs      # FORK_RPC=http://127.0.0.1:8572 PORT=8892
// 1) one key K0 is owner + oracle + relayer (like mainnet today). Server on it: room A played to the end (gift not
//    claimed), room B left in play, pots X and Y opened directly (for refund-pot.mjs and the missing-key check).
// 2) scripts/rotate-keys.mjs: dry run changes nothing; --send in phases: keys + fund (three new keys: owner, oracle,
//    relayer), (server restarted with the split keys, WITHOUT the owner key), oracle, owner (escrow, legacy escrow,
//    router -> the new owner key file). Then scripts/admin.mjs with the owner key: pause / caps / invite list.
// 3) after the rotation: room A's claim and room B's cancel still work (signed by the OLD oracle key from the
//    keyring, sent by the NEW relayer), room B's next pot records the NEW oracle and is claimed with it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createPublicClient, createWalletClient, http, parseAbi, keccak256, encodeAbiParameters, toHex, getAddress, parseEther } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { initChain } from './server/chain.mjs';
import { keyPaths } from './server/keys.mjs';
import { loadFund } from './test-fundcheck.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const RPC = process.env.FORK_RPC || 'http://127.0.0.1:8572', PORT = +(process.env.PORT || 8892);
if (!/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(RPC)) { console.log('FORK_RPC must be a local anvil fork'); process.exit(2); }
let fails = 0, passes = 0, r = null; const check = (ok, msg) => { console.log((ok ? 'PASS ' : 'FAIL ') + msg + (ok || !r ? '' : '\n--- last script output ---\n' + r.out)); ok ? passes++ : fails++; };
const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (f, ms = 30000, what = '') => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return; await wait(100); } throw new Error('timeout ' + what); };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sjrot-'));
const chain = { id: 8453, name: 'Base fork', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC) });
const rpc = (method, params) => pub.request({ method, params });
check((await pub.getChainId()) === 8453, 'anvil fork reports chain id 8453');
const ERC = parseAbi(['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)']);
const ESC = parseAbi(['function setMaxPot(uint256)', 'function setMaxGift(uint256)', 'function setOracle(address)', 'function owner() view returns (address)', 'function oracle() view returns (address)', 'function potCount() view returns (uint256)',
  'function openPot(bytes32 room, address[] stocks, uint256[] amounts, uint256[] minOut) returns (uint256)', 'function cancelled(uint256) view returns (bool)', 'function openPaused() view returns (bool)', 'function allowlistOn() view returns (bool)', 'function hostAllowed(address) view returns (bool)', 'function maxPot() view returns (uint256)', 'function maxGift() view returns (uint256)',
  'function getGifts(uint256) view returns ((address token, uint256 amount, bool claimed)[])', 'function getPot(uint256 potId) view returns ((address host, address oracle, bytes32 room, uint64 createdAt, uint256 total))']);
const RTR = parseAbi(['function setStock(address stock, address pool, int24 tickSpacing)']);
const newAcct = async (eth = '0x56BC75E2D63100000') => { const k = generatePrivateKey(), a = privateKeyToAccount(k); await rpc('anvil_setBalance', [a.address, eth]); return { k, a, w: createWalletClient({ account: a, chain, transport: http(RPC) }) }; };
const mined = async h => { const r = await pub.waitForTransactionReceipt({ hash: h }); if (r.status !== 'success') throw new Error('reverted ' + h); return r; };
const art = n => { const j = JSON.parse(fs.readFileSync(path.join(DIR, `contracts/out/${n}.sol/${n}.json`), 'utf8')); return { abi: j.abi, bytecode: j.bytecode.object }; };

/* ---- pure: key paths ---- */
{ const H = os.homedir();
  const a = keyPaths({}, true), b = keyPaths({}, false), c = keyPaths({ STOCKJACK_KEY_FILE: '/k/one.key' }, true);
  const d = keyPaths({ STOCKJACK_KEY_FILE: '/k/one.key', STOCKJACK_RELAYER_KEY_FILE: '/k/r.key', STOCKJACK_ORACLE_KEY_FILE: '/k/new.key, /k/one.key' }, true);
  check(a.relayer === path.join(H, '.stockjack/mainnet.key') && a.oracles[0] === a.relayer && b.relayer === path.join(H, '.stockjack/relayer.key') && c.relayer === '/k/one.key' && c.oracles.join() === '/k/one.key',
    'key paths: nothing set = the old single key file for both roles (mainnet.key on 8453, relayer.key otherwise), STOCKJACK_KEY_FILE alone = as before');
  check(d.relayer === '/k/r.key' && d.oracles.join('|') === '/k/new.key|/k/one.key' && !('owner' in d), 'split: STOCKJACK_RELAYER_KEY_FILE + STOCKJACK_ORACLE_KEY_FILE (list = keyring); no owner key in the server config');
  check(!/OWNER_KEY/.test(fs.readFileSync(path.join(DIR, 'server/chain.mjs'), 'utf8') + fs.readFileSync(path.join(DIR, 'server.mjs'), 'utf8')) && !/OWNER_KEY_FILE\s*[\]|)]/.test(fs.readFileSync(path.join(DIR, 'server/keys.mjs'), 'utf8').replace(/^\s*\/\/.*$/gm, '')), 'the server code never reads STOCKJACK_OWNER_KEY_FILE'); }

/* ---- deployment: K0 is owner + oracle + relayer of everything ---- */
const K0 = await newAcct(), host = await newAcct(), cold = privateKeyToAccount(generatePrivateKey()).address;
const k0File = path.join(TMP, 'single.key'); fs.writeFileSync(k0File, K0.k, { mode: 0o600 });
const MS = JSON.parse(fs.readFileSync(path.join(DIR, 'contracts/mainnet-stocks.json'), 'utf8'));
const deploy = async (n, args) => getAddress((await mined(await K0.w.deployContract({ ...art(n), args }))).contractAddress);
const router = await deploy('AeroStockRouter', [K0.a.address, MS.usdc, MS.aeroRouter]);
for (const s of MS.stocks) await mined(await K0.w.writeContract({ address: router, abi: RTR, functionName: 'setStock', args: [s.address, s.pool, s.tickSpacing] }));
const mkEscrow = async () => { const e = await deploy('StockjackEscrow', [K0.a.address, MS.usdc, router, K0.a.address]); await mined(await K0.w.writeContract({ address: e, abi: ESC, functionName: 'setMaxPot', args: [50_000_000n] })); await mined(await K0.w.writeContract({ address: e, abi: ESC, functionName: 'setMaxGift', args: [20_000_000n] })); return e; };
const LEG = await mkEscrow(), E = await mkEscrow();
const stocks = Object.fromEntries(MS.stocks.map(s => [s.ticker, { address: s.address, symbol: s.symbol, name: s.name, decimals: s.decimals, pool: s.pool, tickSpacing: s.tickSpacing }]));
const depFile = path.join(TMP, 'fork-8453.json');
fs.writeFileSync(depFile, JSON.stringify({ chainId: 8453, name: 'Base', explorer: 'https://basescan.org', usdc: MS.usdc, router, escrow: E, escrowVersion: 6, owner: K0.a.address, oracle: K0.a.address, relayer: K0.a.address, deployBlock: Number(await pub.getBlockNumber()), stocks, legacyEscrows: [{ address: LEG, version: 6 }] }, null, 2));
await rpc('anvil_setStorageAt', [MS.usdc, keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [host.a.address, 9n])), toHex(200_000_000n, { size: 32 })]);
const rd = (a, fn, args = []) => pub.readContract({ address: a, abi: ESC, functionName: fn, args });
const bal = (tok, who) => pub.readContract({ address: tok, abi: ERC, functionName: 'balanceOf', args: [who] });
const potOracle = async id => getAddress((await rd(E, 'getPot', [BigInt(id)])).oracle);
const unclaimed = async id => (await rd(E, 'getGifts', [BigInt(id)])).filter(g => !g.claimed).length;
/** A pot opened straight from the host wallet (no room knows it). */
const rawPot = async () => { await mined(await host.w.writeContract({ address: MS.usdc, abi: ERC, functionName: 'approve', args: [E, 2_000_000n] }));
  await mined(await host.w.writeContract({ address: E, abi: ESC, functionName: 'openPot', args: [keccak256(toHex('raw' + Math.random())), [stocks.AAPL.address, stocks.TSLA.address], [1_000_000n, 1_000_000n], [0n, 0n]], gas: 2_000_000n })); return Number(await rd(E, 'potCount')); };

let srv = null, slog = '';
const BASEENV = { CHAIN_ID: '8453', RPC_URL: RPC, CHAIN_FILE: depFile, FUND_POLL_MS: '400', PORT: String(PORT), DATA_DIR: path.join(TMP, 'data'), CHAIN: '' };
const clean = () => { const e = { ...process.env }; for (const k of ['STOCKJACK_KEY_FILE', 'STOCKJACK_ORACLE_KEY_FILE', 'STOCKJACK_RELAYER_KEY_FILE', 'STOCKJACK_OWNER_KEY_FILE', 'CONFIRM_MAINNET']) delete e[k]; return e; };
const boot = async keyEnv => { slog = ''; srv = spawn(process.execPath, ['server.mjs'], { cwd: DIR, env: { ...clean(), ...BASEENV, ...keyEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stdout.on('data', d => slog += d); srv.stderr.on('data', d => slog += d); await until(() => /Stockjack on/.test(slog), 30000, 'server boot'); };
const halt = async () => { if (!srv) return; const p = new Promise(r => srv.on('exit', r)); srv.kill('SIGTERM'); await p; srv = null; };
process.on('exit', () => { try { srv?.kill('SIGTERM'); } catch {} });
const BASE = 'http://localhost:' + PORT, WS = BASE.replace(/^http/, 'ws') + '/ws';
const open = q => new Promise((res, rej) => { const ws = new WebSocket(WS + '?' + q); const st = { ws, errs: [], tickets: [] }; ws.on('message', d => { const x = JSON.parse(d); if (x.t === 'state') st.last = x.s; if (x.t === 'hello') st.hello = x; if (x.t === 'error') st.errs.push(x.err); if (x.t === 'fundPlan') st.plan = x; if (x.t === 'cancelTicket') st.tickets.push(x); }); ws.on('open', () => { st.tx = o => ws.send(JSON.stringify(o)); res(st); }); ws.on('error', rej); });
const mk = async name => { const h = await open('role=phone&create=1&name=' + name); await until(() => h.hello && h.last);
  h.tx({ t: 'speed', ms: 300 }); h.tx({ t: 'fillBots', n: 3 }); await until(() => h.last.players.length === 3);
  h.tx({ t: 'host', gifts: 3, mode: 'custom', amounts: [1, 1, 1], stocks: ['AAPL', 'TSLA', 'AMZN'] }); await until(() => h.last.host.total === 3); return h; };
const rejoin = async h => { const x = await open(`role=phone&code=${h.hello.code}&pid=${h.hello.pid}&key=${h.hello.key}`); await until(() => x.hello && x.last, 15000, 'rejoin'); x.hello = { ...h.hello, ...x.hello, key: h.hello.key }; return x; };
const fund = async h => {
  h.plan = null; h.tx({ t: 'start' }); await until(() => h.last.host.chain?.status === 'awaiting' || h.errs.length, 30000, 'awaiting');
  if (h.last.host.chain?.status !== 'awaiting') throw new Error('start refused: ' + h.errs.at(-1));
  h.tx({ t: 'fundEligible', eligible: true }); await until(() => h.plan, 10000, 'fundPlan');
  h.tx({ t: 'fundAddr', address: host.a.address, eligible: true }); await until(() => h.last.host.chain?.status === 'ready' && h.plan.calls.length === 2, 20000, 'ready');
  const P = h.plan;
  await mined(await host.w.sendTransaction({ to: P.calls[0].to, data: P.calls[0].data }));
  const tx = await host.w.sendTransaction({ to: P.calls[1].to, data: P.calls[1].data, gas: BigInt(P.calls[1].gas) }); await mined(tx);
  h.tx({ t: 'fundSent', tx }); await until(() => h.last.phase === 'play', 30000, 'play');
};
const playOut = async h => { const play = () => { const s = h.last; if (s?.phase === 'play' && s.chooser === h.hello.pid && h.b !== s.events.at(-1)?.id) { h.b = s.events.at(-1)?.id; h.tx(s.finalSwap ? { t: 'keep' } : { t: 'unwrap', gift: s.gifts.find(x => !x.open).id }); } };
  h.ws.on('message', play); play(); await until(() => h.last.phase === 'end', 90000, 'end'); await until(() => ['done', 'error'].includes(h.last.host.returned?.status), 60000, 'leftovers'); };
const claim = async h => { const dest = privateKeyToAccount(generatePrivateKey()).address;
  const c = await fetch(BASE + '/api/claim', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: h.hello.code, pid: h.hello.pid, key: h.hello.key, address: dest, eligible: true }) }).then(async r => ({ status: r.status, ...(await r.json()) }));
  const tx = c.tx ? await pub.getTransaction({ hash: c.tx }) : null; return { ...c, dest, from: tx && getAddress(tx.from) }; };

const OUT = path.join(TMP, 'keys'), oFile = path.join(OUT, 'mainnet-oracle.key'), rFile = path.join(OUT, 'mainnet-relayer.key'), wFile = path.join(OUT, 'mainnet-owner.key');
const admin = (args, env = {}) => { const r = spawnSync(process.execPath, ['scripts/admin.mjs', ...args], { cwd: DIR, encoding: 'utf8', env: { ...clean(), CHAIN_ID: '8453', RPC_URL: RPC, CHAIN_FILE: depFile, ...env } }); return { code: r.status, out: (r.stdout || '') + (r.stderr || '') }; };
const rotate = (args, env = {}) => { const r = spawnSync(process.execPath, ['scripts/rotate-keys.mjs', '--out-dir', OUT, '--old-key', k0File, ...args], { cwd: DIR, encoding: 'utf8', env: { ...clean(), CHAIN_ID: '8453', RPC_URL: RPC, CHAIN_FILE: depFile, ...env } }); return { code: r.status, out: (r.stdout || '') + (r.stderr || '') }; };
const secretFree = out => ![k0File, oFile, rFile, wFile].some(f => { try { const k = fs.readFileSync(f, 'utf8').trim().replace(/^0x/, ''); return out.toLowerCase().includes(k.toLowerCase()); } catch { return false; } });
const addrOf = f => { let k = fs.readFileSync(f, 'utf8').trim(); return privateKeyToAccount(k.startsWith('0x') ? k : '0x' + k).address; };
const snapshot = async () => ({ oracle: await rd(E, 'oracle'), eo: await rd(E, 'owner'), lo: await rd(LEG, 'owner'), ro: await rd(router, 'owner'), nonce: await pub.getTransactionCount({ address: K0.a.address }) });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

try {
  /* ---- 1) today's setup: one key ---- */
  await boot({ STOCKJACK_KEY_FILE: k0File });
  check(new RegExp(`relayer ${K0.a.address} oracle ${K0.a.address} `).test(slog) && /WARNING a key loaded by the server .* is the escrow OWNER/.test(slog), 'single key file (as today): the server boots with it as relayer and oracle, and warns that this key is also the owner');
  const a = await mk('Ann'); await fund(a); await playOut(a);
  const potA = a.last.host.chain.potId;
  const b = await mk('Bob'); b.tx({ t: 'speed', ms: 3_600_000 }); await fund(b); // bots wait an hour per move: room B stays in play through the rotation
  const potB = b.last.host.chain.potId;
  check((await unclaimed(potA)) === 1 && b.last.phase === 'play' && (await potOracle(potA)) === K0.a.address && (await potOracle(potB)) === K0.a.address, `before the rotation: room A over with 1 unclaimed gift (pot ${potA}), room B in play (pot ${potB}), both pots record the old oracle`);
  const potX = await rawPot(), potY = await rawPot();
  await wait(300); a.ws.close(); b.ws.close(); await halt();

  /* ---- 2) rotate-keys.mjs ---- */
  const s0 = await snapshot();
  r = rotate(['--fund-eth', '0.01', '--fund-owner-eth', '0.002']);
  check(r.code === 0 && /^DRY RUN/m.test(r.out) && /dry run ok\. Nothing sent, no file written/.test(r.out) && !fs.existsSync(OUT) && same(s0, await snapshot()) && (r.out.match(/would create /g) || []).length === 3 && (r.out.match(/fund: would send/g) || []).length === 2
    && (r.out.match(/would send .*setOracle\(/g) || []).length === 2 && (r.out.match(/would send .*setOwner\(/g) || []).length === 3 && /STOCKJACK_RELAYER_KEY_FILE=/.test(r.out) && /STOCKJACK_ORACLE_KEY_FILE=/.test(r.out) && !/Environment=.*owner/i.test(r.out),
    'dry run (the default): every step simulated (3 keys, 2 x fund, 2 x setOracle, 3 x setOwner), env lines printed without the owner key, no key file created, nothing changed on chain');
  check(secretFree(r.out), 'dry run output holds no private key');
  r = rotate(['--send', '--only', 'keys,fund', '--fund-eth', '0.01'], { RPC_URL: 'https://mainnet.base.org' });
  check(r.code === 1 && /CONFIRM_MAINNET=1/.test(r.out) && !fs.existsSync(OUT), '--send against a public RPC without CONFIRM_MAINNET=1 stops before anything: ' + r.out.trim().split('\n').at(-1));
  r = rotate(['--send', '--only', 'oracle']);
  check(r.code === 1 && /Run the keys step first/.test(r.out) && !fs.existsSync(OUT) && same(s0, await snapshot()), 'oracle step before the keys exist: stops, nothing sent');
  r = rotate(['--send', '--only', 'keys,fund', '--fund-eth', '0.01', '--fund-owner-eth', '0.002']);
  const st = f => fs.statSync(f).mode & 0o777;
  const NO = fs.existsSync(oFile) ? addrOf(oFile) : null, NR = fs.existsSync(rFile) ? addrOf(rFile) : null, NW = fs.existsSync(wFile) ? addrOf(wFile) : null;
  check(r.code === 0 && NO && NR && NW && st(oFile) === 0o600 && st(rFile) === 0o600 && st(wFile) === 0o600 && new Set([NO, NR, NW, K0.a.address]).size === 4 && r.out.includes(NO) && r.out.includes(NR) && r.out.includes(NW) && secretFree(r.out),
    `--send --only keys,fund: three new key files (mode 600), output shows only the addresses (owner ${NW}, oracle ${NO}, relayer ${NR})`);
  check((await pub.getBalance({ address: NR })) === parseEther('0.01') && (await pub.getBalance({ address: NW })) === parseEther('0.002') && (await pub.getBalance({ address: NO })) === 0n && (await rd(E, 'oracle')) === K0.a.address && (await rd(E, 'owner')) === K0.a.address,
    'the new relayer got 0.01 ETH and the new owner 0.002 ETH from the old key, the oracle key holds nothing, escrow oracle and owner are not touched yet');
  r = rotate(['--send', '--only', 'keys,fund', '--fund-eth', '0.01', '--fund-owner-eth', '0.002']);
  check(r.code === 0 && addrOf(oFile) === NO && addrOf(rFile) === NR && addrOf(wFile) === NW && (r.out.match(/reused/g) || []).length === 3 && (r.out.match(/nothing to send/g) || []).length === 2 && (await pub.getBalance({ address: NR })) === parseEther('0.01'), 'running it again reuses the three key files and sends no more ETH');
  r = rotate(['--send', '--only', 'owner', '--owner', cold]);
  const r2 = rotate(['--send', '--only', 'owner', '--owner', NR, '--owner-confirm', NR]), r3 = rotate(['--send', '--only', 'owner', '--owner', cold, '--owner-confirm', cold.toLowerCase()]);
  check(r.code === 1 && /owner-confirm/.test(r.out) && r2.code === 1 && /one of the hot keys/.test(r2.out) && r3.code === 1 && (await rd(E, 'owner')) === K0.a.address, 'outside --owner guards: needs --owner-confirm with the identical address, refuses a hot key (relayer) as owner');
  // admin.mjs before the rotation falls back to the old single key (still the owner)
  r = admin(['pause'], { STOCKJACK_KEY_FILE: k0File, HOME: TMP });
  check(r.code === 0 && /^DRY RUN/m.test(r.out) && /would send setOpenPaused\(true\)/.test(r.out) && r.out.includes(K0.a.address) && secretFree(r.out), 'admin.mjs before the rotation: dry run of pause with the old single key (no owner key file yet)');

  // the server gets the split keys BEFORE the escrow's oracle changes
  const SPLIT = { STOCKJACK_RELAYER_KEY_FILE: rFile, STOCKJACK_ORACLE_KEY_FILE: `${oFile},${k0File}` };
  await boot(SPLIT);
  check(new RegExp(`relayer ${NR} oracle ${NO}, ${K0.a.address} `).test(slog) && /is in the keyring \(2 oracle keys loaded\)/.test(slog), 'server restarted with the split keys: new relayer, keyring = new + old oracle');
  r = rotate(['--send', '--only', 'oracle']);
  check(r.code === 0 && (await rd(E, 'oracle')) === NO && (await rd(LEG, 'oracle')) === NO && (await rd(E, 'owner')) === K0.a.address && secretFree(r.out), 'oracle step: setOracle(new oracle) mined on the escrow and the legacy escrow, ownership not touched');
  r = rotate(['--send', '--only', 'owner']);
  const s1 = await snapshot();
  check(r.code === 0 && s1.eo === NW && s1.lo === NW && s1.ro === NW && secretFree(r.out), 'owner step: escrow, legacy escrow and router are owned by the new owner key');
  let stillOwner = true; try { await pub.simulateContract({ address: E, abi: ESC, functionName: 'setOracle', args: [K0.a.address], account: K0.a.address }); } catch { stillOwner = false; }
  check(!stillOwner, 'the old key can no longer change the oracle (NotOwner)');
  const d1 = JSON.parse(fs.readFileSync(depFile, 'utf8'));
  check(d1.owner === NW && d1.oracle === NO && d1.relayer === NR && d1.oldOracles?.[0] === K0.a.address && d1.escrow === E, 'the deployment file records the new owner / oracle / relayer and the old oracle');
  r = rotate(['--send', '--fund-eth', '0.01', '--fund-owner-eth', '0.002']);
  check(r.code === 0 && /already/.test(r.out) && same(s1, await snapshot()), 'a full rerun after everything is done sends nothing (old key nonce unchanged)');
  check(/kill switch: CONFIRM_MAINNET=1 node scripts\/admin\.mjs pause --send/.test(r.out) && r.out.includes(`Environment=STOCKJACK_RELAYER_KEY_FILE=${rFile}`) && r.out.includes(`Environment=STOCKJACK_ORACLE_KEY_FILE=${oFile},${k0File}`) && !/Environment=.*owner/.test(r.out), 'it prints the systemd env lines (relayer, oracle keyring with the old key) and the kill switch command; the owner key is not in the unit env');

  /* ---- 3) old pots after the rotation, new pots with the new oracle ---- */
  const a2 = await rejoin(a);
  { const tryTo = address => fetch(BASE + '/api/claim', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: a2.hello.code, pid: a2.hello.pid, key: a2.hello.key, address, eligible: true }) }).then(async r => ({ status: r.status, ...(await r.json()) }));
    const good = privateKeyToAccount(generatePrivateKey()).address, typo = good.slice(0, -1) + (/[a-f]/.test(good.slice(-1)) ? good.slice(-1).toUpperCase() : /[A-F]/.test(good.slice(-1)) ? good.slice(-1).toLowerCase() : good.slice(-1) === '1' ? '2' : '1');
    const x1 = await tryTo(typo), x2 = await tryTo(E), x3 = await tryTo(MS.usdc.toLowerCase()), x4 = await tryTo(stocks.AAPL.address);
    check(x1.status === 400 && /typo/.test(x1.err) && [x2, x3, x4].every(x => x.status === 400 && /contract of the game/.test(x.err)) && (await unclaimed(potA)) === 1, 'claim to an address with a broken checksum, to the escrow, to USDC or to a stock token is refused before anything is signed (the gift stays claimable)'); }
  const cA = await claim(a2);
  check(cA.ok && cA.from === NR && (await unclaimed(potA)) === 0 && (await potOracle(potA)) === K0.a.address, `OLD pot ${potA}: claim after the rotation paid (ticket signed by the old oracle key, tx sent by the new relayer ${cA.from})` + (cA.ok ? '' : ' :: ' + cA.err));
  const b2 = await rejoin(b);
  const before = await Promise.all(['AAPL', 'TSLA', 'AMZN'].map(t => bal(stocks[t].address, host.a.address)));
  b2.tx({ t: 'abort' }); await until(() => b2.tickets.length === 1 || b2.errs.length, 15000, 'ticket B');
  if (b2.tickets[0]) await mined(await host.w.sendTransaction({ to: b2.tickets[0].escrow, data: b2.tickets[0].data }));
  await until(() => b2.last.phase === 'lobby' && !b2.last.aborted, 30000, 'lobby B');
  const after = await Promise.all(['AAPL', 'TSLA', 'AMZN'].map(t => bal(stocks[t].address, host.a.address)));
  check((await rd(E, 'cancelled', [BigInt(potB)])) && after.every((x, i) => x > before[i]), `OLD pot ${potB}: cancel ticket signed by the old oracle key accepted, every gift back with the host`);
  b2.tx({ t: 'speed', ms: 300 }); await fund(b2);
  const potN = b2.last.host.chain.potId;
  check((await potOracle(potN)) === NO, `NEW pot ${potN} (opened after the rotation) records the new oracle`);
  await playOut(b2);
  const cN = await claim(b2);
  check(cN.ok && cN.from === NR && (await unclaimed(potN)) === 0 && b2.last.host.returned.status === 'done', `NEW pot ${potN}: bot / unopened gifts returned to the host and the player's claim paid, all signed by the new oracle, sent by the new relayer` + (cN.ok ? '' : ' :: ' + cN.err));
  check((await pub.getTransactionCount({ address: K0.a.address })) === s1.nonce, 'the old key sent no transaction for any of this');
  a2.ws.close(); b2.ws.close(); await halt();
  await boot(SPLIT);
  check(!/escrow OWNER/.test(slog) && /is in the keyring/.test(slog), 'after the owner moved, the server boots without the owner-key warning');
  await halt();

  /* ---- scripts/admin.mjs: owner actions with the owner key ---- */
  const OWN = { STOCKJACK_OWNER_KEY_FILE: wFile, HOME: TMP }, nonceW = () => pub.getTransactionCount({ address: NW });
  const adm = async () => ({ p: await rd(E, 'openPaused'), al: await rd(E, 'allowlistOn'), mp: await rd(E, 'maxPot'), mg: await rd(E, 'maxGift'), lp: await rd(LEG, 'openPaused') });
  const ad0 = await adm(), nw0 = await nonceW();
  r = admin(['status'], { HOME: TMP });
  check(r.code === 0 && /^STATUS/m.test(r.out) && r.out.includes(`owner ${NW}  oracle ${NO}`) && /new pots open/.test(r.out) && r.out.includes(`router ${router}  owner ${NW}`), 'admin.mjs status: reads only, needs no key');
  r = admin(['pause'], OWN);
  check(r.code === 0 && /^DRY RUN/m.test(r.out) && /would send setOpenPaused\(true\)/.test(r.out) && same(String(Object.values(ad0)), String(Object.values(await adm()))) && (await nonceW()) === nw0 && secretFree(r.out), 'admin.mjs pause without --send: dry run, simulated from the owner, nothing sent');
  r = admin(['pause', '--send'], { ...OWN, RPC_URL: 'https://mainnet.base.org' });
  check(r.code === 1 && /CONFIRM_MAINNET=1/.test(r.out), 'admin.mjs --send against a public RPC without CONFIRM_MAINNET=1 stops before anything');
  r = admin(['pause', '--send', '--key', k0File], { HOME: TMP });
  const rRel = admin(['pause', '--send', '--key', rFile], { HOME: TMP });
  check(r.code === 1 && /not the owner/.test(r.out) && rRel.code === 1 && /not the owner/.test(rRel.out) && (await rd(E, 'openPaused')) === false, 'admin.mjs with the old key or the relayer key: refused (not the owner), nothing sent');
  r = admin(['pause', '--send'], OWN);
  const { C: CP } = await (async () => { for (const k of ['STOCKJACK_KEY_FILE', 'STOCKJACK_ORACLE_KEY_FILE', 'STOCKJACK_RELAYER_KEY_FILE']) delete process.env[k]; Object.assign(process.env, { CHAIN_ID: '8453', RPC_URL: RPC, CHAIN_FILE: depFile }, SPLIT); delete process.env.CHAIN; return { C: await initChain({ dir: DIR, log: () => {} }) }; })();
  check(r.code === 0 && (await rd(E, 'openPaused')) === true && (await rd(LEG, 'openPaused')) === ad0.lp && CP.caps().openPaused === true && secretFree(r.out), 'admin.mjs pause --send: the kill switch is on (escrow openPaused, the server sees it), one command with the owner key');
  let opened = true; try { await pub.simulateContract({ address: E, abi: ESC, functionName: 'openPot', args: [keccak256(toHex('p')), [stocks.AAPL.address], [1_000_000n], [0n]], account: host.a.address }); } catch { opened = false; }
  const r4 = admin(['pause', '--send'], OWN), nw1 = await nonceW();
  check(!opened && r4.code === 0 && /already so/.test(r4.out) && nw1 === nw0 + 1, 'while paused openPot reverts; pausing again sends nothing');
  r = admin(['unpause', '--send'], OWN);
  check(r.code === 0 && (await rd(E, 'openPaused')) === false, 'admin.mjs unpause --send: new pots open again');
  r = admin(['caps', '--max-pot', '40', '--max-gift', '12.5', '--send'], OWN);
  check(r.code === 0 && (await rd(E, 'maxPot')) === 40_000_000n && (await rd(E, 'maxGift')) === 12_500_000n, 'admin.mjs caps --max-pot 40 --max-gift 12.5 --send: caps set in USDC units');
  r = admin(['caps', '--max-pot', '-1', '--send'], OWN); const r5 = admin(['caps', '--send'], OWN);
  check(r.code === 1 && r5.code === 1 && (await rd(E, 'maxPot')) === 40_000_000n, 'admin.mjs caps: a bad or missing amount is refused');
  r = admin(['allowlist', 'on', '--send'], OWN); const r6 = admin(['allow', `${host.a.address},${cold}`, '--send'], OWN);
  check(r.code === 0 && r6.code === 0 && (await rd(E, 'allowlistOn')) === true && (await rd(E, 'hostAllowed', [host.a.address])) && (await rd(E, 'hostAllowed', [cold])), 'admin.mjs allowlist on + allow a,b --send: invite list on, both hosts invited');
  r = admin(['disallow', cold, '--send'], OWN); const r7 = admin(['allow', '0x1234', '--send'], OWN);
  check(r.code === 0 && !(await rd(E, 'hostAllowed', [cold])) && (await rd(E, 'hostAllowed', [host.a.address])) && r7.code === 1, 'admin.mjs disallow --send removes one host; a bad address is refused');
  r = admin(['pause', '--escrow', 'all', '--send'], OWN);
  check(r.code === 0 && (await rd(E, 'openPaused')) && (await rd(LEG, 'openPaused')), 'admin.mjs pause --escrow all --send: current and legacy escrow paused');
  admin(['unpause', '--send'], OWN); admin(['allowlist', 'off', '--send'], OWN); r = admin(['caps', '--max-pot', '50', '--max-gift', '20', '--send'], OWN);
  check(r.code === 0 && !(await rd(E, 'openPaused')) && !(await rd(E, 'allowlistOn')) && (await rd(E, 'maxPot')) === 50_000_000n && (await pub.getTransactionCount({ address: K0.a.address })) === s1.nonce, 'settings restored with the owner key; the old key sent nothing');

  /* ---- refund-pot.mjs with split keys ---- */
  const refund = (args, env) => { const x = spawnSync(process.execPath, ['scripts/refund-pot.mjs', ...args], { cwd: DIR, encoding: 'utf8', env: { ...clean(), CHAIN_ID: '8453', RPC_URL: RPC, ...env } }); return { code: x.status, out: (x.stdout || '') + (x.stderr || '') }; };
  const n0 = await pub.getTransactionCount({ address: NR });
  r = refund([E, String(potX), '--send'], { STOCKJACK_RELAYER_KEY_FILE: rFile, STOCKJACK_ORACLE_KEY_FILE: oFile });
  check(r.code === 1 && /not the oracle of that pot/.test(r.out) && (await unclaimed(potX)) === 2 && (await pub.getTransactionCount({ address: NR })) === n0, 'refund-pot.mjs with only the NEW oracle key on an old pot: stops, nothing sent');
  r = refund([E, String(potX), '--send'], SPLIT);
  check(r.code === 0 && (await unclaimed(potX)) === 0 && r.out.includes(`signer ${K0.a.address}  relayer ${NR}`) && secretFree(r.out), 'refund-pot.mjs with the keyring: old pot refunded to its host (old oracle signs, new relayer sends)');

  /* ---- chain.mjs: a missing key is an error before anything is sent ---- */
  const init = async keyEnv => { for (const k of ['STOCKJACK_KEY_FILE', 'STOCKJACK_ORACLE_KEY_FILE', 'STOCKJACK_RELAYER_KEY_FILE']) delete process.env[k]; Object.assign(process.env, { CHAIN_ID: '8453', RPC_URL: RPC, CHAIN_FILE: depFile }, keyEnv); delete process.env.CHAIN; const logs = []; const C = await initChain({ dir: DIR, log: m => logs.push(m) }); return { C, logs }; };
  const roomY = { code: 'OLDY', seed: 1, host: { chain: { potId: potY, escrow: E } }, gifts: [{ ticker: 'AAPL' }, { ticker: 'TSLA' }], players: [] };
  { const { C } = await init({ STOCKJACK_RELAYER_KEY_FILE: rFile, STOCKJACK_ORACLE_KEY_FILE: oFile }); // old key dropped too early
    const n1 = await pub.getTransactionCount({ address: NR }); let m = null;
    try { await C.claim(roomY, 0, host.a.address); } catch (e) { m = e.message; }
    check(/no oracle key loaded for pot/.test(m || '') && m.includes(K0.a.address) && (await pub.getTransactionCount({ address: NR })) === n1 && (await unclaimed(potY)) === 2, 'old key dropped from the keyring too early: the claim of an old pot fails with a clear message, no transaction is sent'); }
  { const { C } = await init(SPLIT);
    const x = await C.claim(roomY, 0, host.a.address);
    check(!!x.tx && (await unclaimed(potY)) === 1, 'with the old key back in the keyring the same claim goes through'); }
  { const { C, logs } = await init({ STOCKJACK_KEY_FILE: k0File }); // server still on the single old key after setOracle
    let m = null; try { await C.plan({ code: 'T', seed: 1, host: { chain: {} }, gifts: [] }, [{ ticker: 'AAPL', value: 1 }, { ticker: 'TSLA', value: 1 }]); } catch (e) { m = e.user && e.message; }
    check(C.oracleOk() === false && /resting/.test(m || '') && logs.some(l => /no loaded oracle key matches/.test(l)), 'a server that does not hold the escrow\'s current oracle key refuses to plan new pots (they could never be claimed): "' + m + '"'); }
} catch (e) { check(false, 'E2E: ' + e.message + '\n' + slog.split('\n').slice(-15).join('\n')); }
await halt();
console.log(fails ? `\n${fails} FAILED, ${passes} passed` : `\nALL PASS ${passes}/${passes} (key split + rotation on a local Base fork)`);
process.exit(fails ? 1 : 0);
