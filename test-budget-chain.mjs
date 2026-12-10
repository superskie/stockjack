// Host budget end to end on chain: 4 players, 6 gifts, custom amounts [5,10,25,50,5,5], 3 picked stocks.
// Checks on chain: each gift funded with its own amount in a picked stock, a player's claim equals their
// gift's amount at the router price, and the 2 unopened gifts went back to the host (relayer).
//   local: anvil + deploy, PORT=8871 CHAIN_ID=31337 RPC_URL=http://127.0.0.1:8545 node server.mjs
//          BASE=http://localhost:8871 CHAIN_ID=31337 RPC_URL=http://127.0.0.1:8545 node test-budget-chain.mjs
//   Base Sepolia: same with CHAIN_ID=84532 RPC_URL=https://sepolia.base.org
import fs from 'node:fs';
import WebSocket from 'ws';
import { createPublicClient, http, parseAbi, parseEventLogs } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const BASE = process.env.BASE || 'http://localhost:8871', WS = BASE.replace(/^http/, 'ws') + '/ws';
const CHAIN_ID = +(process.env.CHAIN_ID || 31337), RPC = process.env.RPC_URL || 'http://127.0.0.1:8545';
const dep = JSON.parse(fs.readFileSync(new URL(`./chain/${CHAIN_ID}.json`, import.meta.url)));
const X = dep.explorer ? h => `${dep.explorer}/tx/${h}` : h => h;
const pub = createPublicClient({ transport: http(RPC, { retryCount: 4 }) });
const ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function priceOf(address) view returns (uint256)',
  'function getGifts(uint256 potId) view returns ((address token, uint256 amount, bool claimed)[])',
  'function getPot(uint256 potId) view returns ((address host, address oracle, bytes32 room, uint64 createdAt, uint256 total))',
  'event GiftClaimed(uint256 indexed potId, uint256 indexed giftIdx, address indexed to, address token, uint256 amount)',
]);
const open = q => new Promise((res, rej) => { const ws = new WebSocket(WS + '?' + q); const st = { ws, msgs: [] }; ws.on('message', d => { const m = JSON.parse(d); st.msgs.push(m); if (m.t === 'state') st.last = m.s; if (m.t === 'hello') st.hello = m; }); ws.on('open', () => res(st)); ws.on('error', rej); });
const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (f, ms = 30000, what = '') => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return; await wait(150); } throw new Error('timeout ' + what); };
const post = body => fetch(BASE + '/api/claim', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, ...(await r.json()) }));
let fails = 0; const check = (ok, msg) => { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) fails++; };
const AMOUNTS = [5, 10, 25, 50, 5, 5], PICK = ['NVDA', 'AAPL', 'TSLA'];
const send = (st, m) => st.ws.send(JSON.stringify(m));

// phone-hosted room: Mom hosts, Leo + Sam join, 1 bot = 4 players
const mom = await open('role=phone&create=1&name=Mom'); await until(() => mom.hello && mom.last, 10000, 'create');
const code = mom.hello.code;
const leo = await open(`role=phone&code=${code}&name=Leo`), sam = await open(`role=phone&code=${code}&name=Sam`);
await until(() => leo.hello && sam.hello, 10000, 'join');
send(mom, { t: 'speed', ms: 300 }); send(mom, { t: 'addBot' });
await until(() => mom.last.players.length === 4, 10000, '4 players');
// settings: too few gifts first, then 6 custom gifts from 3 picked stocks
send(mom, { t: 'host', gifts: 3 }); await until(() => mom.last.host.gifts === 3);
const errs0 = mom.msgs.filter(m => m.t === 'error').length;
send(mom, { t: 'start' }); await until(() => mom.msgs.filter(m => m.t === 'error').length > errs0, 5000, 'start error');
check(mom.last.phase === 'lobby' && mom.msgs.filter(m => m.t === 'error').at(-1).err === 'Add 1 more gift or remove players', 'start with 3 gifts for 4 players refused: ' + mom.msgs.filter(m => m.t === 'error').at(-1).err);
send(leo, { t: 'host', gifts: 12 }); await wait(300);
check(mom.last.host.gifts === 3, 'non-host cannot change settings');
send(mom, { t: 'host', stocks: ['NVDA', 'BOGUS'] }); await wait(300);
check(mom.last.host.stocks === 'all' && mom.msgs.filter(m => m.t === 'error').at(-1).err === 'Unknown stock BOGUS', 'unknown ticker rejected by server');
send(mom, { t: 'host', gifts: 6, mode: 'custom', amounts: AMOUNTS, stocks: PICK });
await until(() => mom.last.host.giftCount === 6 && mom.last.host.mode === 'custom' && Array.isArray(mom.last.host.stocks), 5000, 'settings');
const h0 = leo.last.host;
check(h0.total === 100 && JSON.stringify(h0.amounts) === JSON.stringify(AMOUNTS) && JSON.stringify(h0.stocks) === JSON.stringify(PICK) && h0.repeats === true, `players see 6 gifts, $${h0.total} pot, from ${h0.stocks}, repeats ${h0.repeats}`);
send(mom, { t: 'start' });
await until(() => mom.last.host.chain?.status === 'awaiting', 20000, 'awaiting');
send(mom, { t: 'fundSponsor' }); // sponsored demo pot, test-host-fund covers the host wallet path
await until(() => mom.last.phase === 'play', 10000, 'play');
check(mom.last.gifts.length === 6 && mom.last.gifts.every(g => !g.open && g.value == null), '6 wrapped gifts, values hidden');
const auto = ph => ph.ws.on('message', () => { const s = ph.last; if (s?.phase === 'play' && s.chooser === ph.hello.pid && ph.b !== s.events.at(-1)?.id) { ph.b = s.events.at(-1)?.id; send(ph, s.finalSwap ? { t: 'keep' } : { t: 'unwrap', gift: s.gifts.find(x => !x.open).id }); } });
auto(mom); auto(leo); auto(sam);
for (const ph of [mom, leo, sam]) if (ph.last.chooser === ph.hello.pid) ph.ws.emit('message', '{"t":"noop"}');
await until(() => mom.last.phase === 'end', 120000, 'end');
const s = mom.last;
check(s.leftover === 2 && s.gifts.filter(g => !g.open).length === 2, `game over, ${s.leftover} unopened gifts go back to the host`);
check(s.gifts.filter(g => g.open).every(g => PICK.includes(g.ticker) && AMOUNTS.includes(g.value)), 'opened gifts: ' + s.gifts.filter(g => g.open).map(g => `${g.ticker} $${g.value}`).join(', '));
await until(() => mom.last.host.funded, 120000, 'funded');
const potId = BigInt(mom.last.host.chain.potId), fundTx = mom.last.host.fundTx;
check(mom.last.host.chain.escrow.toLowerCase() === dep.escrow.toLowerCase(), `pot ${potId} on escrow ${dep.escrow}, fund tx ${X(fundTx)}`);

// on chain: every gift has its own amount in a picked stock
const gifts = await pub.readContract({ address: dep.escrow, abi: ABI, functionName: 'getGifts', args: [potId] });
const byAddr = Object.fromEntries(Object.entries(dep.stocks).map(([t, x]) => [x.address.toLowerCase(), t]));
const price = {}; for (const t of PICK) price[t] = await pub.readContract({ address: dep.router, abi: ABI, functionName: 'priceOf', args: [dep.stocks[t].address] });
const usd = gifts.map(g => { const t = byAddr[g.token.toLowerCase()]; return t && price[t] ? Number(g.amount * price[t] / 10n ** 18n) / 1e6 : NaN; });
check(gifts.length === 6, 'escrow holds 6 gifts');
check(gifts.every(g => PICK.includes(byAddr[g.token.toLowerCase()])), 'every gift token is one of ' + PICK.join(', ') + ': ' + gifts.map(g => byAddr[g.token.toLowerCase()]).join(', '));
check(JSON.stringify(usd.map(Math.round).sort((a, b) => a - b)) === JSON.stringify(AMOUNTS.slice().sort((a, b) => a - b)), 'gift USD on chain (amount x router price): ' + usd.map(v => v.toFixed(2)).join(', '));
check(s.gifts.filter(g => g.open).every(g => byAddr[gifts[g.escrowIdx].token.toLowerCase()] === g.ticker && gifts[g.escrowIdx].amount === BigInt(g.value * 1e6) * 10n ** 18n / price[g.ticker]), 'opened gifts match chain token + amount at their secret escrow index (revealed after the end): ' + s.gifts.map(g => g.id + '->' + g.escrowIdx).join(' '));
const pot = await pub.readContract({ address: dep.escrow, abi: ABI, functionName: 'getPot', args: [potId] });
check(pot.total === 100_000_000n, `pot total pulled ${Number(pot.total) / 1e6} USDC = sum(amounts)`);

// Leo claims: balance equals his gift's amount at the router price
const lg = s.gifts.find(g => g.owner === leo.hello.pid), to = privateKeyToAccount(generatePrivateKey()).address;
const rc = await post({ code, pid: leo.hello.pid, key: leo.hello.key, address: to });
const want = BigInt(Math.round(lg.value * 1e6)) * 10n ** 18n / price[lg.ticker];
const bal = await pub.readContract({ address: dep.stocks[lg.ticker].address, abi: ABI, functionName: 'balanceOf', args: [to] });
check(rc.ok && bal === want, `Leo claimed $${lg.value} of ${lg.ticker}: ${bal} == ${want} (tx ${rc.ok ? X(rc.tx) : rc.err})`);

// leftovers back to the host
await until(() => mom.last.host.returned?.status === 'done', 120000, 'leftovers returned');
const ret = mom.last.host.returned;
const left = s.gifts.filter(g => !g.open).map(g => g.escrowIdx);
const after = await pub.readContract({ address: dep.escrow, abi: ABI, functionName: 'getGifts', args: [potId] });
check(left.every(i => after[i].claimed), `unopened gifts ${left} claimed on chain`);
let toHost = 0;
for (const x of ret.gifts) {
  const r = await pub.getTransactionReceipt({ hash: x.tx });
  const ev = parseEventLogs({ abi: ABI, logs: r.logs, eventName: 'GiftClaimed' })[0];
  if (ev && ev.args.to.toLowerCase() === dep.relayer.toLowerCase() && ev.args.potId === potId && left.includes(Number(ev.args.giftIdx)) && ev.args.amount === after[Number(ev.args.giftIdx)].amount) toHost++;
  console.log(`  gift ${x.gift} (${x.symbol}, ${x.amount}) -> host ${ret.to}: ${X(x.tx)}`);
}
check(toHost === 2, `2 leftover gifts returned to the host ${dep.relayer} (GiftClaimed to host)`);
const late = await post({ code, pid: sam.hello.pid, key: sam.hello.key, address: to });
check(late.ok, 'Sam can still claim his own gift: ' + (late.tx ? X(late.tx) : late.err));
fs.writeFileSync(process.env.OUT || 'test-budget-chain.last.json', JSON.stringify({ chainId: CHAIN_ID, code, potId: Number(potId), escrow: dep.escrow, fundTx, claimTx: rc.tx, samTx: late.tx, returned: ret, gifts: gifts.map((g, i) => ({ i, ticker: byAddr[g.token.toLowerCase()], usd: usd[i] })) }, null, 2));
console.log(fails ? `${fails} FAILED` : 'ALL PASS');
process.exit(fails ? 1 : 0);
