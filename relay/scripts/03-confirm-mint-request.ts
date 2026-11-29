/** Runs one reconciliation through the same deposit verification and ledger as the service. */
export default async function confirmMintRequests(): Promise<void> {
  process.argv.push('--once');
  await import('../src/index.js');
}

await confirmMintRequests();
