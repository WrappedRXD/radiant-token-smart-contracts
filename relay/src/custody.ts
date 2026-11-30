import radiant from '@radiant-core/radiantjs';
import type { RadiantNetwork } from './RadiantRPC.js';

/** Derives the native Radiant 2-of-3 vault using only public keys. */
export default function custodyVault(owners: string, network: RadiantNetwork) {
  const keys = owners.split(',').map(key => key.trim().toLowerCase()).sort();
  if (keys.length !== 3 || new Set(keys.map(key => key.slice(2))).size !== 3 ||
      keys.some(key => !/^0[23][0-9a-f]{64}$/.test(key))) {
    throw new Error('RXD_CUSTODY_PUBLIC_KEYS must contain three distinct compressed public keys');
  }
  const redeem = radiant.Script.buildMultisigOut(keys.map(key => new radiant.PublicKey(key)), 2, {});
  const script = radiant.Script.buildScriptHashOut(redeem);
  return {
    address: script.toAddress(network === 'mainnet' ? 'livenet' : 'testnet').toString(),
    script: script.toBuffer().toString('hex'),
    redeemScript: redeem.toBuffer().toString('hex'),
  };
}
