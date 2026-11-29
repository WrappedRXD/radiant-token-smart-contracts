import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Relayer, { type MintRequest } from '../src/relayer.js';

const merchant = '0x0000000000000000000000000000000000000001';
const depositAddress = 'merchant-testnet-deposit';
const txid = 'ab'.repeat(32);

/** Builds a pending mint for the registered merchant. */
function pending(hash: string, id = txid): MintRequest {
  return { hash, merchant, txid: id, address: depositAddress, amount: 123_456_789n, status: 'pending' };
}

test('recovers an ambiguous broadcast and rejects another request for the same deposit', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-resume-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const original = pending('original');
  const duplicate = pending('duplicate', txid.toUpperCase());
  const attempts: string[] = [];
  const options = {
    factoryId: 'test',
    statePath: join(directory, 'state.sqlite'),
    merchant,
    depositAddress,
    factory: {
      /** Returns the state the chain currently reports. */
      async readRequests() {
        return [original, duplicate];
      },
      /** Simulates a provider disconnect before the receipt was returned. */
      async confirm(hash: string) {
        attempts.push(hash);
        if (attempts.length === 1) throw new Error('connection lost');
        original.status = 'approved';
      },
    },
    /** Simulates a funded and confirmed deposit. */
    async verifyDeposit() { return true; },
  };

  const worker = new Relayer(options);
  await assert.rejects(worker.poll(), /connection lost/);
  await worker.close();

  const restarted = new Relayer(options);
  try {
    await Promise.all([restarted.poll(), restarted.poll()]);
    await restarted.poll();
    assert.deepEqual(attempts, ['original', 'original']);
    assert.equal(duplicate.status, 'pending');
  } finally {
    await restarted.close();
  }
});

test('reserves a deposit atomically when two workers share the ledger', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-race-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const first = pending('first');
  const second = pending('second');
  const sent: string[] = [];

  /** Creates a worker with its own chain snapshot and a shared SQLite file. */
  function worker(request: MintRequest): Relayer {
    return new Relayer({
      factoryId: 'test',
      statePath: join(directory, 'state.sqlite'),
      merchant,
      depositAddress,
      factory: {
        /** Returns the pending request observed by this worker. */
        async readRequests() { return [request]; },
        /** Records which request was authorized to emit. */
        async confirm(hash) { sent.push(hash); },
      },
      /** Simulates the same verified deposit seen by both workers. */
      async verifyDeposit() { return true; },
    });
  }

  const workers = [worker(first), worker(second)];
  try {
    await Promise.all(workers.map(instance => instance.poll()));
    assert.equal(sent.length, 1);
  } finally {
    await Promise.all(workers.map(instance => instance.close()));
  }
});

export default Relayer;
