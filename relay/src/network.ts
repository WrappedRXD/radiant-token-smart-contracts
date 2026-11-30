const networks = {
  local: { chainId: 31337n, radiant: 'regtest', ethereumBlock: 'latest' },
  testnet: { chainId: 11155111n, radiant: 'testnet', ethereumBlock: 'finalized' },
  mainnet: { chainId: 1n, radiant: 'mainnet', ethereumBlock: 'finalized' },
} as const;

export type Network = (typeof networks)[keyof typeof networks];

/** Reads one of the explicitly configured EVM/Radiant pairs. */
export default function getNetwork(name = process.env.RELAY_NETWORK ?? 'testnet'): Network {
  if (name !== 'local' && name !== 'testnet' && name !== 'mainnet') {
    throw new Error('RELAY_NETWORK must be local, testnet or mainnet');
  }
  return networks[name];
}
