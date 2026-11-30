import 'dotenv/config';
import { setTimeout } from 'node:timers/promises';
import express from 'express';
import { Contract, Wallet, getAddress } from 'ethers';
import connectEthereum, { mintFee, required } from './config.js';
import getNetwork from './network.js';
import Factory from './factory.js';
import RadiantRPC from './RadiantRPC.js';
import Relayer from './relayer.js';
import Payout from './payout.js';
import verifyGovernance, { governanceOwners } from './governance.js';

const app = express();

/** Starts the custody worker and a read-only local health endpoint. */
async function main(): Promise<void> {
  process.umask(0o077);
  const network = getNetwork();
  const fee = mintFee(network);
  const factoryAddress = getAddress(required('FACTORY_ADDRESS'));
  const tokenAddress = getAddress(required('TOKEN_ADDRESS'));
  const merchant = getAddress(required('MERCHANT_ADDRESS'));
  const depositAddress = required('RXD_DEPOSIT_ADDRESS');
  const signerKey = required('CUSTODIAN_PRIVATE_KEY');
  const radiant = new RadiantRPC(required('RADIANT_RPC_URL'), network.radiant);
  const governance = network.radiant !== 'regtest' || process.env.GOVERNANCE_ADDRESS
    ? getAddress(required('GOVERNANCE_ADDRESS')) : undefined;
  const owners = governance ? governanceOwners() : [];
  const provider = await connectEthereum(network);

  try {
    const factory = new Factory(provider, factoryAddress, new Wallet(signerKey, provider), network.ethereumBlock);
    radiant.assertAddress(depositAddress);
    const factoryId = `${network.chainId}:${factoryAddress}`;
    const statePath = process.env.RELAY_STATE_PATH || 'relay-state.sqlite';
    const worker = new Relayer({
      factoryId,
      statePath,
      merchant,
      depositAddress,
      factory,
      /** Validates this payment and prevents issuance above confirmed reserves. */
      async verifyDeposit(request) {
        const amount = await radiant.confirmedAmount(request.txid, request.address, 6);
        if (amount === undefined || amount - amount * fee / 10_000n !== request.amount) return false;
        if (await radiant.reserves(6) < await factory.liabilities(tokenAddress) + request.amount) {
          throw new Error('Confirmed RXD reserves are insufficient for mint');
        }
        return true;
      },
    });

    const payouts = new Payout(statePath, factoryId, factory, radiant);

    /** Retries durable redemptions before checking backing and processing mints. */
    async function reconcile(): Promise<void> {
      await radiant.assertNetwork();
      await radiant.assertSynced();
      if (governance) await verifyGovernance(provider, governance, owners);
      await factory.validateCustody(tokenAddress, governance);
      await payouts.resume();
      if (await radiant.reserves(6) < await factory.liabilities(tokenAddress)) {
        throw new Error('Confirmed RXD reserves are below outstanding liabilities');
      }
      if (await factory.mintingFinished()) return;
      await factory.validateMerchant(merchant, depositAddress);
      await radiant.assertCustodyAddress(depositAddress);
      await worker.poll();
    }

    if (process.argv.includes('--once')) {
      try {
        await reconcile();
      } finally {
        payouts.close();
        await worker.close();
      }
      return;
    }

    let lastSuccess: number | undefined;
    let metadata: { name: string; symbol: string; decimals: string; owner: string } | undefined;
    const token = new Contract(tokenAddress, [
      'function name() view returns (string)',
      'function symbol() view returns (string)',
      'function decimals() view returns (uint8)',
      'function owner() view returns (address)',
    ], provider);
    app.get('/health', (_req, res) => {
      res.set('Cache-Control', 'no-store');
      if (!metadata || lastSuccess === undefined || performance.now() - lastSuccess > 15_000) {
        res.status(503).json({ ok: false });
        return;
      }
      res.json({ ok: true, token: metadata });
    });

    const stop = new AbortController();
    process.once('SIGTERM', () => stop.abort());
    process.once('SIGINT', () => stop.abort());
    const server = app.listen(Number(process.env.PORT ?? 3001), '127.0.0.1');
    server.on('error', () => {
      console.error('Could not start the relay health endpoint');
      process.exitCode = 1;
      stop.abort();
    });

    try {
      while (!stop.signal.aborted) {
        try {
          await reconcile();
          if (!metadata) {
            const [name, symbol, decimals, owner] = await Promise.all([
              token.name(), token.symbol(), token.decimals(), token.owner(),
            ]);
            metadata = { name, symbol, decimals: String(decimals), owner };
          }
          lastSuccess = performance.now();
        } catch {
          lastSuccess = undefined;
          console.error('Reconciliation failed. Check Factory and Radiant RPC availability and the custody ledger.');
        }
        await setTimeout(5_000, undefined, { signal: stop.signal }).catch(() => {});
      }
    } finally {
      server.close();
      payouts.close();
      await worker.close();
    }
  } finally {
    provider.destroy();
  }
}

main().catch(error => {
  const message = error instanceof Error && !('code' in error) ? error.message : 'Check the testnet RPCs and relay configuration';
  console.error(`Relay stopped: ${message}`);
  process.exitCode = 1;
});

export default app;
