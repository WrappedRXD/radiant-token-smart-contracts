import { HDWallet } from '@radiant-core/sdk';

const network = (process.env.RADIANT_NETWORK ?? 'regtest') as 'mainnet' | 'testnet' | 'regtest';

const wallet = HDWallet.fromMnemonic(
  process.env.RADIANT_MNEMONIC ?? HDWallet.generateMnemonic(),
  { network },
);

const derived = wallet.deriveKey(0);

console.log(JSON.stringify({
  network,
  mnemonic: process.env.RADIANT_MNEMONIC ? 'provided' : 'generated',
  path: derived.path,
  address: derived.address,
  publicKey: derived.publicKey,
  scriptHash: derived.scriptHash,
}, null, 2));
