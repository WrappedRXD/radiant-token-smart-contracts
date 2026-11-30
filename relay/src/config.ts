import { JsonRpcProvider } from 'ethers';
import getNetwork, { type Network } from './network.js';
import rpcRequest from './rpc.js';
import RadiantRPC, { type RadiantNetwork } from './RadiantRPC.js';

/** Reads a required configuration value without printing its contents. */
export function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Set ${name} before running this command`);
  return value;
}

/** Opens the Radiant node with the public custody policy required outside regtest. */
export function connectRadiant(network: RadiantNetwork): RadiantRPC {
  const owners = network === 'regtest' ? process.env.RXD_CUSTODY_PUBLIC_KEYS : required('RXD_CUSTODY_PUBLIC_KEYS');
  return new RadiantRPC(required('RADIANT_RPC_URL'), network, owners?.trim() || undefined);
}

/** Opens only the explicitly configured Ethereum network. */
export default async function connectEthereum(network = getNetwork()): Promise<JsonRpcProvider> {
  const rpc = rpcRequest(required('RPC_URL'), 'RPC_URL', network.radiant === 'regtest');
  const provider = new JsonRpcProvider(rpc, undefined, { cacheTimeout: -1 });
  try {
    if ((await provider.getNetwork()).chainId !== network.chainId) throw new Error('Ethereum RPC chain does not match RELAY_NETWORK');
    return provider;
  } catch (error) {
    provider.destroy();
    throw error;
  }
}

/** Reads a nonnegative fee in basis points. */
export function mintFee(network: Network): bigint {
  const value = network.radiant === 'mainnet' ? required('MINT_FEE_BPS') : process.env.MINT_FEE_BPS ?? '0';
  if (!/^\d{1,4}$/.test(value)) throw new Error('MINT_FEE_BPS must be between 0 and 9999');
  return BigInt(value);
}
