import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import radiantjs from '@radiant-core/radiantjs';
import { Contract, ContractFactory, JsonRpcProvider, Wallet, ZeroAddress, formatUnits, parseEther, parseUnits, toQuantity } from 'ethers';
import deploySafe from './safe.js';
import faultProxy, { supervisedRelay, until } from './faults.js';

const radiantData = process.env.RELAY_TEST_RADIANT_DATADIR;

/** Exercises the shipped commands against funded loopback development nodes. */
async function runRegtest(t: TestContext) {
  assert.ok(radiantData);
  const rpc = new URL(process.env.RELAY_TEST_EVM_URL ?? 'http://127.0.0.1:8545');
  const rxd = new URL(process.env.RELAY_TEST_RADIANT_URL ?? 'http://127.0.0.1:18443');
  for (const url of [rpc, rxd]) assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));

  const provider = new JsonRpcProvider(rpc.href, undefined, { cacheTimeout: -1 });
  t.after(() => provider.destroy());
  assert.equal((await provider.getNetwork()).chainId, 31337n);

  const directory = await mkdtemp(join(tmpdir(), 'wrxd-live-regtest-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  /** Calls the isolated Radiant daemon through its temporary wallet. */
  function radiant(...args: string[]) {
    return execFileSync('../node/radiant-cli', [
      `-datadir=${radiantData}`, `-rpcport=${rxd.port || '18443'}`, ...args,
    ], { encoding: 'utf8' }).trim();
  }

  assert.equal(JSON.parse(radiant('getblockchaininfo')).chain, 'regtest');
  const [miner, deposit] = Array.from({ length: 2 }, () => radiant('getnewaddress'));
  const payoutAddress = new radiantjs.PrivateKey(undefined, radiantjs.Networks.testnet).toAddress().toString();
  radiant('generatetoaddress', '101', miner);
  const rawDeposit = radiant('sendtoaddress', deposit, '1.23456789');
  radiant('generatetoaddress', '5', miner);
  const info = JSON.parse(radiant('getblockchaininfo'));
  assert.equal(info.initialblockdownload, false);
  assert.equal(info.blocks, info.headers);
  assert.ok(Number.isSafeInteger(info.mediantime));

  const [name, password] = (await readFile(join(radiantData, 'regtest', '.cookie'), 'utf8')).trim().split(':');
  rxd.username = name;
  rxd.password = password;

  const deployer = Wallet.createRandom().connect(provider);
  const safeOwners = Array.from({ length: 3 }, () => Wallet.createRandom().connect(provider));
  const [firstOwner, secondOwner, thirdOwner] = safeOwners;
  const custodian = Wallet.createRandom().connect(provider);
  const merchant = Wallet.createRandom().connect(provider);
  const safeExecutor = Wallet.createRandom().connect(provider);
  const signers = [deployer, custodian, merchant, safeExecutor, ...safeOwners];
  assert.equal(new Set(signers.map(signer => signer.address)).size, signers.length);
  for (const signer of [deployer, custodian, merchant, safeExecutor]) {
    await provider.send('hardhat_setBalance', [signer.address, toQuantity(parseEther('10'))]);
  }
  const { address: governance, safe, execute, assertInsufficientSignatures } = await deploySafe(safeExecutor, safeOwners);
  assert.equal(await safe.VERSION(), '1.4.1');
  assert.equal(await safe.getThreshold(), 2n);
  assert.deepEqual(new Set(await safe.getOwners()), new Set(safeOwners.map(owner => owner.address)));
  const initialQuorum = [firstOwner, secondOwner];
  const alternateQuorum = [secondOwner, thirdOwner];
  const env = {
    ...process.env, DOTENV_CONFIG_PATH: '/dev/null', RELAY_NETWORK: 'local',
    RPC_URL: rpc.href, RADIANT_RPC_URL: rxd.href, DEPLOYER_PRIVATE_KEY: deployer.privateKey,
    GOVERNANCE_ADDRESS: governance, GOVERNANCE_OWNERS: safeOwners.map(owner => owner.address).join(','), CUSTODIAN_ADDRESS: custodian.address,
    CUSTODIAN_PRIVATE_KEY: custodian.privateKey, MERCHANT_ADDRESS: merchant.address,
    MERCHANT_PRIVATE_KEY: merchant.privateKey, MINT_FEE_BPS: '200', RXD_DEPOSIT_ADDRESS: deposit,
    DEPLOYMENT_STATE_PATH: join(directory, 'deployment.sqlite'), RELAY_STATE_PATH: join(directory, 'relay.sqlite'),
  };

  /** Runs a relay command without loading any workstation dotenv file. */
  function run(...args: string[]) {
    return execFileSync(process.execPath, args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  }
  const deploy = ['--import', 'tsx', 'scripts/deploy.ts'];
  const actualOwners = env.GOVERNANCE_OWNERS;
  env.GOVERNANCE_OWNERS = [safeOwners[0].address, safeOwners[1].address, Wallet.createRandom().address].join(',');
  assert.throws(() => run(...deploy), /Safe quorum or owners do not match/);
  env.GOVERNANCE_OWNERS = actualOwners;
  const preview = JSON.parse(run(...deploy));
  assert.equal(preview.mode, 'preview');
  assert.equal(await provider.getCode(preview.addresses.factory), '0x');
  const tokenArtifact = JSON.parse(await readFile(join(
    process.env.ETHEREUM_ARTIFACTS ?? '../ethereum/build/contracts', 'WRXD.json',
  ), 'utf8'));
  const firstStep = await new ContractFactory(tokenArtifact.abi, tokenArtifact.bytecode).getDeployTransaction();
  const firstGas = await deployer.estimateGas(firstStep);
  const fees = await provider.getFeeData();
  assert.ok(fees.maxFeePerGas);
  await provider.send('hardhat_setBalance', [deployer.address, toQuantity(firstGas * 120n / 100n * fees.maxFeePerGas)]);
  assert.throws(() => run(...deploy, '--broadcast'), /Deployment halted/);
  assert.notEqual(await provider.getCode(preview.addresses.token), '0x');
  assert.equal(await provider.getCode(preview.addresses.factory), '0x');
  await provider.send('hardhat_setBalance', [deployer.address, toQuantity(parseEther('10'))]);
  const deployment = JSON.parse(run(...deploy, '--broadcast'));
  assert.deepEqual(deployment.addresses, preview.addresses);
  assert.deepEqual(deployment.remainingGovernanceClaims, ['Controller', 'Members']);
  assert.deepEqual(JSON.parse(run(...deploy, '--broadcast')).receipts, deployment.receipts);

  const { token: tokenAddress, controller, members, factory: factoryAddress } = deployment.addresses;
  const ownableAbi = [
    'function claimOwnership()', 'function owner() view returns (address)', 'function pendingOwner() view returns (address)',
  ];
  const controllerContract = new Contract(controller, [
    ...ownableAbi, 'function pause() returns (bool)', 'function unpause() returns (bool)',
    'function finishMinting() returns (bool)', 'function recoverBurn(bytes32,string)',
  ], deployer);
  const membersContract = new Contract(members, [
    ...ownableAbi, 'function addMerchant(address) returns (bool)', 'function removeMerchant(address) returns (bool)',
    'function isMerchant(address) view returns (bool)',
  ], deployer);
  const claim = controllerContract.interface.encodeFunctionData('claimOwnership');
  const governanceTransactions: Record<string, string> = {};
  for (const [name, address, owned] of [
    ['Controller', controller, controllerContract], ['Members', members, membersContract],
  ] as const) {
    assert.equal(await owned.pendingOwner(), governance);
    assert.equal(await owned.owner(), deployer.address);
    await assertInsufficientSignatures(address, claim, firstOwner);
    assert.equal(await owned.owner(), deployer.address);
    assert.equal(await owned.pendingOwner(), governance);
    governanceTransactions[`claim ${name}`] = await execute(address, claim, initialQuorum);
    assert.equal(await owned.owner(), governance);
    assert.equal(await owned.pendingOwner(), ZeroAddress);
  }
  assert.deepEqual(JSON.parse(run(...deploy, '--broadcast')).remainingGovernanceClaims, []);

  const additionalMerchant = Wallet.createRandom().address;
  await assert.rejects(controllerContract.pause.staticCall(), /caller is not the owner/);
  await assert.rejects(membersContract.addMerchant.staticCall(additionalMerchant), /caller is not the owner/);
  governanceTransactions['add merchant'] = await execute(
    members, membersContract.interface.encodeFunctionData('addMerchant', [additionalMerchant]), initialQuorum,
  );
  assert.equal(await membersContract.isMerchant(additionalMerchant), true);
  governanceTransactions['remove merchant'] = await execute(
    members, membersContract.interface.encodeFunctionData('removeMerchant', [additionalMerchant]), initialQuorum,
  );
  assert.equal(await membersContract.isMerchant(additionalMerchant), false);
  assert.equal(await membersContract.isMerchant(merchant.address), true);
  Object.assign(env, { FACTORY_ADDRESS: factoryAddress, TOKEN_ADDRESS: tokenAddress });
  const token = new Contract(tokenAddress, [
    'function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns(uint256)',
    'function owner() view returns(address)', 'function paused() view returns(bool)', 'function totalSupply() view returns(uint256)',
    'function mintingFinished() view returns(bool)',
  ], merchant);
  assert.equal(await token.owner(), controller);
  const factory = new Contract(factoryAddress, [
    'function setCustodianBtcDepositAddress(address,string) returns(bool)',
    'function setMerchantBtcDepositAddress(string) returns(bool)',
    'function addMintRequest(uint256,string,string) returns(bool)',
    'function confirmMintRequest(bytes32) returns(bool)',
    'function getMintRequest(uint256) view returns(uint256,address,uint256,string,string,uint256,string,bytes32)',
    'function burn(uint256) returns(bool)',
    'function cancelBurnRequest(bytes32)',
    'function registerBurnPayout(bytes32,string)',
    'function getBurnRequest(uint256) view returns(uint256,address,uint256,string,string,uint256,string,bytes32)',
    'function outstandingRedemptions() view returns(uint256)',
    'event MintConfirmed(uint256 indexed nonce, address indexed requester, uint256 amount, string rxdDepositAddress, string rxdTxid, uint256 timestamp, bytes32 requestHash)',
    'event BurnConfirmed(uint256 indexed nonce, address indexed requester, uint256 amount, string rxdDepositAddress, string rxdTxid, uint256 timestamp, bytes32 inputRequestHash)',
  ], custodian);
  const merchantFactory = factory.connect(merchant);
  await (await factory.setCustodianBtcDepositAddress(merchant.address, deposit)).wait();
  const setPayout = merchantFactory.getFunction('setMerchantBtcDepositAddress');
  const wrongNetwork = new radiantjs.Address(Buffer.alloc(20, 1), radiantjs.Networks.livenet).toString();
  await assert.rejects(setPayout.staticCall(wrongNetwork), /invalid RXD payout address/);
  await assert.rejects(setPayout.staticCall(payoutAddress.slice(0, -1) + '0'), /invalid RXD payout address/);
  await (await merchantFactory.getFunction('setMerchantBtcDepositAddress')(payoutAddress)).wait();
  const gross = parseUnits('1.23456789', 8);
  const net = gross - gross * 200n / 10_000n;
  const addMint = merchantFactory.getFunction('addMintRequest');
  await (await addMint(gross, rawDeposit, deposit)).wait();
  await (await addMint(net, rawDeposit, deposit)).wait();
  await (await addMint(net, rawDeposit.toUpperCase(), deposit)).wait();

  run('dist/index.js', '--once');
  assert.equal(await token.balanceOf(merchant.address), 0n);
  radiant('generatetoaddress', '1', miner);
  governanceTransactions.pause = await execute(controller, controllerContract.interface.encodeFunctionData('pause'), initialQuorum);
  assert.equal(await token.paused(), true);
  const pending = await factory.getMintRequest(1);
  await assert.rejects(factory.confirmMintRequest.staticCall(pending[7]), /paused/);
  assert.throws(() => run('dist/index.js', '--once'), /Relay stopped:/);
  assert.equal((await factory.getMintRequest(1))[6], 'pending');
  assert.equal(await token.balanceOf(merchant.address), 0n);
  assert.equal(await token.totalSupply(), 0n);

  await assert.rejects(controllerContract.unpause.staticCall(), /caller is not the owner/);
  governanceTransactions.unpause = await execute(
    controller, controllerContract.interface.encodeFunctionData('unpause'), alternateQuorum,
  );
  assert.equal(await token.paused(), false);
  const ethProxy = await faultProxy(rpc);
  t.after(() => ethProxy.close());
  const rxdProxy = await faultProxy(rxd);
  t.after(() => rxdProxy.close());

  let mintInterrupted = false;
  let service: Awaited<ReturnType<typeof supervisedRelay>>;
  ethProxy.cutAfter('eth_sendRawTransaction', () => {
    service.killWorker();
    mintInterrupted = true;
  });
  service = await supervisedRelay({ ...env, RPC_URL: ethProxy.url, RADIANT_RPC_URL: rxdProxy.url });
  t.after(() => service.close());
  await until(() => mintInterrupted && service.workers().length > 1, 'worker restart after mint send');
  await until(async () => await service.health() === 200, 'healthy worker after mint restart');
  assert.equal((await factory.getMintRequest(1))[6], 'approved');
  assert.equal(await token.balanceOf(merchant.address), net);
  const duplicate = await factory.getMintRequest(2);
  await assert.rejects(factory.confirmMintRequest.staticCall(duplicate[7]), /already used/);
  assert.equal(await token.balanceOf(merchant.address), net);
  assert.equal(await token.totalSupply(), net);
  assert.equal((await factory.queryFilter('MintConfirmed')).length, 1);

  for (const [name, proxy] of [['Ethereum', ethProxy], ['Radiant', rxdProxy]] as const) {
    const generation = service.workers().length;
    const began = performance.now();
    proxy.outage(true);
    await until(async () => await service.health() === 503, `${name} outage readiness`);
    const detected = performance.now();
    proxy.outage(false);
    await until(async () => await service.health() === 200, `${name} readiness recovery`);
    assert.equal(service.workers().length, generation);
    t.diagnostic(`${name}: HTTP 503 em ${Math.round(detected - began)} ms; HTTP 200 em ${Math.round(performance.now() - detected)} ms após reconectar`);
  }

  const payoutAmount = parseUnits('0.23456789', 8);
  await (await token.approve(factoryAddress, payoutAmount)).wait();
  await (await merchantFactory.getFunction('burn')(payoutAmount)).wait();
  assert.equal(await factory.outstandingRedemptions(), payoutAmount);
  governanceTransactions['revoke merchant'] = await execute(
    members, membersContract.interface.encodeFunctionData('removeMerchant', [merchant.address]), initialQuorum,
  );
  await until(async () => await service.health() === 503, 'live relay observes merchant revocation');

  /** Creates a signed transaction with a distinct locktime, without broadcasting. */
  function signedPayout(locktime: number) {
    const raw = radiant('createrawtransaction', '[]', JSON.stringify({ [payoutAddress]: 0.23456789 }), String(locktime));
    const funded = JSON.parse(radiant('fundrawtransaction', raw)).hex;
    const signed = JSON.parse(radiant('signrawtransactionwithwallet', funded));
    assert.equal(signed.complete, true);
    return signed.hex as string;
  }

  const signedPath = join(directory, 'signed.hex');
  await writeFile(signedPath, signedPayout(0));
  const settle = ['--import', 'tsx', 'scripts/06-settle-burn.ts'];
  const beforePayout = service.workers().length;
  let payoutInterrupted = false;
  rxdProxy.cutAfter('sendrawtransaction', () => {
    service.killWorker();
    payoutInterrupted = true;
  });
  assert.equal(run(...settle, '--enqueue', '0', signedPath), 'payout queued');
  await until(() => payoutInterrupted && service.workers().length > beforePayout, 'worker restart after Radiant payment send');
  await until(async () => await service.health() === 503, 'restarted worker keeps mint disabled for revoked merchant');
  const [outgoing] = JSON.parse(radiant('getrawmempool'));
  assert.ok(outgoing);
  Object.assign(env, { RELAY_STATE_PATH: join(directory, 'fresh.sqlite') });
  await writeFile(signedPath, signedPayout(1));
  assert.throws(() => run(...settle, '0', signedPath), /different payout is already registered/);
  assert.deepEqual(JSON.parse(radiant('getrawmempool')), [outgoing]);

  radiant('generatetoaddress', '6', miner);
  await until(async () => (await factory.getBurnRequest(0))[6] === 'approved', 'automatic burn confirmation');
  assert.equal((await factory.queryFilter('BurnConfirmed')).length, 1);
  assert.equal((await factory.queryFilter('MintConfirmed')).length, 1);
  assert.equal(await token.totalSupply(), net - payoutAmount);
  assert.equal(await factory.outstandingRedemptions(), 0n);
  const burn = await factory.getBurnRequest(0);
  assert.equal(burn[4], outgoing);
  assert.equal(burn[6], 'approved');
  assert.equal(JSON.parse(radiant('getrawtransaction', outgoing, 'true')).confirmations, 6);
  assert.deepEqual(JSON.parse(radiant('getrawmempool')), []);
  assert.equal(service.workers().length, 3);
  governanceTransactions['restore merchant'] = await execute(
    members, membersContract.interface.encodeFunctionData('addMerchant', [merchant.address]), alternateQuorum,
  );
  await until(async () => await service.health() === 200, 'live relay observes authorized merchant restoration');
  await service.close();

  const beforeRefunds = await token.balanceOf(merchant.address);
  const reversibleAmount = parseUnits('0.1', 8);
  const makeBurn = merchantFactory.getFunction('burn');
  await (await addMint(reversibleAmount, 'd2'.repeat(32), deposit)).wait();
  await (await token.approve(factoryAddress, reversibleAmount * 2n)).wait();
  await (await makeBurn(reversibleAmount)).wait();
  const cancellable = await factory.getBurnRequest(1);
  await assert.rejects(factory.cancelBurnRequest.staticCall(cancellable[7]), /only the burn requester/);
  await assert.rejects(controllerContract.finishMinting.staticCall(), /caller is not the owner/);
  governanceTransactions['finish minting'] = await execute(
    controller, controllerContract.interface.encodeFunctionData('finishMinting'), initialQuorum,
  );
  assert.equal(await token.mintingFinished(), true);
  assert.equal((await factory.getMintRequest(3))[6], 'pending');
  await assert.rejects(factory.confirmMintRequest.staticCall((await factory.getMintRequest(3))[7]), /minting is finished/);
  await assert.rejects(addMint.staticCall(gross, 'c1'.repeat(32), deposit), /minting is finished/);
  await (await merchantFactory.getFunction('cancelBurnRequest')(cancellable[7])).wait();
  assert.equal((await factory.getBurnRequest(1))[6], 'canceled');
  assert.equal(await token.balanceOf(merchant.address), beforeRefunds);

  await (await makeBurn(reversibleAmount)).wait();
  const recoverable = await factory.getBurnRequest(2);
  const funding = (JSON.parse(radiant('listunspent', '6')) as Array<{
    txid: string; vout: number; amount: number; spendable: boolean;
  }>).find(output => output.spendable && output.amount > 0.3);
  assert.ok(funding);
  const reclaimAddress = radiant('getnewaddress');
  const input = JSON.stringify([{ txid: funding.txid, vout: funding.vout }]);
  const funds = parseUnits(String(funding.amount), 8) - parseUnits('0.05', 8);
  /** Signs a payout or competing spend of the same regtest outpoint. */
  function signAlternative(outputs: Record<string, string>): string {
    const raw = radiant('createrawtransaction', input, JSON.stringify(outputs));
    const signed = JSON.parse(radiant('signrawtransactionwithwallet', raw));
    assert.equal(signed.complete, true);
    return signed.hex;
  }
  const original = signAlternative({
    [payoutAddress]: formatUnits(reversibleAmount, 8),
    [reclaimAddress]: formatUnits(funds - reversibleAmount, 8),
  });
  const originalTxid = JSON.parse(radiant('decoderawtransaction', original)).txid;
  await (await factory.registerBurnPayout(recoverable[7], originalTxid)).wait();
  await assert.rejects(merchantFactory.getFunction('cancelBurnRequest').staticCall(recoverable[7]), /burn already has a payout/);
  const conflict = radiant('sendrawtransaction', signAlternative({ [reclaimAddress]: formatUnits(funds, 8) }));
  await writeFile(signedPath, original);
  const prepare = ['--import', 'tsx', 'scripts/07-prepare-burn-recovery.ts', '2', signedPath, conflict];
  assert.throws(() => run(...prepare), /needs six Radiant confirmations/);
  radiant('generatetoaddress', '6', miner);
  const recovery = JSON.parse(run(...prepare));
  assert.equal(recovery.to, controller);
  assert.equal(recovery.safe, governance);
  assert.equal(recovery.conflictingTxid, conflict);
  await assert.rejects(controllerContract.recoverBurn.staticCall(recoverable[7], conflict), /caller is not the owner/);
  governanceTransactions['refund conflicted burn'] = await execute(controller, recovery.data, alternateQuorum);
  assert.equal(await token.balanceOf(merchant.address), beforeRefunds);
  assert.equal(await factory.outstandingRedemptions(), 0n);
  assert.equal((await factory.getBurnRequest(2))[6], 'canceled');
  assert.equal(run(...settle, '2'), 'canceled');
  await assert.rejects(factory.registerBurnPayout.staticCall(
    (await factory.getBurnRequest(2))[7], originalTxid,
  ), /request is not pending/);

  radiant('sendtoaddress', payoutAddress, radiant('getbalance'), '', '', 'true');
  assert.throws(() => run('dist/index.js', '--once'), /reserves are below outstanding liabilities/);
  t.diagnostic(`Safe ${governance} (2 of 3), Controller owner ${await controllerContract.owner()}, Members owner ${await membersContract.owner()}, WRXD owner ${await token.owner()}`);
  t.diagnostic('SIGKILL após mint Ethereum e envio RXD: três gerações de worker, um MintConfirmed e um BurnConfirmed');
  t.diagnostic(`Governance transactions on local Ethereum: ${JSON.stringify(governanceTransactions)}`);
}

test('Safe 2 of 3 governs deployment, mint, reserves and redemption on local Radiant and Ethereum', {
  skip: !radiantData,
}, runRegtest);

export default runRegtest;
