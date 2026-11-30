import { Contract, getAddress, id, keccak256, ZeroAddress, ZeroHash, type JsonRpcProvider } from 'ethers';
import { required } from './config.js';

// Runtime hashes of the official Safe 1.4.1 artifacts.
const safeRuntime = '0x1fe2df852ba3299d6534ef416eefa406e56ced995bca886ab7a553e6d0c5e1c4';
const proxyRuntime = '0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c';
const sentinel = '0x0000000000000000000000000000000000000001';

/** Reads the reviewed Safe owner set from deployment or runtime configuration. */
export function governanceOwners(): string[] {
  const owners = required('GOVERNANCE_OWNERS').split(',').map(value => getAddress(value.trim()));
  if (owners.length !== 3 || new Set(owners).size !== 3 || owners.includes(ZeroAddress) || owners.includes(sentinel)) {
    throw new Error('GOVERNANCE_OWNERS must list three distinct Safe owners');
  }
  return owners;
}

/** Verifies the official Safe proxy, owner set, quorum and absence of bypass modules. */
export default async function verifyGovernance(provider: JsonRpcProvider, governance: string, owners: readonly string[]): Promise<void> {
  const block = await provider.getBlock('latest');
  if (!block?.hash) throw new Error('No Ethereum block available for Safe verification');
  const blockTag = block.number;
  if (keccak256(await provider.getCode(governance, blockTag)) !== proxyRuntime) {
    throw new Error('Governance must use the official Safe 1.4.1 proxy');
  }
  const safe = new Contract(governance, [
    'function masterCopy() view returns (address)',
    'function getThreshold() view returns (uint256)',
    'function getOwners() view returns (address[])',
    'function getModulesPaginated(address,uint256) view returns (address[],address)',
  ], provider);
  const overrides = { blockTag };
  const singleton = await safe.masterCopy(overrides);
  if (keccak256(await provider.getCode(singleton, blockTag)) !== safeRuntime) {
    throw new Error('Governance must use the official Safe 1.4.1 implementation');
  }
  const [threshold, configured, modules, guard] = await Promise.all([
    safe.getThreshold(overrides),
    safe.getOwners(overrides) as Promise<string[]>,
    safe.getModulesPaginated(sentinel, 1, overrides),
    provider.getStorage(governance, id('guard_manager.guard.address'), blockTag),
  ]);
  if (threshold !== 2n || configured.length !== 3 || !owners.every(owner => configured.includes(owner))) {
    throw new Error('Safe quorum or owners do not match the reviewed 2-of-3 configuration');
  }
  if (modules[0].length || modules[1] !== sentinel || guard !== ZeroHash) {
    throw new Error('Safe must have no active module or transaction guard');
  }
  if ((await provider.getBlock(blockTag))?.hash !== block.hash) {
    throw new Error('Ethereum chain changed during Safe verification');
  }
}
