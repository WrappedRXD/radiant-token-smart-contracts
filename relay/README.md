# WRXD mint relay

The relay follows the Wrapped BTC custody flow implemented in [ethereum/](../ethereum/). A merchant submits `Factory.addMintRequest` on Sepolia. The relay verifies the RXD deposit on Radiant testnet and submits `Factory.confirmMintRequest` as the custodian.

## Testnet setup

- Use Node.js 22.13 or newer and run `npm ci` in this directory.
- Use [.env.example](.env.example) to configure Sepolia, the existing WRXD and Factory addresses, and a funded custodian authorized in `Members`.
- Register the merchant on-chain and configure a dedicated Radiant **testnet** deposit address for that merchant in the Factory.
- Set `RADIANT_RPC_URL` to a Radiant Core testnet node with `txindex=1` and a synchronized chain. Use loopback or HTTPS with RPC credentials. The relay verifies the genesis block before signing.
- Set `RELAY_STATE_PATH` to a persistent SQLite file on disk. Run the worker under the authorized custodian with the same ledger path across restarts. Coordinate custodian activity so all confirmations for this Factory go through the relay.
- Keep the merchant key in the merchant process and the custodian key in the relay process.

## Submit and verify a mint

1. Send a single RXD output to the dedicated testnet address.
2. In the merchant process, set `MERCHANT_PRIVATE_KEY`, `RXD_TXID` (64 hex characters), and `AMOUNT_RXD` (for example, `1.23456789`). Run `npx tsx scripts/02-create-mint-request.ts`.
3. Run `npm run build`, then `npm start` in the custodian process. With the relay stopped, `npm start -- --once` reconciles one pass.
4. The relay waits for six Radiant confirmations and verifies the exact output amount from the serialized transaction. RXD photons and the smallest WRXD units are both 10⁻⁸ of a token. The relay credits one request per Radiant transaction ID.
5. Restart using the same database and check the merchant’s WRXD balance. To exercise duplicate protection, submit a second mint request using the same RXD transaction ID and amount. The second request stays pending and the balance stays unchanged.

The worker rebuilds the list of pending and approved requests from the Factory on each pass. It records a reservation before signing so an interrupted send can retry the same request. A conflicting approval stops reconciliation. A canceled or rejected request with a preexisting reservation keeps that reservation for manual review.

`GET /health` on loopback reports worker health and token metadata. Mint requests are submitted directly by the merchant. The HTTP server provides no signing routes.

## Local verification

- `npm run build` compiles the relay.
- `npm test` covers interrupted sends and shared-ledger concurrency.
- Compile the contracts from `ethereum/` with Truffle and start an isolated Hardhat node from the root. Run `npm run test:integration` in the relay directory. Set `RELAY_TEST_EVM_URL` to a different loopback URL if needed. This test deploys the actual Ethereum contracts and supplies a controlled Radiant RPC fixture to exercise the mint and restarts.
