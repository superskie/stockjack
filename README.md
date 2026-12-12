# Stockjack

White Elephant with tokenized stocks on Base. Built for Base's Stocks Maxxing season.

The host funds one pot. Friends join by scanning a QR code, then take turns to unwrap a mystery gift or steal one that is already open. After three steals a gift locks. One golden gift is worth more than the rest. At the end everyone claims their stock token with a passkey, with no app, no brokerage account and no gas.

- Live (Base mainnet): https://stockjack-mainnet.pages.dev
- Testnet build: https://stockjack.pages.dev

## How it works

- **TV + phones.** `public/tv.html` is the game board, a felt-diorama 3D room built with Three.js. `public/phone.html` is the controller. A host can also run a game from a phone only.
- **Server.** `server.mjs` runs the WebSocket game. Game rules live in `server/game.mjs` and onchain logic in `server/chain.mjs`.
- **Funding.** The host pays one pot in USDC, or deposits stock tokens they already own. `AeroStockRouter` swaps the USDC into Coinbase tokenized stocks (NVDAc, AAPLc, TSLAc, GOOGLc, MSFTc, AMZNc, METAc). `StockjackEscrow` holds every gift. Gift order is a secret permutation, so nobody knows which wrapped gift holds which stock.
- **Claims.** When the game ends, the oracle signs one claim per gift. A relayer pays the gas, and the winner receives the stock token in their passkey smart wallet (Base Account) or any address. Gifts nobody claims return to the host.
- **Safety.** Per-pot and per-gift caps, a pause switch, an optional host allowlist, and signed cancel tickets that expire. The escrow went through two audit-and-fix rounds (`review/mainnet/`).

## Contracts (Base mainnet, chain 8453)

| Contract | Address |
| --- | --- |
| StockjackEscrow | `0xf0FD90a24B0F29c09D9db2A45F0D393DF4345149` |
| AeroStockRouter | `0x13ec78af5E133f0D893805b3A4Ab12605c8B3BB5` |

The source is in `contracts/src`. Tests run with Foundry, including fork tests against real Base pools: `cd contracts && forge test`.

## Run locally

```bash
npm install
PORT=8820 node server.mjs          # testnet / mock mode
CHAIN_ID=8453 PORT=8821 node server.mjs  # mainnet mode (needs key files, see server/keys.mjs)
```

Open `http://localhost:8820/play` on a TV or laptop, then scan the QR code with phones.

Tests: `node test-game.mjs`, `BASE=http://localhost:8820 node test-protocol.mjs`, and the `test-mainnet-*.mjs` suite (needs an anvil fork of Base).

## Compliance

Stockjack is not available to US persons. There is no trading inside the app, only gifts that are funded, won and claimed. Pots are capped during the beta.
