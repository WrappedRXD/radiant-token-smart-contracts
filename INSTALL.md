# Install and run WRXD

WRXD is an ERC-20 backed by Radiant (RXD). The production contracts live in `ethereum/`. The root Hardhat project supplies the local Ethereum node, and `relay/` runs the custody worker.

## Prepare

- Use Linux or WSL with Bash, Git, npm, Node.js **22.13 or later**, `tar`, and `curl`.
- Obtain `radiantd` and `radiant-cli` from an official Radiant Core build. The local integration test expects both binaries in the Git-ignored `node/` directory. Radiant Core **3.1.2** was used in the local tests. [Radiant Core releases](https://github.com/Radiant-Core/Radiant-Core/releases)
- On Linux, check both binaries with `node/radiantd --version` and `node/radiant-cli --version`. If a binary reports missing shared libraries, use a compatible build or install its runtime dependencies before continuing.
- Use disposable accounts and a fresh Radiant data directory for local work. Keep real Ethereum keys, wallet files, RPC credentials, and SQLite journals outside Git. This guide keeps local state under `wrxd-secrets/`, which the repository ignores.

```bash
git clone https://github.com/WrappedRXD/radiant-token-smart-contracts.git
cd radiant-token-smart-contracts
mkdir -p node
# Place the two Radiant Core binaries in node/ before running the local demo.
```

## Install

From the repository root:

```bash
npm install --allow-git=root
npm ci --prefix ethereum
npm ci --prefix relay
(cd ethereum && ./node_modules/.bin/truffle compile --all --config truffle.js)
npm --prefix relay run build
npm --prefix relay test
```

The root Hardhat lockfile contains machine-specific paths, so a fresh clone uses `npm install` to build its local dependency tree. npm 12 needs `--allow-git=root` for the root project's pinned `forge-std` dependency. With an older npm that lacks this option, use `npm install`. The Ethereum and relay packages use their own lockfiles with `npm ci`. [npm configuration](https://docs.npmjs.com/cli/v12/using-npm/config/#allow-git)

The compiler is pinned to Solidity 0.8.17. The relay deployment and integration commands read the Ethereum artifacts in `ethereum/build/contracts/`. A production build only needs the Ethereum and relay packages. The root Hardhat install is for local development and tests.

## Run

### Start both local chains

**Terminal 1**, from the repository root:

```bash
npx hardhat node --hostname 127.0.0.1 --port 8545
```

This starts the Ethereum development chain on chain ID `31337`.

**Terminal 2**, from the repository root:

```bash
umask 077
mkdir -p wrxd-secrets
export WRXD_REGTEST_DIR="$(mktemp -d "$PWD/wrxd-secrets/regtest.XXXXXXXX")"
cat > "$WRXD_REGTEST_DIR/radiant.conf" <<'CONF'
regtest=1
server=1
txindex=1
listen=0
discover=0
dnsseed=0

[regtest]
rpcbind=127.0.0.1
rpcallowip=127.0.0.1
rpcport=18443
CONF
printf 'Radiant data directory: %s\n' "$WRXD_REGTEST_DIR"
./node/radiantd -datadir="$WRXD_REGTEST_DIR"
```

Leave both nodes running. In each additional terminal, set `WRXD_REGTEST_DIR` to the absolute path printed by Terminal 2. Confirm Radiant reports `"chain": "regtest"`:

```bash
./node/radiant-cli -regtest -datadir="$WRXD_REGTEST_DIR" -rpcport=18443 getblockchaininfo
```

### Run the end-to-end demo

From the repository root in a third terminal:

```bash
RELAY_TEST_RADIANT_DATADIR="$WRXD_REGTEST_DIR" \
RELAY_TEST_RADIANT_URL=http://127.0.0.1:18443 \
RELAY_TEST_EVM_URL=http://127.0.0.1:8545 \
npm --prefix relay run test:integration
```

The suite creates disposable EVM accounts, a Safe 2 of 3, and a separate Radiant 2-of-3 vault. It deploys WRXD, mines a deposit to the vault, and exercises mint, redemption, and recovery. The Safe fixture verifies the release archive before loading its bytecode. Set `RELAY_TEST_SAFE_TARBALL` to a previously downloaded Safe 1.4.1 archive to run that part offline.

### Keep a local relay running

The demo shuts down its own relay at the end. To keep one running, use the following bootstrap once with both local nodes running and `WRXD_REGTEST_DIR` set in your terminal. It creates a separate deployment and saves its disposable credentials in the ignored data directory.

From the repository root:

```bash
cd relay
node --import tsx --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Contract, Interface, JsonRpcProvider, Wallet, parseEther, toQuantity } from 'ethers';
import deploySafe from './integration/safe.ts';

const dir = process.env.WRXD_REGTEST_DIR;
assert.ok(dir, 'Set WRXD_REGTEST_DIR to the directory printed by radiantd setup');
const rpc = 'http://127.0.0.1:8545';
const provider = new JsonRpcProvider(rpc, undefined, { cacheTimeout: -1 });
const envFile = await open(join(dir, 'relay.env'), 'wx', 0o600);

/** Runs a wallet command against the isolated Radiant regtest node. */
function radiant(...args) {
  return execFileSync('../node/radiant-cli', ['-regtest', `-datadir=${dir}`, '-rpcport=18443', ...args],
    { encoding: 'utf8' }).trim();
}

try {
  assert.equal((await provider.getNetwork()).chainId, 31337n);
  assert.equal(JSON.parse(radiant('getblockchaininfo')).chain, 'regtest');
  const deposit = radiant('getnewaddress');
  const payout = radiant('getnewaddress');
  const cookie = (await readFile(join(dir, 'regtest', '.cookie'), 'utf8')).trim();
  const colon = cookie.indexOf(':');
  assert.ok(colon > 0);
  const rxd = new URL('http://127.0.0.1:18443');
  rxd.username = cookie.slice(0, colon);
  rxd.password = cookie.slice(colon + 1);

  const [deployer, custodian, merchant, executor, ...owners] =
    Array.from({ length: 7 }, () => Wallet.createRandom().connect(provider));
  for (const account of [deployer, custodian, merchant, executor]) {
    await provider.send('hardhat_setBalance', [account.address, toQuantity(parseEther('10'))]);
  }
  const safe = await deploySafe(executor, owners);
  const config = {
    RELAY_NETWORK: 'local', RPC_URL: rpc, RADIANT_RPC_URL: rxd.href, PORT: '3001',
    GOVERNANCE_ADDRESS: safe.address, GOVERNANCE_OWNERS: owners.map(owner => owner.address).join(','),
    CUSTODIAN_ADDRESS: custodian.address, CUSTODIAN_PRIVATE_KEY: custodian.privateKey,
    MERCHANT_ADDRESS: merchant.address, MERCHANT_PRIVATE_KEY: merchant.privateKey,
    RXD_DEPOSIT_ADDRESS: deposit, MINT_FEE_BPS: '0',
    RELAY_STATE_PATH: join(dir, 'relay-state.sqlite'),
    DEPLOYMENT_STATE_PATH: join(dir, 'deployment-state.sqlite'),
  };
  const { addresses } = JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', 'scripts/deploy.ts', '--broadcast'], {
    encoding: 'utf8',
    env: { ...process.env, ...config, DOTENV_CONFIG_PATH: '/dev/null', DEPLOYER_PRIVATE_KEY: deployer.privateKey },
  }));
  const claim = new Interface(['function claimOwnership()']).encodeFunctionData('claimOwnership');
  for (const target of [addresses.controller, addresses.members]) {
    await safe.execute(target, claim, owners.slice(0, 2));
  }
  const factory = new Contract(addresses.factory, [
    'function setCustodianBtcDepositAddress(address,string)',
    'function setMerchantBtcDepositAddress(string)',
  ], custodian);
  await (await factory.setCustodianBtcDepositAddress(merchant.address, deposit)).wait();
  await (await factory.connect(merchant).getFunction('setMerchantBtcDepositAddress')(payout)).wait();
  Object.assign(config, { FACTORY_ADDRESS: addresses.factory, TOKEN_ADDRESS: addresses.token });
  await envFile.writeFile(Object.entries(config).map(([key, value]) => `${key}=${JSON.stringify(value)}\n`).join(''));
  console.log('Local contracts:', addresses);
  console.log('Local relay configuration:', join(dir, 'relay.env'));
} finally {
  await envFile.close();
  provider.destroy();
}
JS

RELAY_NETWORK=local DOTENV_CONFIG_OVERRIDE=true \
DOTENV_CONFIG_PATH="$WRXD_REGTEST_DIR/relay.env" npm start
```

In another terminal, run `curl --fail http://127.0.0.1:3001/health`. After successful reconciliation, it returns HTTP 200 with WRXD metadata. During RPC trouble or stale reconciliation it returns 503. Stop the relay and the nodes with Ctrl+C. The local Ethereum chain resets when its node stops; use a fresh local configuration for a new chain. The [merchant guide](MerchantGuide.md) covers submitting actual mint and redemption requests.

## Publish (production)

1. **Pin and verify the release.** Use a clean checkout of the reviewed commit. Repeat the Install commands and record the commit, exact compiler settings, and artifacts. Rehearse with `RELAY_NETWORK=testnet` on Sepolia and Radiant testnet before enabling deposits on mainnet.
2. **Prepare governance and custody.** Use an official Safe 1.4.1 proxy with two of three reviewed signers and no active module or guard. Use separate deployer, custodian, and merchant accounts. Sync a private Radiant node with `txindex=1` and prepare a separate Radiant 2-of-3 vault with a watch-only wallet. Configure persistent journals, backups, monitoring, and host-level supervision. [Safe deployments](https://github.com/safe-global/safe-deployments/blob/main/src/assets/v1.4.1/safe.json) · [Radiant vault setup](relay/README.md#prepare-the-radiant-vault)
3. **Review the deploy plan.** In `relay/`, securely supply `RELAY_NETWORK=mainnet`, `RPC_URL`, `DEPLOYER_PRIVATE_KEY`, `GOVERNANCE_ADDRESS`, `GOVERNANCE_OWNERS` (three comma-separated addresses), `CUSTODIAN_ADDRESS`, `MERCHANT_ADDRESS`, and `DEPLOYMENT_STATE_PATH`. Run the preview first. Check chain ID 1, roles, predicted addresses, and available ETH. Run the broadcast command only after approval.

   ```bash
   npx tsx scripts/deploy.ts
   # After reviewing the mainnet plan:
   npx tsx scripts/deploy.ts --broadcast
   ```

   The deployer prints the deployed addresses and receipts. To resume an interrupted deployment, reuse the original journal, artifacts, addresses, and signer.

4. **Claim ownership and verify.** Have the Safe call `claimOwnership()` on Controller and Members. Confirm that both are owned by the Safe, that Controller owns WRXD, and that Controller points to the deployed Factory and Members. Verify the four contracts on the explorer using the exact compiler input and settings. Register the merchant's dedicated custody deposit address and set the merchant's own payout address. [Etherscan verification](https://docs.etherscan.io/api-reference/endpoint/verifysourcecode)
5. **Start and pilot the relay.** In the custodian environment, configure the Ethereum RPC and the watch-only Radiant wallet RPC, `FACTORY_ADDRESS`, `TOKEN_ADDRESS`, the merchant and deposit addresses, the Safe and its owners, `CUSTODIAN_PRIVATE_KEY` (the Ethereum signer), `RXD_CUSTODY_PUBLIC_KEYS`, `MINT_FEE_BPS`, and the persistent `RELAY_STATE_PATH`. Start with `npm start`. Confirm HTTP 200 from `/health`, reconcile reserves, and complete a small mint and two-signature redemption before opening deposits. See the [custody runbook](relay/README.md#first-live-deployment) for operation and recovery.

Use `relay/scripts/deploy.ts` for current deployments. The [legacy deployment manual](docs/mainnet-deployment.md) documents the older deployer.
