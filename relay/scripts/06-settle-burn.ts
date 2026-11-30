import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { Wallet, getAddress } from 'ethers';
import connectEthereum, { required } from '../src/config.js';
import Factory from '../src/factory.js';
import getNetwork from '../src/network.js';
import Payout from '../src/payout.js';
import RadiantRPC from '../src/RadiantRPC.js';
import verifyGovernance, { governanceOwners } from '../src/governance.js';

/** Submits or resumes one operator-signed payout using the custody outbox. */
export default async function settleBurn(): Promise<void> {
  const args = process.argv.slice(2);
  const enqueue = args[0] === '--enqueue';
  const [nonce, signedPath] = enqueue ? args.slice(1) : args;
  if (enqueue && !signedPath) throw new Error('Pass the signed transaction file when enqueueing');
  if (!/^\d+$/.test(nonce ?? '')) throw new Error('Pass the burn nonce and optionally a signed transaction file');
  process.umask(0o077);
  const network = getNetwork();
  const factoryAddress = getAddress(required('FACTORY_ADDRESS'));
  const provider = await connectEthereum(network);

  try {
    const radiant = new RadiantRPC(required('RADIANT_RPC_URL'), network.radiant);
    await radiant.assertNetwork();
    await radiant.assertSynced();
    const factory = new Factory(provider, factoryAddress, new Wallet(required('CUSTODIAN_PRIVATE_KEY'), provider), network.ethereumBlock);
    const governance = network.radiant !== 'regtest' || process.env.GOVERNANCE_ADDRESS
      ? getAddress(required('GOVERNANCE_ADDRESS')) : undefined;
    if (governance) await verifyGovernance(provider, governance, governanceOwners());
    await factory.validateCustody(getAddress(required('TOKEN_ADDRESS')), governance);
    const outbox = new Payout(process.env.RELAY_STATE_PATH || 'relay-state.sqlite', `${network.chainId}:${factoryAddress}`, factory, radiant);
    try {
      const signed = signedPath ? (await readFile(signedPath, 'utf8')).trim() : undefined;
      if (enqueue && signed !== undefined) {
        await outbox.enqueue(BigInt(nonce), signed);
        console.log('payout queued');
      } else {
        console.log(await outbox.settle(BigInt(nonce), signed));
      }
    } finally {
      outbox.close();
    }
  } finally {
    provider.destroy();
  }
}

try {
  await settleBurn();
} catch (error) {
  console.error(error instanceof Error && !('code' in error) ? error.message : 'Could not settle burn');
  process.exitCode = 1;
}
