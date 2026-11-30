import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  Contract, ContractFactory, Transaction, Wallet, getAddress, getCreateAddress, id, keccak256, ZeroAddress,
  type InterfaceAbi, type TransactionRequest,
} from 'ethers';
import connectEthereum, { required } from '../src/config.js';
import getNetwork from '../src/network.js';
import verifyGovernance, { governanceOwners } from '../src/governance.js';

const names = ['WRXD', 'Controller', 'Members', 'Factory'] as const;

/** Loads freshly compiled artifacts from the Ethereum contracts. */
async function loadArtifact(name: string) {
  const directory = resolve(process.env.ETHEREUM_ARTIFACTS ?? '../ethereum/build/contracts');
  const artifact = JSON.parse(await readFile(resolve(directory, `${name}.json`), 'utf8')) as {
    bytecode: string; abi: InterfaceAbi; compiler: { version: string };
  };
  if (!artifact.compiler?.version.startsWith('0.8.17+') || !/^0x[0-9a-f]+$/i.test(artifact.bytecode)) {
    throw new Error(`Invalid Solidity 0.8.17 artifact for ${name}`);
  }
  return artifact;
}

/** Executes a chain-bound deployment plan with a signed-transaction journal. */
export default async function deploy(): Promise<void> {
  process.umask(0o077);
  const network = getNetwork();
  const provider = await connectEthereum(network);
  let journal: DatabaseSync | undefined;
  try {
    const signer = new Wallet(required('DEPLOYER_PRIVATE_KEY'), provider);
    const governance = getAddress(required('GOVERNANCE_ADDRESS'));
    const custodian = getAddress(required('CUSTODIAN_ADDRESS'));
    const merchant = getAddress(required('MERCHANT_ADDRESS'));
    const roles = [signer.address, governance, custodian, merchant];
    if (new Set(roles).size !== roles.length || roles.includes(ZeroAddress)) {
      throw new Error('Deployer, governance, custodian and merchant must be distinct nonzero addresses');
    }
    const owners = governanceOwners();
    if (owners.some(owner => roles.includes(owner))) throw new Error('Safe owners must be separate from operational roles');
    await verifyGovernance(provider, governance, owners);

    const artifacts = await Promise.all(names.map(loadArtifact));
    const genesis = await provider.getBlock(0);
    if (!genesis?.hash) throw new Error('Could not identify Ethereum genesis');
    const fingerprint = id(JSON.stringify([
      String(network.chainId), genesis.hash, ...roles, ...owners.slice().sort(),
      ...artifacts.map(artifact => [keccak256(artifact.bytecode), artifact.abi]),
    ]));
    const pendingNonce = await provider.getTransactionCount(signer.address, 'pending');
    const broadcast = process.argv.includes('--broadcast');
    if (broadcast) {
      const statePath = required('DEPLOYMENT_STATE_PATH');
      if (statePath === ':memory:') throw new Error('DEPLOYMENT_STATE_PATH must be a persistent file');
      journal = new DatabaseSync(statePath);
      journal.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS deployment (key INTEGER PRIMARY KEY CHECK (key = 1), plan TEXT NOT NULL, nonce INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS steps (name TEXT PRIMARY KEY, raw TEXT NOT NULL, hash TEXT NOT NULL);
      `);
      journal.prepare('INSERT OR IGNORE INTO deployment VALUES (1, ?, ?)').run(fingerprint, pendingNonce);
    }
    const saved = journal?.prepare('SELECT plan, nonce FROM deployment WHERE key = 1').get();
    if (saved && saved.plan !== fingerprint) throw new Error('Deployment journal belongs to a different plan');
    const initialNonce = saved ? Number(saved.nonce) : pendingNonce;
    const [token, controller, members, factory] = names.map((_, index) =>
      getCreateAddress({ from: signer.address, nonce: initialNonce + index }),
    );
    const addresses = { token, controller, members, factory };
    const [tokenArtifact, controllerArtifact, membersArtifact, factoryArtifact] = artifacts;
    const creation = await Promise.all([
      new ContractFactory(tokenArtifact.abi, tokenArtifact.bytecode).getDeployTransaction(),
      new ContractFactory(controllerArtifact.abi, controllerArtifact.bytecode).getDeployTransaction(token),
      new ContractFactory(membersArtifact.abi, membersArtifact.bytecode).getDeployTransaction(signer.address),
      new ContractFactory(factoryArtifact.abi, factoryArtifact.bytecode).getDeployTransaction(controller),
    ]);
    const plan: Array<{ name: string; request: TransactionRequest; creates?: string }> = names.map((name, index) => ({
      name, request: creation[index], creates: [token, controller, members, factory][index],
    }));

    /** Appends one wiring action to the reviewed deployment plan. */
    function wire(name: string, recipient: string, artifact: typeof tokenArtifact, method: string, ...args: string[]) {
      const abi = new ContractFactory(artifact.abi, artifact.bytecode).interface;
      plan.push({ name, request: { to: recipient, data: abi.encodeFunctionData(method, args) } });
    }

    wire('configure-factory', controller, controllerArtifact, 'setFactory', factory);
    wire('configure-members', controller, controllerArtifact, 'setMembers', members);
    wire('nominate-controller', token, tokenArtifact, 'transferOwnership', controller);
    wire('claim-token', controller, controllerArtifact, 'callClaimOwnership', token);
    wire('configure-custodian', members, membersArtifact, 'setCustodian', custodian);
    wire('configure-merchant', members, membersArtifact, 'addMerchant', merchant);
    wire('nominate-controller-governance', controller, controllerArtifact, 'transferOwnership', governance);
    wire('nominate-members-governance', members, membersArtifact, 'transferOwnership', governance);

    if (!journal) {
      console.log(JSON.stringify({ chainId: String(network.chainId), addresses, steps: plan.map(step => step.name), mode: 'preview' }, null, 2));
      return;
    }

    const receipts: Record<string, string> = {};
    for (const [index, step] of plan.entries()) {
      const nonce = initialNonce + index;
      const select = journal.prepare('SELECT raw, hash FROM steps WHERE name = ?');
      let stored = select.get(step.name);
      if (!stored) {
        if (await provider.getTransactionCount(signer.address, 'pending') !== nonce) {
          throw new Error(`Deployer nonce changed before ${step.name}`);
        }
        const fees = await provider.getFeeData();
        if (fees.maxFeePerGas === null || fees.maxPriorityFeePerGas === null) throw new Error('EIP-1559 is required');
        const gasLimit = await signer.estimateGas(step.request);
        const raw = await signer.signTransaction({
          ...step.request, nonce, gasLimit: gasLimit * 120n / 100n, chainId: network.chainId, type: 2,
          maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
        });
        journal.prepare('INSERT OR IGNORE INTO steps VALUES (?, ?, ?)').run(step.name, raw, keccak256(raw));
        stored = select.get(step.name);
      }
      if (typeof stored?.raw !== 'string' || typeof stored.hash !== 'string') throw new Error('Invalid deployment journal');
      const { raw, hash } = stored;
      const signed = Transaction.from(raw);
      if (signed.hash !== hash || signed.from !== signer.address || signed.nonce !== nonce ||
          signed.chainId !== network.chainId || signed.to !== (step.request.to ?? null) ||
          signed.data !== step.request.data || signed.value !== 0n) {
        throw new Error(`Stored transaction does not match ${step.name}`);
      }
      if (!await provider.getTransactionReceipt(hash) && !await provider.getTransaction(hash)) {
        await provider.broadcastTransaction(raw);
      }
      const receipt = await provider.waitForTransaction(hash, network.radiant === 'regtest' ? 1 : 2, 180_000);
      if (!receipt || receipt.status !== 1 || (step.creates && receipt.contractAddress !== step.creates)) {
        throw new Error(`Unexpected receipt for ${step.name}`);
      }
      if (step.creates && await provider.getCode(step.creates) === '0x') throw new Error(`Missing code for ${step.name}`);
      receipts[step.name] = receipt.hash;
    }

    const controllerContract = new Contract(controller, controllerArtifact.abi, provider);
    const membersContract = new Contract(members, membersArtifact.abi, provider);
    const tokenContract = new Contract(token, tokenArtifact.abi, provider);
    const factoryContract = new Contract(factory, factoryArtifact.abi, provider);
    if (await tokenContract.owner() !== controller || await controllerContract.token() !== token ||
        await controllerContract.members() !== members || await controllerContract.factory() !== factory ||
        await factoryContract.controller() !== controller || await tokenContract.decimals() !== 8n ||
        !await membersContract.isCustodian(custodian) || !await membersContract.isMerchant(merchant)) {
      throw new Error('Deployment wiring or role verification failed');
    }
    const governanceClaims = [];
    for (const [name, contract] of [['Controller', controllerContract], ['Members', membersContract]] as const) {
      if (await contract.owner() === governance) continue;
      if (await contract.owner() !== signer.address || await contract.pendingOwner() !== governance) {
        throw new Error(`${name} has an unexpected owner or pending owner`);
      }
      governanceClaims.push(name);
    }
    console.log(JSON.stringify({
      chainId: String(network.chainId), addresses, governance, remainingGovernanceClaims: governanceClaims, receipts,
    }, null, 2));
  } finally {
    journal?.close();
    provider.destroy();
  }
}

try {
  await deploy();
} catch (error) {
  console.error(error instanceof Error && !('code' in error) ? error.message : 'Deployment halted. Check the journal and RPC.');
  process.exitCode = 1;
}
