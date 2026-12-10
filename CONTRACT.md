# Stockjack live contract (server is DONE and tested; do not change server files)

Project: `/home/adek/stocksmaxxing/app` (git; commit with `git -c user.name=hermes -c user.email=a@b commit`).
Run: `PORT=<port> node server.mjs` serves `public/` and a WebSocket at `/ws`. Tests: `node test-game.mjs`, `BASE=http://localhost:<port> node test-protocol.mjs`.
Game core: `server/game.mjs` (read it). Sample states: `docs/sample_lobby.json`, `docs/sample_play.json`, `docs/sample_end.json`.

## Product
White Elephant / Yankee Swap with real tokenized stocks (Coinbase tokenized stocks on Base). A host funds one pot, it becomes one wrapped mystery gift per player ($perGift each). Players join on phones by QR, take turns: UNWRAP a gift (reveals ticker + 12-month move) or STEAL an opened one. A gift locks after 3 steals (3rd thief keeps it). No immediate steal-back (`noStealBack` gift id). The robbed player picks next. Turn timer 30 s, timeout auto-unwraps. Game ends when everyone holds a gift. Then each player claims their stock (claim is a mock for now: testnet, Base Sepolia, "Coming in the next build" style is NOT ok, show a claim screen that says "Testnet demo claim" and a button that marks it claimed locally). US persons can play but not claim. Final values lock at the Jan 4 open. All 12-month figures are demo data (label it).

## WebSocket protocol
- TV: `ws(s)://host/ws?role=tv[&code=XXXX]` (pass the previous code from sessionStorage to rejoin the same room after a reload). Server replies `{t:'hello', role:'tv', code}` then `{t:'state', s}` on every change.
- TV sends: `{t:'addBot'}`, `{t:'fillBots', n}` (fill up to n players), `{t:'kick', pid}`, `{t:'start'}` (needs >= 3 players), `{t:'host', name, perGift}`, `{t:'fund', tx}` (mock funding flag), `{t:'speed', ms}` (bot think time, default 2600), `{t:'again'}` (new game, same players, back to lobby).
- Phone: `ws(s)://host/ws?role=phone&code=XXXX&name=Leo[&us=1]` first time, then `&pid=<pid>` to reconnect (store pid in localStorage per code). Server replies `{t:'hello', role:'phone', code, pid}`. Fatal errors: `{t:'error', err, fatal:true}` (no room, game already started, room full). Non-fatal: `{t:'error', err}`.
- Phone sends: `{t:'unwrap', gift:id}`, `{t:'steal', gift:id}`, `{t:'emote', e:'lol'|'boo'|'gasp'|'love'}`, `{t:'leave'}`.
- HTTP: `GET /api/room/CODE` -> `{ok, code, phase, players}` or 404 `{ok:false, err}`. `/j/CODE` redirects to `/phone.html?code=CODE` (this is the QR target).

## State `s` (see game.mjs `view()`)
`{code, phase:'lobby'|'play'|'end', round, total, chooser:pid|null, msLeft, turnMs, noStealBack, maxSteals, host:{name, perGift, funded, chain}, players:[{id,name,color,bot,connected,hat,us}], order:[pid...], gifts:[open? {id, open:true, ticker, name, col, ret, owner, steals, locked, wrap:[c1,c2]} : {id, open:false, wrap}], events:[last 8 {id, type:'join'|'start'|'unwrap'|'steal'|'end'|'emote', pid, from?, gift?, ticker?, locked?, e?}]}`.
Animate from NEW events (track the last seen `events[].id`). `msLeft` is server time left at send time; count down locally.

## Copy rules
English UI. NO em dashes, NO en dashes, NO semicolons in visible text. Short, warm, funny. Keep the compliance lines: "Not available to US persons", unclaimed gifts return to the host after 14 days, fees paid by host, "12-month moves are demo data".

## Visual language (must keep)
The approved mockups are the felt / needle-felt diorama style by Fable in `public/tv.html`, `public/phone.html`, `public/demo.html`, `public/felt.css` (copied from `/home/adek/stocksmaxxing/mockup`, see `mockup/FABLE_NOTES.md` and `mockup/shots/v6_*`). Live screens must look like those mockups: felt patches with stitched edges, embroidered coin badges, bean characters. Reuse their code, do not restyle.

## Chain mode (optional, Base Sepolia)
- `server/chain.mjs` turns on when `chain/<CHAIN_ID>.json` (default 84532) and the relayer key file exist and the relayer has ETH. `CHAIN=off` forces the old mock. Env: `CHAIN_ID`, `RPC_URL`, `STOCKJACK_KEY_FILE` (default `~/.stockjack/relayer.key`).
- On start the relayer mints test USDC and calls `StockjackEscrow.openPot` with the gift tickers in gift order. State: `host.chain = {id, name, escrow, explorer, potId, status:'funding'|'funded'|'error', fundUrl}`, `host.fundTx`, `host.funded=true` once mined. Without chain mode `host.chain` stays the string `'base-sepolia'`.
- `POST /api/claim {code, pid, address}` -> `{ok, tx, url, to, symbol, amount}` or `{ok:false, err}` (400 bad address, 403 US person, 404 room/player, 409 not ended / no gift / already claimed / not on chain, 429 rate limit, 502 tx failed). Gasless: the oracle signs EIP-712 `Claim(potId, giftIdx, to)` and the relayer submits.
- Claims show in state as `players[].claim = {status:'pending'|'done', to, tx, url, symbol, amount}`.
- Contracts: `contracts/` (Foundry). `forge test` in `contracts/`. Deploy: `forge build` then `RPC_URL=... node contracts/deploy.mjs` writes `chain/<chainId>.json`. E2E: `test-chain.mjs`.
- Persistence: every room is saved to `data/rooms/<CODE>.json` (gitignored, `DATA_DIR` env overrides) with atomic tmp+rename writes, debounced 500 ms, flushed immediately around chain txs (`room._fund = {roomId, fromBlock, tx}` before/after `openPot`, `claims[pid].tx` right after a claim is sent). Played rooms stay on disk 15 days (lobby rooms are dropped on idle GC). Idle rooms leave memory after `ROOM_IDLE_MS` (default 30 min) and load lazily on `/api/room`, `/api/claim`, TV `&code=` and phone `&pid=` reconnect. On boot, in-play rooms resume (fresh turn timer), funding in flight is recovered from the openPot receipt or the `PotOpened(room)` log (re-sent with the same roomId only when the pot provably does not exist and the relayer has no pending txs), and pending claims are reconciled with `getGift().claimed` / `GiftClaimed`. Restart test: `PORT=8842 CHAIN_ID=31337 RPC_URL=http://127.0.0.1:8545 node test-persist.mjs` (spawns its own server, needs anvil).
