# WRXD Ethereum Mainnet Deployment Manual

The current Ethereum Factory uses the journaled deploy and custody commands described in [the relay runbook](../relay/README.md). The steps below document the legacy deployer and its limitations.


This manual describes how to deploy the current WRXD contracts from a fresh Ubuntu machine.

The deployment creates four contracts:

1. `WRXD`: the ERC-20 token.
2. `Controller`: controls minting, burning, pausing, and token ownership.
3. `Members`: stores the custodian and merchant accounts.
4. `Factory`: creates mint and burn requests and is authorized through `Controller`.

This is a controlled mint/burn system. It does not independently prove custody of RXD. The custodian and merchant operational processes remain part of the trust model.

## Repository Layout

Use the nested EVM packages for deployment work:

- `evm-base-contracts`: shared Solidity 0.8.17 implementation and Truffle tests.
- `ethereum`: Ethereum-specific WRXD contracts, deployment script, and integration tests.
- repository root: Hardhat configuration used mainly to provide a local Ethereum test node at `127.0.0.1:8545`; it is not the mainnet deployment package.

Compile and test both nested packages before a production deployment. Run the deployer from `ethereum`.

## 1. Mainnet Safety Checklist

Do not continue until every item is confirmed:

- You have a real Ethereum mainnet RPC URL.
- The RPC returns chain ID `0x1`.
- The deployer account is funded with enough ETH for all deployment and setup transactions.
- The custodian and merchant accounts are real production accounts.
- The multisig address is the real deployed multisig contract, not an externally owned address unless that is intentional.
- You have verified the multisig can call `claimOwnership()`.
- You have the correct production RXD deposit addresses.
- You have a separate secure backup of the deployment input file.
- The deployment input file is outside the Git repository and is not committed.
- You have a second operator reviewing the addresses and transaction plan.

The checked-in `ethereum/scripts/deployerInputTestrpc.json` contains Hardhat test keys. Never use it on mainnet.

## 2. Prepare Ubuntu

Use a supported Node.js LTS release. Node 26 works with the current root Hardhat tests, but the deployment package should be tested on the exact runtime you intend to use.

```bash
sudo apt update
sudo apt install -y git ca-certificates curl build-essential
```

Install `nvm` for the deployment operator account:

```bash
curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
source "$HOME/.nvm/nvm.sh"
nvm install --lts
nvm use --lts
node --version
npm --version
```

Clone the repository and enter the project:

```bash
git clone YOUR_REPOSITORY_URL radiant-token-smart-contracts
cd radiant-token-smart-contracts
```

Install the root dependencies for the optional local Hardhat node:

```bash
npm ci
```

Install both EVM package dependency trees:

```bash
npm ci --prefix evm-base-contracts
npm ci --prefix ethereum
```

If there is no lockfile on the deployment branch, use `npm install` once, review the generated lockfile, and commit the lockfile before the production deployment.

## 3. Compile and Test

Compile and test the shared implementation:

```bash
cd evm-base-contracts
./node_modules/.bin/truffle compile --all
./node_modules/.bin/truffle test
cd ..
```

Compile and test the Ethereum-specific package:

```bash
cd ethereum
./node_modules/.bin/truffle compile --all
./node_modules/.bin/truffle test
cd ..
```

The `ethereum` tests require an Ethereum JSON-RPC node at `127.0.0.1:8545`.

### Optional Local Test Node

The root Hardhat project exists primarily to provide that local node. In a second terminal, from the repository root, run:

```bash
npx hardhat node --hostname 127.0.0.1
```

Keep that process running while executing the nested Truffle tests. This creates a local chain only; it does not deploy anything to mainnet.

Do not treat a successful compile as a successful deployment rehearsal. The rehearsal should execute the deployer with `--dont-send-tx` and then a complete testnet deployment with real receipts.

## 4. Create a Production Input File

Create the file outside the repository. Example location:

```bash
install -d -m 700 "$HOME/wrxd-secrets"
editor "$HOME/wrxd-secrets/mainnet.json"
chmod 600 "$HOME/wrxd-secrets/mainnet.json"
```

Use this structure:

```json
{
  "privateKey": "0xYOUR_DEPLOYER_PRIVATE_KEY",
  "privateKeyCustodian": "0xYOUR_CUSTODIAN_PRIVATE_KEY",
  "privateKeyMerchant": "0xYOUR_MERCHANT_PRIVATE_KEY",
  "accountMultiSigAddress": "0xYOUR_MULTISIG_CONTRACT_ADDRESS"
}
```

The deployer derives and prints the addresses for the three private keys. Confirm those printed addresses independently before sending transactions.

Never put private keys in:

- Git history
- `.env` files that are uploaded
- shell command history
- issue trackers or chat
- deployment logs

The safest production setup is to use a dedicated deployment wallet with only the ETH required for deployment, then revoke or rotate its access after the deployment.

## 5. Verify the Mainnet RPC

Set the RPC URL in a shell variable without committing it:

```bash
export MAINNET_RPC_URL='https://your-mainnet-rpc.example'
```

Check the chain ID:

```bash
curl -sS "$MAINNET_RPC_URL" \
  -H 'content-type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}'
```

The result must contain:

```json
{"result":"0x1"}
```

Check the latest block and client:

```bash
curl -sS "$MAINNET_RPC_URL" \
  -H 'content-type: application/json' \
  --data '{"jsonrpc":"2.0","id":2,"method":"eth_blockNumber","params":[]}'

curl -sS "$MAINNET_RPC_URL" \
  -H 'content-type: application/json' \
  --data '{"jsonrpc":"2.0","id":3,"method":"web3_clientVersion","params":[]}'
```

Check the deployer balance using Web3:

```bash
node - "$MAINNET_RPC_URL" "$HOME/wrxd-secrets/mainnet.json" <<'NODE'
const fs = require("node:fs");
const Web3 = require("./node_modules/web3");
const [rpcUrl, inputPath] = process.argv.slice(2);
const input = JSON.parse(fs.readFileSync(inputPath, "utf8"));
const web3 = new Web3(rpcUrl);
const account = web3.eth.accounts.privateKeyToAccount(input.privateKey);
(async () => {
  const [networkId, balance] = await Promise.all([
    web3.eth.net.getId(),
    web3.eth.getBalance(account.address)
  ]);
  console.log(JSON.stringify({ address: account.address, networkId, balanceWei: balance }, null, 2));
})().catch(error => { console.error(error); process.exit(1); });
NODE
```

The network ID must be `1`. Estimate the required ETH with your RPC provider and retain a reserve for follow-up transactions and multisig claims.

## 6. Dry Run

Run the compiler/deployer without broadcasting:

```bash
cd ethereum
node scripts/deployer.js \
  --input-file "$HOME/wrxd-secrets/mainnet.json" \
  --gas-price-gwei 2 \
  --rpc-url "$MAINNET_RPC_URL" \
  --dont-send-tx
```

Review:

- deployer address
- custodian address
- merchant address
- multisig address
- network ID and chain ID
- compiler output and errors
- predicted contract addresses

A dry run is not a substitute for a testnet deployment. It does not prove that the production accounts have enough ETH or that the multisig can claim ownership.

## 7. Testnet Rehearsal

Before mainnet, run the same input structure and deployment procedure on an Ethereum testnet. Use testnet-only keys and a testnet multisig. Confirm:

- all transactions are mined
- the predicted and deployed addresses match
- WRXD has symbol `WRXD`, name `Wrapped Radiant`, and 8 decimals
- Controller owns WRXD after the ownership claim
- Factory and Members are configured correctly
- the multisig can claim Controller ownership
- the multisig can claim Members ownership
- the custodian and merchant can submit their intended transactions
- pause, mint, burn, and transfer flows behave as expected

Do not reuse testnet keys, testnet multisig addresses, or testnet RXD addresses on mainnet.

## 8. Mainnet Broadcast

Choose a gas price from the current mainnet conditions and confirm it with the operator reviewing the deployment. Then run:

```bash
cd ethereum
node scripts/deployer.js \
  --input-file "$HOME/wrxd-secrets/mainnet.json" \
  --gas-price-gwei 2 \
  --rpc-url "$MAINNET_RPC_URL"
```

The script deploys and configures contracts in this order:

1. WRXD deployment
2. Controller deployment
3. Members deployment
4. Factory deployment
5. Controller factory configuration
6. Controller members configuration
7. WRXD ownership transfer to Controller
8. Controller claims WRXD ownership
9. Custodian registration
10. Merchant registration
11. Controller ownership transfer to the multisig
12. Members ownership transfer to the multisig
13. Custodian and merchant deposit-address setup

Record every printed address and every transaction hash. The script currently prints addresses but does not provide a durable deployment manifest, so save the terminal output immediately:

```bash
set -o pipefail
cd ethereum
node scripts/deployer.js \
  --input-file "$HOME/wrxd-secrets/mainnet.json" \
  --gas-price-gwei 2 \
  --rpc-url "$MAINNET_RPC_URL" 2>&1 | tee "$HOME/wrxd-secrets/mainnet-deployment-$(date -u +%Y%m%dT%H%M%SZ).log"
```

Do not interrupt the process after a transaction has been broadcast. If it stops, inspect the chain and nonce before retrying. Do not blindly rerun the full deployment, because it will create a second token system.

## 9. Multisig Ownership Claims

The deployer transfers Controller and Members ownership to the multisig as a pending ownership transfer. The multisig must execute these calls:

```text
Controller.claimOwnership()
Members.claimOwnership()
```

Use the multisig UI or multisig transaction service to submit and confirm both calls. Confirm on-chain:

```text
Controller.owner() == multisig address
Members.owner() == multisig address
WRXD.owner() == Controller address
Factory.owner() == Controller address
```

The current ownership implementation requires the pending owner to call `claimOwnership()`. A normal transfer transaction to the multisig address is not enough.

## 10. Post-Deployment Verification

Using the deployed addresses and ABI, verify:

- WRXD name: `Wrapped Radiant`
- WRXD symbol: `WRXD`
- WRXD decimals: `8`
- WRXD total supply: expected initial value
- WRXD owner: Controller
- Controller token: WRXD
- Controller factory: Factory
- Controller members: Members
- Members custodian: production custodian address
- Members contains the production merchant address
- Factory controller: Controller
- Factory deposit addresses: production RXD addresses
- Controller and Members owner: multisig
- token is not paused unless intentionally paused

Also verify the deployment transactions on a block explorer and publish the source code using the exact compiler settings:

- Solidity compiler: `0.8.17`
- Optimizer: enabled
- Optimizer runs: `200`
- OpenZeppelin Contracts: `4.9.6`

Use the explorer’s contract verification tool or a reproducible verification command. Never upload private keys.

## 11. Important Code Review Before Mainnet

The current deployer has production risks that should be reviewed before broadcasting:

- It hardcodes deposit-address strings inside `deployerImplementation.js` instead of accepting them as validated deployment inputs.
- Variable names and comments still contain `Btc` even though the project is WRXD/RXD.
- It uses a fixed gas fallback of `500000` and multiplies it by `1.2`; this should be checked against current mainnet gas limits.
- It uses a manually supplied legacy-style gas price. EIP-1559 fee fields are not supported by the current command interface.
- It predicts contract addresses from the sender and nonce; verify the prediction against the mined receipt.
- It does not write a structured deployment manifest.
- If interrupted after partial broadcast, rerunning can deploy duplicate contracts.
- The multisig claim calls are not executed by this script.

For a production deployment, add receipt validation, transaction-hash persistence, chain-ID assertions, explicit deployment-address inputs, EIP-1559 fee support, and resumable deployment state before using mainnet.

## 12. Emergency and Recovery Rules

- Stop immediately if the chain ID is not `1`.
- Stop if any derived account address is unexpected.
- Stop if the multisig address is not the reviewed address.
- Stop if a transaction is rejected or mined with an unexpected status.
- Do not rerun after partial deployment without identifying the last mined nonce and all deployed addresses.
- A deployed token contract cannot be upgraded by this system. Configuration and ownership mistakes may be irreversible.
- Keep the deployer key offline after successful deployment and transfer of administrative control.
