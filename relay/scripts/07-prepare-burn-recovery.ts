import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { Contract, Interface, getAddress } from 'ethers';
import connectEthereum, { required } from '../src/config.js';
import getNetwork from '../src/network.js';
import verifyGovernance, { governanceOwners } from '../src/governance.js';
import RadiantRPC from '../src/RadiantRPC.js';

/** Produces a verified, unsigned Safe call for refunding a conflicted payout. */
export default async function prepareBurnRecovery(): Promise<void> {
  const [nonce, path, conflict] = process.argv.slice(2);
  if (!/^\d+$/.test(nonce ?? '') || !path || !/^[a-f0-9]{64}$/i.test(conflict ?? '')) {
    throw new Error('Pass the burn nonce, original signed payout file and conflicting Radiant TXID');
  }
  const network = getNetwork();
  const provider = await connectEthereum(network);
  try {
    const governance = getAddress(required('GOVERNANCE_ADDRESS'));
    await verifyGovernance(provider, governance, governanceOwners());
    const factoryAddress = getAddress(required('FACTORY_ADDRESS'));
    const factory = new Contract(factoryAddress, [
      'function controller() view returns (address)',
      'function getBurnRequest(uint256) view returns(uint256,address,uint256,string,string,uint256,string,bytes32)',
      'function burnPayout(bytes32) view returns(bytes32)',
    ], provider);
    const controllerAddress = await factory.controller();
    const controller = new Contract(controllerAddress, [
      'function owner() view returns(address)', 'function factory() view returns(address)',
    ], provider);
    if (await controller.owner() !== governance || await controller.factory() !== factoryAddress) {
      throw new Error('Factory must be controlled by the reviewed Safe');
    }
    const finalized = await factory.getBurnRequest(BigInt(nonce), { blockTag: network.ethereumBlock });
    const latest = await factory.getBurnRequest(BigInt(nonce));
    if (finalized[6] !== 'pending' || latest[6] !== 'pending' || finalized[7] !== latest[7]) {
      throw new Error('Expected a finalized pending burn');
    }
    const registered = await factory.burnPayout(finalized[7], { blockTag: network.ethereumBlock });
    if (registered === '0x' + '0'.repeat(64) || registered !== await factory.burnPayout(finalized[7])) {
      throw new Error('Expected a finalized registered payout');
    }

    const rxd = new RadiantRPC(required('RADIANT_RPC_URL'), network.radiant);
    await rxd.assertNetwork();
    await rxd.assertSynced();
    const conflictingTxid = conflict.toLowerCase();
    await rxd.assertPayoutConflict(registered.slice(2), (await readFile(path, 'utf8')).trim(), conflictingTxid, finalized[3]);
    const abi = new Interface(['function recoverBurn(bytes32,string)']);
    console.log(JSON.stringify({
      safe: governance, to: controllerAddress, value: '0', operation: 0,
      data: abi.encodeFunctionData('recoverBurn', [finalized[7], conflictingTxid]),
      burn: nonce, originalTxid: registered.slice(2), conflictingTxid,
    }, null, 2));
  } finally {
    provider.destroy();
  }
}

try {
  await prepareBurnRecovery();
} catch (error) {
  console.error(error instanceof Error && !('code' in error) ? error.message : 'Could not verify the burn recovery');
  process.exitCode = 1;
}
