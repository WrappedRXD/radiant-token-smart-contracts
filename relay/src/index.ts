import 'dotenv/config';
import { setTimeout } from 'node:timers/promises';
import express from 'express';
import { Contract, FetchRequest, JsonRpcProvider, Wallet, getAddress } from 'ethers';
import Factory from './factory.js';
import RadiantRPC from './RadiantRPC.js';
import Relayer from './relayer.js';

const app = express();

/** Reads a required configuration value without printing its contents. */
function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Set ${name} before starting the relay`);
  return value;
}

/** Starts the Sepolia custodian worker and a read-only local health endpoint. */
async function main(): Promise<void> {
  const factoryAddress = getAddress(required('FACTORY_ADDRESS'));
  const tokenAddress = getAddress(required('TOKEN_ADDRESS'));
  const merchant = getAddress(required('MERCHANT_ADDRESS'));
  const depositAddress = required('RXD_DEPOSIT_ADDRESS');
  const signerKey = required('CUSTODIAN_PRIVATE_KEY');
  const radiant = new RadiantRPC(required('RADIANT_RPC_URL'));
  const rpc = new FetchRequest(required('RPC_URL'));
  rpc.timeout = 15_000;
  const provider = new JsonRpcProvider(rpc, undefined, { cacheTimeout: -1 });

  try {
    const network = await provider.getNetwork();
    if (network.chainId !== 11155111n) throw new Error('Ethereum RPC must use Sepolia');

    const factory = new Factory(provider, factoryAddress, new Wallet(signerKey, provider));
    await factory.validate(tokenAddress, merchant, depositAddress);
    await radiant.assertTestnet(depositAddress);
    const worker = new Relayer({
      factoryId: `${network.chainId}:${factoryAddress}`,
      statePath: process.env.RELAY_STATE_PATH || 'relay-state.sqlite',
      merchant,
      depositAddress,
      factory,
      verifyDeposit: request => radiant.verifyDeposit(request.txid, request.address, request.amount, 6),
    });

    if (process.argv.includes('--once')) {
      try {
        await worker.poll();
      } finally {
        await worker.close();
      }
      return;
    }

    let healthy = false;
    const token = new Contract(tokenAddress, [
      'function name() view returns (string)',
      'function symbol() view returns (string)',
      'function decimals() view returns (uint8)',
      'function owner() view returns (address)',
    ], provider);
    app.get('/health', async (_req, res) => {
      try {
        if (!healthy) {
          res.status(503).json({ ok: false });
          return;
        }
        const [name, symbol, decimals, owner] = await Promise.all([
          token.name(), token.symbol(), token.decimals(), token.owner(),
        ]);
        res.json({ ok: true, token: { name, symbol, decimals: String(decimals), owner } });
      } catch {
        res.status(503).json({ ok: false });
      }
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
          await worker.poll();
          healthy = true;
        } catch {
          healthy = false;
          console.error('Mint reconciliation failed. Check Factory and Radiant RPC availability and the deposit ledger.');
        }
        await setTimeout(5_000, undefined, { signal: stop.signal }).catch(() => {});
      }
    } finally {
      server.close();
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
