import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import test, { type TestContext } from 'node:test';
import RadiantRPC from '../src/RadiantRPC.js';
import rpcRequest from '../src/rpc.js';

/** Runs a test RPC on a temporary loopback port. */
async function listen(t: TestContext, handler: RequestListener): Promise<URL> {
  const server = createServer(handler);
  const ready = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await ready;
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return new URL(`http://127.0.0.1:${address.port}`);
}

test('RPC request pins the configured destination and does not follow redirects', async t => {
  let calls = 0;
  const endpoint = await listen(t, (req, res) => {
    calls++;
    res.writeHead(307, { location: `${endpoint.origin}/other` }).end();
  });
  const request = rpcRequest(endpoint.href, 'RPC_URL', true);
  request.body = { jsonrpc: '2.0', method: 'eth_chainId', id: 1 };
  await assert.rejects(request.send(), /RPC_URL redirect rejected/);
  assert.equal(calls, 1);
});

test('Radiant rejects a response for a different RPC request', async t => {
  const endpoint = await listen(t, (_req, res) => {
    res.end(JSON.stringify({ id: 999, result: [], error: null }));
  });
  await assert.rejects(new RadiantRPC(endpoint.href, 'regtest').reserves(6), /Invalid Radiant RPC response/);
});

test('Radiant reserves count distinct confirmed spendable outpoints only', async t => {
  const output = {
    txid: 'ab'.repeat(32), vout: 1, confirmations: 6, amount: '1.23456789', spendable: true,
    scriptPubKey: '76a914' + '11'.repeat(20) + '88ac',
  };
  let outputs = [output, { ...output, vout: 2 }, { ...output, vout: 3, spendable: false }];
  const endpoint = await listen(t, async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { id } = JSON.parse(Buffer.concat(chunks).toString());
    res.end(JSON.stringify({ id, result: outputs, error: null }));
  });
  const radiant = new RadiantRPC(endpoint.href, 'regtest');
  assert.equal(await radiant.reserves(6), 246_913_578n);
  outputs = [output, { ...output, txid: output.txid.toUpperCase() }];
  await assert.rejects(radiant.reserves(6), /Duplicate output/);
  outputs = [{ ...output, confirmations: 5 }];
  await assert.rejects(radiant.reserves(6), /Invalid native output/);
});

export default listen;
