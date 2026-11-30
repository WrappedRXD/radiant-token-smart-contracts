# WRXD custody relay

The relay uses the Wrapped BTC merchant and custodian roles implemented in [ethereum/](../ethereum/). A merchant submits a mint request after depositing RXD. The custodian operates the relay, which verifies the deposit before confirming the mint. To redeem, the merchant sets their Radiant payout address, approves the Factory and burns WRXD. Two of the three Radiant signers approve the RXD payment, and the relay settles it against that burn.

## Configure the networks

Use Node.js 22.13 or newer and run `npm ci` in the relay directory. Use [.env.example](.env.example) as a template. Keep role credentials in separate deployment, merchant and custodian environments.

| `RELAY_NETWORK` | Ethereum chain ID | Radiant chain |
| --- | --- | --- |
| `local` | 31337, loopback | regtest, loopback |
| `testnet` | 11155111, Sepolia | Radiant testnet |
| `mainnet` | 1 | Radiant mainnet |

Use HTTPS for remote RPCs and configure their final endpoints directly. The relay rejects HTTP redirects. Radiant Core needs `txindex=1` and a dedicated watch-only wallet for the vault. Give the RPC credentials and both SQLite files the same access restrictions as the custody process. Back up the outboxes in durable storage. Use a single active custody process per Ethereum signer. The contract accounts for one Radiant transaction per mint or redemption.

## Prepare the Radiant vault

1. Have three independent custodians of signing keys generate their own Radiant keys outside the relay. Exchange only their compressed public keys. Set `RXD_CUSTODY_PUBLIC_KEYS` to the three comma-separated public keys. The relay sorts the keys and derives a P2SH address that requires two signatures. This setting is required on testnet and mainnet. The local single-key demo can omit it.
2. From `relay/`, run `npx tsx scripts/custody-vault.ts` with the target `RELAY_NETWORK`. Have each signer verify the resulting address and redeem script against the three agreed keys. This deployment configuration supports one deposit address and merchant route. Keep the agreed redeem script and signer recovery information backed up.
3. Create a Radiant Core wallet with private keys disabled, for example `radiant-cli createwallet wrxd-reserves true`. Import the derived address with `radiant-cli -rpcwallet=wrxd-reserves importaddress <vault-address> WRXD` before opening deposits. Wait for any rescan to finish. Point `RADIANT_RPC_URL` at the wallet RPC endpoint ending in `/wallet/wrxd-reserves`. Set `RXD_DEPOSIT_ADDRESS` to the derived address and register it for the merchant in the Factory. Keep all three Radiant private keys outside the relay and its RPC node.

## Deploy and wire the contracts

1. Compile the Ethereum package with Truffle and Solidity 0.8.17. Record the compiler settings and commit that produced the artifacts. `ETHEREUM_ARTIFACTS` defaults to `../ethereum/build/contracts` when run from `relay/`.
2. Set `RELAY_NETWORK`, `RPC_URL`, `DEPLOYER_PRIVATE_KEY`, `GOVERNANCE_ADDRESS`, `GOVERNANCE_OWNERS`, `CUSTODIAN_ADDRESS`, `MERCHANT_ADDRESS` and `DEPLOYMENT_STATE_PATH`. Use separate roles. Set `GOVERNANCE_OWNERS` to the three reviewed comma-separated Safe owner addresses. The deployer checks the official Safe 1.4.1 proxy and implementation runtime hashes, the exact owner set, a threshold of two, and the absence of modules and a transaction guard.
3. Run `npx tsx scripts/deploy.ts` for an unsigned preview. Review the chain, addresses and ordered steps. After reviewing, the same command with `--broadcast` records each signed EIP-1559 transaction before sending it, verifies its receipt, and prints the addresses and transaction hashes. If interrupted, resume with the original SQLite journal, artifacts, roles, RPC and deployer. A reverted or replaced transaction needs manual investigation. Keep that deployer nonce stream exclusive to this deployment.
4. The multisig calls `claimOwnership()` on Controller and Members. Verify both owners, bytecode and wiring on chain. The Controller owns WRXD. The custodian registers a **fresh, dedicated** RXD deposit address for the merchant in the Factory. The merchant sets their own Base58Check P2PKH or P2SH payout address. Ethereum mainnet accepts Radiant mainnet prefixes, and test deployments accept Radiant testnet/regtest prefixes.
5. Treat an existing deployment with the earlier Factory as a migration. Halt issuance, reconcile the old supply, outstanding burns and wallet, and plan a cutover before directing traffic to the new contracts. The deploy command creates fresh contracts and an empty TXID ledger.

## Mint and check reserves

Set `MINT_FEE_BPS` explicitly for mainnet. The requested WRXD is the confirmed RXD deposit minus the fee, both in units of 10⁻⁸. The fee in photons is rounded down. For example, 200 bps on a deposit of 1.23456789 RXD produces 1.20987654 WRXD.

The merchant sets `AMOUNT_RXD` to the **net amount** and `RXD_TXID` to the deposit, then runs `npx tsx scripts/02-create-mint-request.ts`. Run `npm run build` and `npm start` in the custodian environment. The supervisor restarts the worker after it exits and preserves the SQLite state. Stop it with SIGTERM or SIGINT. With the supervised worker stopped, `npm start -- --once` runs one pass and returns its exit status.

The relay requires six Radiant confirmations, checks the serialized payment and verifies that confirmed native RXD in the configured vault covers total WRXD supply plus all unpaid burns and the new mint. The Factory also prevents reusing a consumed TXID across mint and redemption, including case variants. Keep the custodian's Ethereum signer exclusive to the verified workflow. The contracts trust the custodian for Radiant facts. The Safe can call `Controller.finishMinting()` once to permanently close new issuance. Previously requested mints cannot settle after this point. Burns and refunds of existing redemptions remain available when the token is unpaused.

The relay revalidates contract wiring, custodian authority and the merchant deposit route each pass. Removing a merchant disables their pending mints while the custodian can still settle burns that were already recorded.

`GET /health` on loopback returns 200 after a successful reconciliation. It returns 503 after a failed pass or when its last success is older than 15 seconds. A worker restart briefly leaves the endpoint unavailable. Track pending payout commitments and monitor both chain tips and reserves. Stop issuance and reconcile if reserves fall below liabilities.

## Settle and resume a redemption

1. After the Ethereum burn finalizes, construct a native RXD transaction using only vault inputs. Pay **exactly** the burn amount to the recorded destination, fund the network fee from the vault's reserve buffer, and return any change to the same vault. Each of the two signers independently verifies the burn, destination, previous outputs, fee and change, then signs all inputs and outputs with `SIGHASH_ALL|FORKID` in their own signing environment. Pass the partially signed transaction from the first signer to the second. Save the fully signed hex in a private file and leave the transaction unbroadcast.
2. Run `npx tsx scripts/06-settle-burn.ts --enqueue <burn-nonce> <signed-file>` using the same environment and SQLite file as the worker. The command checks the destination, amount, input ownership, change and mempool acceptance before recording a new payout. In the Radiant Core 3.1.2 regtest, `signrawtransactionwithkey` returned `complete: false` even when two valid P2SH signatures were present. Use `testmempoolaccept` to confirm that the resulting transaction is accepted. The worker commits the TXID to Ethereum and broadcasts only after the commitment finalizes.
3. The worker retries queued payouts after a restart and confirms the burn after six Radiant confirmations. With the service stopped, omit `--enqueue` to settle manually in one pass. If the database is lost, queue the original signed file. The Factory only permits the recorded transaction, even with an empty local outbox.
4. The original requester can call `Factory.cancelBurnRequest(requestHash)` before a payout is registered. The original amount is restored to that requester and the redemption is closed. To change the payout address, cancel, configure the new address, and submit a new burn.
5. If a registered payout fails transiently, retry the same TXID. If a confirmed competing transaction spends one of its inputs, run `npx tsx scripts/07-prepare-burn-recovery.ts <burn-nonce> <original-signed-file> <conflicting-txid>`. The script checks the original TXID, the shared input, that the original payout has no confirmations, that the competing spend has six confirmations, and that the competing spend did not pay the original recipient. It prints unsigned Safe transaction data. Two governance owners review the Radiant evidence, ensure it is still current before signing, and execute the call to restore the exact amount to the original requester. The original payout TXID stays reserved. A refund requires an unpaused token and the contract relies on the Safe to attest the Radiant evidence.
6. A missing signed file or a payout that cannot be confirmed or shown to conflict requires custody incident handling. Preserve both chains' evidence and the signed file. There is no timeout that authorizes a refund of a still-payable transaction.

## First live deployment

- Rehearse the release artifacts and role assignments on the intended test networks. Record the compiler inputs, reviewed code revision, verified bytecode, receipts and the Safe's on-chain configuration.
- Test monitoring and recovery on the intended host. Back up both private SQLite journals and the signed payout files, rehearse restoration, and confirm someone receives reserve, RPC and stalled-payout alerts. Configure host-level service supervision for host or supervisor failures.
- After the deploy and Safe ownership claims, verify token, controller, members and Factory wiring, confirm the dedicated wallet and configured fees, and reconcile liabilities and reserves before opening merchant deposits.

## Local tests

Run `npm run build` and `npm test`. For `npm run test:integration`, compile the Ethereum artifacts and start an isolated Hardhat node. Optionally start a **disposable** Radiant regtest wallet with `txindex=1` and set `RELAY_TEST_RADIANT_DATADIR`, `RELAY_TEST_RADIANT_URL` and `RELAY_TEST_EVM_URL` to exercise actual mining, deployment resume, mint, and payout recovery. The integration test generates its own EVM keys and disables local dotenv loading.

The two-node test deploys an official Safe 1.4.1 and funds a separate Radiant 2-of-3 vault with disposable keys. It verifies governance, rejection of a single Radiant signature, change returned to the vault, and one-time settlement after worker restarts. It downloads the pinned Safe artifact archive and checks its SHA-512 digest. Set `RELAY_TEST_SAFE_TARBALL` to a previously downloaded copy to run offline. The diagnostics record the temporary contract owners and local transaction hashes.

The same two-node test disconnects each RPC independently and verifies that `/health` goes from 503 back to 200. It kills the worker after Ethereum accepts the mint and after Radiant accepts the payout, withholding each acknowledgement. It checks that the supervisor restarts the worker and that the chains record one mint and one redemption.

The live regtest also checks payout address rejection, Safe owner-set verification, permanent issuance closure, requester cancellation, and a Safe-authorized refund with a mined conflicting Radiant spend.
