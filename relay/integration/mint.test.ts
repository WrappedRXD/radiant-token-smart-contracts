import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import test from 'node:test';
import radiant from '@radiant-core/radiantjs';
import { Contract, ContractFactory, JsonRpcProvider, parseUnits } from 'ethers';
import Factory from '../src/factory.js';
import RadiantRPC from '../src/RadiantRPC.js';
import Relayer from '../src/relayer.js';

const genesis = '000000000d8ada264d16f87a590b2af320cd3c7e3f9be5482163e830fd00aca2';

/** Reads Truffle artifacts compiled from the Ethereum package. */
async function artifact(name: string) {
  const file = process.env.ETHEREUM_ARTIFACTS ? join(process.env.ETHEREUM_ARTIFACTS, `${name}.json`) :
    new URL(`../../ethereum/build/contracts/${name}.json`, import.meta.url);
  return JSON.parse(await readFile(file, 'utf8'));
}

test('Wrapped BTC custody flow resumes after restart and emits WRXD once', async t => {
  const url = new URL(process.env.RELAY_TEST_EVM_URL ?? 'http://127.0.0.1:8545');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
  const provider = new JsonRpcProvider(url.href, undefined, { cacheTimeout: -1 });
  t.after(() => provider.destroy());
  assert.equal((await provider.getNetwork()).chainId, 31337n);

  const owner = await provider.getSigner(0);
  const custodian = await provider.getSigner(1);
  const merchant = await provider.getSigner(2);
  const amount = parseUnits('1.23456789', 8);
  const address = new radiant.PrivateKey(undefined, radiant.Networks.testnet).toAddress().toString();
  const rawDeposit = new radiant.Transaction().to(address, Number(amount));
  let confirmations = 5;

  const rpc = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
    const result = method === 'getblockhash' ? genesis : { hex: rawDeposit.toBuffer().toString('hex'), confirmations };
    if (method === 'getrawtransaction') assert.equal(params[0], rawDeposit.id);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ id, result, error: null }));
  });
  await new Promise<void>(resolve => rpc.listen(0, '127.0.0.1', resolve));
  t.after(() => rpc.close());
  const listener = rpc.address();
  assert.ok(listener && typeof listener === 'object');
  const rxd = new RadiantRPC(`http://127.0.0.1:${listener.port}`);
  rxd.assertAddress(address);
  await rxd.assertNetwork();

  /** Deploys one contract from the original Ethereum package. */
  async function deploy(name: string, ...args: string[]) {
    const { abi, bytecode } = await artifact(name);
    const contract = await new ContractFactory(abi, bytecode, owner).deploy(...args);
    await contract.waitForDeployment();
    return new Contract(await contract.getAddress(), abi, owner);
  }

  const token = await deploy('WRXD');
  const controller = await deploy('Controller', await token.getAddress());
  const members = await deploy('Members', owner.address);
  const factory = await deploy('Factory', await controller.getAddress());
  const factoryAddress = await factory.getAddress();
  await (await controller.setMembers(await members.getAddress())).wait();
  await (await controller.setFactory(factoryAddress)).wait();
  await (await token.transferOwnership(await controller.getAddress())).wait();
  await (await controller.callClaimOwnership(await token.getAddress())).wait();
  await (await members.setCustodian(custodian.address)).wait();
  await (await members.addMerchant(merchant.address)).wait();
  await (await factory.connect(custodian).getFunction('setCustodianBtcDepositAddress')(merchant.address, address)).wait();

  const requestMint = factory.connect(merchant).getFunction('addMintRequest');
  await (await requestMint(amount, rawDeposit.id, address)).wait();
  await (await requestMint(amount, rawDeposit.id.toUpperCase(), address)).wait();
  const directory = await mkdtemp(join(tmpdir(), 'relay-integration-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = new Factory(provider, factoryAddress, custodian);
  await source.validate(await token.getAddress(), merchant.address, address);

  /** Reopens the worker using a persistent ledger and the wired test contracts. */
  function openWorker(file: string, loseReceipt = false) {
    return new Relayer({
      factoryId: `31337:${factoryAddress}`,
      statePath: join(directory, file),
      merchant: merchant.address,
      depositAddress: address,
      factory: {
        /** Reads the deployed Factory. */
        readRequests: () => source.readRequests(),
        /** Sends and mines the approval, optionally losing the receipt. */
        async confirm(hash) {
          await source.confirm(hash);
          if (loseReceipt) throw new Error('receipt lost');
        },
      },
      /** Verifies the serialized deposit and its current confirmation count. */
      verifyDeposit: async request => await rxd.confirmedAmount(request.txid, request.address, 6) === request.amount,
    });
  }

  const beforeConfirmation = openWorker('mint.sqlite');
  try {
    await beforeConfirmation.poll();
    assert.equal(await token.balanceOf(merchant.address), 0n);
  } finally {
    await beforeConfirmation.close();
  }

  confirmations = 6;
  assert.equal(await rxd.confirmedAmount(rawDeposit.id, address, 6), amount);
  const afterRestart = openWorker('mint.sqlite', true);
  try {
    await assert.rejects(afterRestart.poll(), /receipt lost/);
  } finally {
    await afterRestart.close();
  }
  assert.equal(await token.balanceOf(merchant.address), amount);

  const second = await factory.getMintRequest(1);
  await assert.rejects(factory.connect(custodian).getFunction('confirmMintRequest').staticCall(second.requestHash), /already used/);
  for (const stateFile of ['mint.sqlite', 'empty.sqlite']) {
    const worker = openWorker(stateFile);
    try {
      await worker.poll();
      assert.equal(await token.balanceOf(merchant.address), amount);
      assert.equal(await token.totalSupply(), amount);
      assert.equal((await factory.getMintRequest(1)).status, 'pending');
    } finally {
      await worker.close();
    }
  }
});

export default artifact;
