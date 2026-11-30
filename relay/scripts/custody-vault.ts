import 'dotenv/config';
import { required } from '../src/config.js';
import custodyVault from '../src/custody.js';
import getNetwork from '../src/network.js';

/** Prints the deposit address and scripts derived from the three public keys. */
export default function printCustodyVault(): void {
  const vault = custodyVault(required('RXD_CUSTODY_PUBLIC_KEYS'), getNetwork().radiant);
  console.log(JSON.stringify(vault, null, 2));
}

try {
  printCustodyVault();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Could not derive the Radiant vault');
  process.exitCode = 1;
}
