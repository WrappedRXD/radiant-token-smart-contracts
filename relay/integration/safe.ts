import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Contract, ContractFactory, ZeroAddress, concat, type HDNodeWallet, type InterfaceAbi, type TransactionReceipt } from 'ethers';

const archiveUrl = 'https://registry.npmjs.org/@safe-global/safe-contracts/-/safe-contracts-1.4.1.tgz';
const archiveDigest = 'fP1jewywSwsIniM04NsqPyVRFKPMAuirC3ftA/TA4X3Zc5EnwQp/UCJUU2PL/37/z/jMo8UUaJ+pnFNWmMU7dQ==';

/** Loads the pinned Safe artifacts independently from its ethers v5 peer dependency. */
async function loadArtifacts() {
  const archivePath = process.env.RELAY_TEST_SAFE_TARBALL;
  let archive: Buffer;
  if (archivePath) {
    archive = await readFile(archivePath);
  } else {
    const response = await fetch(archiveUrl, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`Safe contracts archive download failed with HTTP ${response.status}`);
    archive = Buffer.from(await response.arrayBuffer());
  }
  assert.equal(createHash('sha512').update(archive).digest('base64'), archiveDigest, 'Safe archive integrity mismatch');

  /** Extracts only the requested artifact and its ABI and bytecode. */
  function artifact(path: string): { abi: InterfaceAbi; bytecode: string } {
    const { abi, bytecode } = JSON.parse(execFileSync('tar', ['-xzOf', '-', path], { input: archive, encoding: 'utf8' }));
    assert.ok(Array.isArray(abi) && /^0x[0-9a-f]+$/i.test(bytecode));
    return { abi, bytecode };
  }

  return {
    safe: artifact('package/build/artifacts/contracts/Safe.sol/Safe.json'),
    factory: artifact('package/build/artifacts/contracts/proxies/SafeProxyFactory.sol/SafeProxyFactory.json'),
  };
}

/** Finds an event emitted by the expected contract, ignoring logs from its calls. */
function event(receipt: TransactionReceipt, address: string, contract: Contract, name: string) {
  for (const log of receipt.logs) {
    if (log.address !== address) continue;
    const parsed = contract.interface.parseLog(log);
    if (parsed?.name === name) return parsed;
  }
  throw new Error(`Missing ${name} event from ${address}`);
}

/** Deploys the official Safe proxy and supplies signed governance calls for the test. */
export default async function deploySafe(executor: HDNodeWallet, owners: readonly HDNodeWallet[]) {
  assert.equal(owners.length, 3);
  assert.equal(new Set(owners.map(owner => owner.address)).size, 3);
  const artifacts = await loadArtifacts();
  const singleton = await new ContractFactory(artifacts.safe.abi, artifacts.safe.bytecode, executor).deploy();
  const proxyFactory = await new ContractFactory(artifacts.factory.abi, artifacts.factory.bytecode, executor).deploy();
  const factoryAddress = await proxyFactory.getAddress();
  const factory = new Contract(factoryAddress, artifacts.factory.abi, executor);
  const initializer = singleton.interface.encodeFunctionData('setup', [
    owners.map(owner => owner.address), 2, ZeroAddress, '0x', ZeroAddress, ZeroAddress, 0, ZeroAddress,
  ]);
  const creation = await (await factory.createProxyWithNonce(await singleton.getAddress(), initializer, 0)).wait();
  assert.ok(creation && creation.status === 1);
  const address: string = event(creation, factoryAddress, factory, 'ProxyCreation').args[0];
  const safe = new Contract(address, artifacts.safe.abi, executor);

  /** Signs the Safe transaction hash with exactly the signers passed by the test. */
  async function signedCall(target: string, data: string, signers: readonly HDNodeWallet[]) {
    const fields = [target, 0, data, 0, 0, 0, 0, ZeroAddress, ZeroAddress] as const;
    const nonce: bigint = await safe.nonce();
    const hash: string = await safe.getTransactionHash(...fields, nonce);
    const signatures = [...signers]
      .sort((left, right) => left.address.toLowerCase().localeCompare(right.address.toLowerCase()))
      .map(signer => signer.signingKey.sign(hash).serialized);
    return { args: [...fields, concat(signatures)] as const, hash, nonce };
  }

  /** Sends an authorized call and checks that the Safe executed the intended hash. */
  async function execute(target: string, data: string, signers: readonly HDNodeWallet[]): Promise<string> {
    const { args, hash, nonce } = await signedCall(target, data, signers);
    const receipt = await (await safe.execTransaction(...args)).wait();
    assert.ok(receipt && receipt.status === 1);
    assert.equal(event(receipt, address, safe, 'ExecutionSuccess').args[0], hash);
    assert.equal(await safe.nonce(), nonce + 1n);
    return receipt.hash;
  }

  /** Checks that the failed quorum leaves the Safe nonce untouched. */
  async function assertInsufficientSignatures(target: string, data: string, signer: HDNodeWallet): Promise<void> {
    const { args, nonce } = await signedCall(target, data, [signer]);
    await assert.rejects(safe.execTransaction.staticCall(...args), /GS020/);
    assert.equal(await safe.nonce(), nonce);
  }

  return { address, safe, execute, assertInsufficientSignatures };
}
