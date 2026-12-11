// Browser-free test of the wallet-call checks in public/fund.js (SJFund._check / _checkTicket):  node test-fundcheck.mjs
// The fund sheet must never hand the wallet anything but: exact approve(s) to the escrow + one pot call to that escrow,
// and a cancel ticket must be cancel(potId, ...) on the room's escrow. Plans are built here with the same ABI the server
// uses (server/chain.mjs hostCalls / tokenCalls / cancelTicket); the fork tests check the server's real answers too
// (test-mainnet-invite, test-mainnet-tokens, test-mainnet-upgrade import loadFund from this file).
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { encodeFunctionData, parseAbi } from 'viem';

const DIR = path.dirname(fileURLToPath(import.meta.url));
/** public/fund.js loaded into a bare context (no DOM): returns window.SJFund. `state` = what SJFund.onState got. */
export function loadFund(state = null) {
  // a stub DOM, just enough for the sheet to mount and for a test to press its buttons: SJFund._press('send')
  const handlers = [], el = () => ({ classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, setAttribute() {}, appendChild() {}, addEventListener: (t, f) => { if (t === 'click') handlers.push(f); }, dataset: {}, style: {}, innerHTML: '', textContent: '' });
  const document = { createElement: el, head: el(), body: el() };
  const window = {}, ctx = vm.createContext({ window, document, setTimeout, clearTimeout, console, BigInt, Number, String, Math, Set, Array, Object, Date, Promise, parseInt });
  vm.runInContext(fs.readFileSync(path.join(DIR, 'public/fund.js'), 'utf8'), ctx, { filename: 'fund.js' });
  if (state) window.SJFund.onState(state);
  window.SJFund._press = f => handlers.forEach(h => h({ target: { closest: () => ({ dataset: { f }, disabled: false }) } }));
  return window.SJFund;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  let fails = 0, passes = 0; const check = (ok, msg) => { console.log((ok ? 'PASS ' : 'FAIL ') + msg); ok ? passes++ : fails++; };
  const ABI = parseAbi(['function approve(address spender, uint256 amount) returns (bool)', 'function transfer(address to, uint256 amount) returns (bool)',
    'function openPot(bytes32 room, address[] stocks, uint256[] amounts, uint256[] minOut) returns (uint256)', 'function openPotTokens(bytes32 room, address[] stocks, uint256[] amounts) returns (uint256)',
    'function cancel(uint256 potId, uint256 deadline, bytes sig)', 'function setApprovalForAll(address, bool)']);
  const ABI5 = parseAbi(['function cancel(uint256 potId, bytes sig)']);
  const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', ESC = '0xf0FD90a24B0F29c09D9db2A45F0D393DF4345149', EVIL = '0x00000000000000000000000000000000000bad01', AAPL = '0x1111111111111111111111111111111111111111', TSLA = '0x2222222222222222222222222222222222222222';
  const ROOM = '0x' + 'ab'.repeat(32), SIG = '0x' + '11'.repeat(65);
  const enc = (fn, args, abi = ABI) => encodeFunctionData({ abi, functionName: fn, args });
  const usdcPlan = (o = {}) => ({ chainId: 8453, chainHex: '0x2105', chainName: 'Base', rpc: 'https://mainnet.base.org', explorer: 'https://basescan.org', mainnet: true, escrow: ESC, usdc: USDC, roomId: ROOM, total: '20000000', totalUsd: 20, gifts: 3,
    calls: [{ to: USDC, data: enc('approve', [ESC, 20_000_000n]), value: '0x0' }, { to: ESC, data: enc('openPot', [ROOM, [AAPL, TSLA, AAPL], [9_000_000n, 6_000_000n, 5_000_000n], [1n, 2n, 3n]]), value: '0x0', gas: '0x1a5e00' }], ...o });
  const tokPlan = (o = {}) => ({ chainId: 8453, chainHex: '0x2105', mainnet: true, mode: 'tokens', escrow: ESC, usdc: USDC, roomId: ROOM, total: '19000000', totalUsd: 19, gifts: 3,
    use: [{ ticker: 'AAPL', symbol: 'AAPLc', raw: '4000000000000000', gifts: 2, usd: 12 }, { ticker: 'TSLA', symbol: 'TSLAc', raw: '70000000000000', gifts: 1, usd: 7 }],
    calls: [{ to: AAPL, data: enc('approve', [ESC, 4000000000000000n]), value: '0x0' }, { to: TSLA, data: enc('approve', [ESC, 70000000000000n]), value: '0x0' }, { to: ESC, data: enc('openPotTokens', [ROOM, [AAPL, AAPL, TSLA], [1n, 2n, 3n]]), value: '0x0', gas: '0x13d620' }], ...o });
  const F = loadFund({ phase: 'lobby', net: { mainnet: true }, host: { chain: { status: 'ready' } } });
  const withCall = (p, i, c) => ({ ...p, calls: p.calls.map((x, k) => k === i ? { ...x, ...c } : x) });

  check(F._check(usdcPlan()) === '', 'USDC plan as the server builds it (approve exact total to the escrow + openPot): accepted');
  check(F._check(tokPlan()) === '', 'stock plan as the server builds it (one exact approve per token + openPotTokens): accepted');
  check(F._check(usdcPlan({ chainId: 84532, chainHex: '0x14a34', mainnet: false, usdc: AAPL, calls: [{ to: AAPL, data: enc('approve', [ESC, 20_000_000n]) }, usdcPlan().calls[1]] })) !== '' , 'a testnet plan on a page that is on mainnet: refused');
  { const T = loadFund({ phase: 'lobby', net: { mainnet: false }, host: { chain: { status: 'ready' } } });
    check(T._check(usdcPlan({ chainId: 84532, chainHex: '0x14a34', mainnet: false, usdc: AAPL, calls: [{ to: AAPL, data: enc('approve', [ESC, 20_000_000n]), value: '0x0' }, usdcPlan().calls[1]] })) === '', 'testnet plan (mock USDC) on a testnet page: accepted'); }
  const bad = [
    ['approve for more than the total (unlimited)', withCall(usdcPlan(), 0, { data: enc('approve', [ESC, 2n ** 256n - 1n]) })],
    ['approve for $1 more than shown', withCall(usdcPlan(), 0, { data: enc('approve', [ESC, 21_000_000n]) })],
    ['approve to another spender', withCall(usdcPlan(), 0, { data: enc('approve', [EVIL, 20_000_000n]) })],
    ['transfer instead of approve', withCall(usdcPlan(), 0, { data: enc('transfer', [EVIL, 20_000_000n]) })],
    ['approve on a token that is not USDC', withCall(usdcPlan(), 0, { to: AAPL })],
    ['another "usdc" address on Base mainnet', withCall(usdcPlan({ usdc: AAPL }), 0, { to: AAPL })],
    ['pot call to another contract', withCall(usdcPlan(), 1, { to: EVIL })],
    ['escrow field and pot call both swapped, approve still to the real escrow', withCall(usdcPlan({ escrow: EVIL }), 1, { to: EVIL })],
    ['pot call is not openPot', withCall(usdcPlan(), 1, { data: enc('setApprovalForAll', [EVIL, true]) })],
    ['a call that sends ETH', withCall(usdcPlan(), 1, { value: '0x2386f26fc10000' })],
    ['an extra call in front', { ...usdcPlan(), calls: [{ to: USDC, data: enc('approve', [EVIL, 1n]), value: '0x0' }, ...usdcPlan().calls] }],
    ['an extra call at the end', { ...usdcPlan(), calls: [...usdcPlan().calls, { to: USDC, data: enc('transfer', [EVIL, 1n]), value: '0x0' }] }],
    ['only the pot call', { ...usdcPlan(), calls: [usdcPlan().calls[1]] }],
    ['total shown differs from the approve', usdcPlan({ totalUsd: 10 })],
    ['total field differs from the approve', usdcPlan({ total: '10000000' })],
    ['approve with trailing data', withCall(usdcPlan(), 0, { data: enc('approve', [ESC, 20_000_000n]) + '00'.repeat(32) })],
    ['chain id and chain hex disagree', usdcPlan({ chainHex: '0x1' })],
    ['data is not hex', withCall(usdcPlan(), 1, { data: 'javascript:alert(1)' })],
    ['no calls', usdcPlan({ calls: [] })], ['calls missing', usdcPlan({ calls: null })],
    ['stock plan: approve larger than listed', withCall(tokPlan(), 1, { data: enc('approve', [ESC, 70000000000001n]) })],
    ['stock plan: approve to another spender', withCall(tokPlan(), 0, { data: enc('approve', [EVIL, 4000000000000000n]) })],
    ['stock plan: an approve that is not in the list', { ...tokPlan(), calls: [tokPlan().calls[0], tokPlan().calls[1], { to: USDC, data: enc('approve', [ESC, 5n]), value: '0x0' }, tokPlan().calls[2]] }],
    ['stock plan: the same token approved twice', withCall(tokPlan(), 1, { to: AAPL })],
    ['stock plan: last call is openPot, not openPotTokens', withCall(tokPlan(), 2, { data: usdcPlan().calls[1].data })],
    ['stock plan: zero approve', withCall(tokPlan({ use: [tokPlan().use[0], { ...tokPlan().use[1], raw: '0' }] }), 1, { data: enc('approve', [ESC, 0n]) })],
  ];
  for (const [what, p] of bad) { const r = F._check(p); check(typeof r === 'string' && r !== '', `refused: ${what} (${r})`); }

  /* cancel ticket */
  const st = (o = {}) => ({ phase: 'play', net: { mainnet: true }, host: { chain: { status: 'funded', escrow: ESC, potId: 7, ...o } } });
  const tk6 = { t: 'cancelTicket', escrow: ESC, potId: 7, chainId: 8453, deadline: 1900000000, data: enc('cancel', [7n, 1900000000n, SIG]) };
  const tk5 = { t: 'cancelTicket', escrow: ESC, potId: 7, chainId: 8453, data: enc('cancel', [7n, SIG], ABI5) };
  const C = loadFund(st());
  check(C._checkTicket(tk6) === true && C._checkTicket(tk5) === true, 'cancel ticket of escrow v6 (potId, deadline, sig) and of v5 (potId, sig) for this room: accepted');
  check(loadFund({ phase: 'play', host: { chain: {} } })._checkTicket(tk6) === true, 'a ticket is accepted when the state does not name the escrow (older rooms)');
  const badT = [['another contract', { ...tk6, escrow: EVIL }], ['a token transfer dressed as a refund', { ...tk6, escrow: USDC, data: enc('transfer', [EVIL, 20_000_000n]) }], ['same escrow, not a cancel', { ...tk6, data: usdcPlan().calls[1].data }],
    ['cancel of another pot', { ...tk6, data: enc('cancel', [8n, 1900000000n, SIG]) }], ['potId field and data disagree', { ...tk6, potId: 8 }], ['no data', { ...tk6, data: '0x' }], ['the USDC address with an approve', { ...tk6, escrow: USDC, data: enc('approve', [EVIL, 1n]) }]];
  for (const [what, m] of badT) check(C._checkTicket(m) === false, 'refund ticket refused: ' + what);
  check(loadFund(st({ potId: 9 }))._checkTicket(tk6) === false, 'refund ticket refused: the room holds another pot than the ticket cancels');

  /* nothing reaches the wallet when the plan is wrong */
  const HOST = '0x022def9f2C9742c754819b071ad77B105f815887', tick = () => new Promise(r => setTimeout(r, 30));
  const sheet = (walletKind = 'inj') => { const msgs = [], toasts = [], reqs = [], W = loadFund(null);
    W.init({ send: m => { msgs.push(m); return true; }, toast: t => toasts.push(t), isHost: () => true });
    const prov = { request: async r => { reqs.push(r); if (r.method === 'eth_chainId') return '0x2105'; if (r.method === 'wallet_sendCalls') throw Object.assign(new Error('wallet_sendCalls not supported'), { code: -32601 }); if (r.method === 'eth_sendTransaction') return '0x' + 'cd'.repeat(32); if (r.method === 'eth_getTransactionReceipt') return { status: '0x1' }; return null; } };
    W._useProvider(prov, HOST, walletKind); W.onState({ phase: 'lobby', net: { mainnet: true }, host: { total: 20, giftCount: 3, chain: { status: 'ready', hostAddr: HOST } } });
    return { W, msgs, toasts, reqs, txs: () => reqs.filter(r => r.method === 'eth_sendTransaction' || r.method === 'wallet_sendCalls') }; };
  { const s = sheet(); s.W.onMsg({ t: 'fundPlan', ...withCall(usdcPlan({ ttlMs: 300000 }), 0, { data: enc('approve', [EVIL, 2n ** 256n - 1n]) }) });
    s.W._press('send'); await tick();
    check(s.txs().length === 0 && /does not look right \(spender\)\. Nothing was sent/.test(s.W._debug().localErr) && !s.msgs.some(m => m.t === 'fundSent'), 'FUND pressed with a tampered plan: no wallet request at all, the sheet says why'); }
  { const s = sheet(), p = usdcPlan({ ttlMs: 300000 }); s.W.onMsg({ t: 'fundPlan', ...p });
    s.W._press('send'); await tick(); await new Promise(r => setTimeout(r, 200));
    const tx = s.reqs.filter(r => r.method === 'eth_sendTransaction').map(r => r.params[0]);
    check(tx.length === 2 && tx[0].to === USDC && tx[0].data === p.calls[0].data && tx[1].to === ESC && tx[1].data === p.calls[1].data && tx[1].gas === '0x1a5e00' && tx.every(t => t.value === '0x0' && t.from === HOST) && s.msgs.some(m => m.t === 'fundSent' && m.tx) && !s.W._debug().localErr,
      'FUND pressed with a good plan: the wallet gets exactly approve + openPot (batch first, then two plain transactions), fundSent goes to the server'); }
  { const s = sheet(); s.W.onState({ phase: 'play', net: { mainnet: true }, host: { chain: { status: 'funded', escrow: ESC, potId: 7 } } });
    s.W.onMsg({ ...tk6, escrow: USDC, data: enc('transfer', [EVIL, 20_000_000n]) }); await tick();
    check(s.txs().length === 0 && /does not look right/.test(s.toasts.join()) && !s.msgs.some(m => m.t === 'abortSent'), 'a forged refund ticket (token transfer): no wallet request, the host is told');
    s.W.onMsg(tk6); await tick();
    const tx = s.reqs.filter(r => r.method === 'eth_sendTransaction').map(r => r.params[0]);
    check(tx.length === 1 && tx[0].to === ESC && tx[0].data === tk6.data && tx[0].value === '0x0' && s.msgs.some(m => m.t === 'abortSent'), 'the real refund ticket: one cancel transaction to the escrow, abortSent goes to the server'); }
  console.log(fails ? `\n${fails} FAILED, ${passes} passed` : `\nALL PASS ${passes}/${passes} (fund sheet wallet-call checks)`);
  process.exit(fails ? 1 : 0);
}
