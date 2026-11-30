#!/usr/bin/env node

process.on('unhandledRejection', console.error.bind(console));

const fs = require('fs');
const path = require('path');
const Web3 = require('web3');
const solc = require('solc');
const BigNumber = require('bignumber.js');
const yargs = require('yargs/yargs');
const { hideBin } = require('yargs/helpers');

const args = yargs(hideBin(process.argv))
  .usage('Usage: $0 --input-file [file] --gas-price-gwei [gwei] --rpc-url [url]')
  .default('inputFile', path.join(__dirname, 'deployerInputTestrpc.json'))
  .default('gasPriceGwei', 20)
  .default('rpcUrl', 'https://ethereum-sepolia-rpc.publicnode.com')
  .argv;

const web3 = new Web3(new Web3.providers.HttpProvider(args.rpcUrl));
const gasPriceGwei = BigNumber(args.gasPriceGwei || 20);
const gasPriceWei = gasPriceGwei.times(10 ** 9);

function findImports(_path) {
  if (_path.includes('openzeppelin-solidity') || _path.includes('@openzeppelin')) {
    return { contents: fs.readFileSync(path.join(__dirname, '../node_modules/', _path), 'utf8') };
  }
  return { contents: fs.readFileSync(path.join(__dirname, '../contracts/', _path), 'utf8') };
}

function compileContracts() {
  const controllerContractPath = path.join(__dirname, '../contracts/controller/');
  const factoryContractPath = path.join(__dirname, '../contracts/factory/');
  const tokenContractPath = path.join(__dirname, '../contracts/token/');
  const utilsContractPath = path.join(__dirname, '../contracts/utils/');

  const compilationInput = {
    'OwnableContract.sol': fs.readFileSync(utilsContractPath + 'OwnableContract.sol', 'utf8'),
    'OwnableContractOwner.sol': fs.readFileSync(utilsContractPath + 'OwnableContractOwner.sol', 'utf8'),
    'IndexedMapping.sol': fs.readFileSync(utilsContractPath + 'IndexedMapping.sol', 'utf8'),
    'Controller.sol': fs.readFileSync(controllerContractPath + 'Controller.sol', 'utf8'),
    'ControllerInterface.sol': fs.readFileSync(controllerContractPath + 'ControllerInterface.sol', 'utf8'),
    'Factory.sol': fs.readFileSync(factoryContractPath + 'Factory.sol', 'utf8'),
    'Members.sol': fs.readFileSync(factoryContractPath + 'Members.sol', 'utf8'),
    'MembersInterface.sol': fs.readFileSync(factoryContractPath + 'MembersInterface.sol', 'utf8'),
    'WRXD.sol': fs.readFileSync(tokenContractPath + 'WRXD.sol', 'utf8')
  };

  const standardInput = {
    language: 'Solidity',
    sources: Object.fromEntries(Object.entries(compilationInput).map(([file, content]) => [file, { content }])),
    settings: { outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } } }
  };

  const compiled = JSON.parse(solc.compile(JSON.stringify(standardInput), { import: findImports }));
  const compileErrors = Array.isArray(compiled.errors)
    ? compiled.errors.filter((err) => err && err.severity === 'error')
    : [];

  if (compileErrors.length > 0) {
    throw new Error(compileErrors.map((err) => err.formattedMessage || err.message || err).join('\n'));
  }

  const output = { contracts: {} };
  for (const [file, contracts] of Object.entries(compiled.contracts || {})) {
    for (const [name, contract] of Object.entries(contracts)) {
      output.contracts[`${file}:${name}`] = {
        bytecode: contract.evm.bytecode.object,
        interface: JSON.stringify(contract.abi)
      };
    }
  }

  return output;
}

async function estimateDeployCost(contractName, ctorArgs, fromAddress) {
  const contracts = compileContracts();
  const abi = contracts.contracts[contractName].interface;
  const bytecode = contracts.contracts[contractName].bytecode;
  const myContract = new web3.eth.Contract(JSON.parse(abi));
  const deployTx = myContract.deploy({ data: '0x' + bytecode, arguments: ctorArgs });

  let gasLimit;
  try {
    gasLimit = await deployTx.estimateGas({ from: fromAddress });
  } catch (error) {
    gasLimit = 500 * 1000;
  }

  // Matches the deployer script's escalation rule.
  gasLimit = Math.floor(gasLimit * 1.2);
  return { gasLimit, costWei: BigNumber(gasLimit).times(gasPriceWei) };
}

function formatEth(value) {
  return web3.utils.fromWei(value.toString(), 'ether');
}

async function main() {
  const inputFile = path.resolve(args.inputFile);
  const input = JSON.parse(fs.readFileSync(inputFile, 'utf8'));
  const privateKey = input.privateKey;
  const sender = web3.eth.accounts.privateKeyToAccount(privateKey).address;

  const deploymentTxs = [
    { label: 'WRXD deployment', contractName: 'WRXD.sol:WRXD', args: [] },
    { label: 'Controller deployment', contractName: 'Controller.sol:Controller', args: ['0x0000000000000000000000000000000000000000'] },
    { label: 'Members deployment', contractName: 'Members.sol:Members', args: [sender] },
    { label: 'Factory deployment', contractName: 'Factory.sol:Factory', args: ['0x0000000000000000000000000000000000000000'] }
  ];

  const standardTxGasLimit = 500 * 1000;
  const txFraMultiplier = 1.2;
  const nonDeploymentTxs = [
    'controller.setFactory',
    'controller.setMembers',
    'token.transferOwnership',
    'controller.callClaimOwnership',
    'members.setCustodian',
    'members.addMerchant',
    'controller.transferOwnership (multisig)',
    'members.transferOwnership (multisig)',
    'factory.setCustodianBtcDepositAddress',
    'factory.setMerchantBtcDepositAddress'
  ];

  console.log('Ethereum gas fee estimate for the deployer script');
  console.log('RPC:', args.rpcUrl);
  console.log('Gas price:', gasPriceGwei.toString(), 'Gwei =', gasPriceWei.toString(), 'wei');
  console.log('');

  let totalGas = BigNumber(0);

  for (const tx of deploymentTxs) {
    const { gasLimit, costWei } = await estimateDeployCost(tx.contractName, tx.args, sender);
    totalGas = totalGas.plus(gasLimit);
    console.log(`${tx.label}: ${gasLimit} gas units | ${formatEth(costWei)} ETH`);
  }

  const postDeployGas = Math.floor(standardTxGasLimit * txFraMultiplier);
  for (const label of nonDeploymentTxs) {
    const costWei = BigNumber(postDeployGas).times(gasPriceWei);
    totalGas = totalGas.plus(postDeployGas);
    console.log(`${label}: ${postDeployGas} gas units | ${formatEth(costWei)} ETH`);
  }

  const totalCostWei = totalGas.times(gasPriceWei);
  console.log('');
  console.log(`TOTAL gas units: ${totalGas.toString()}`);
  console.log(`TOTAL ETH cost: ${formatEth(totalCostWei)} ETH`);
}

main().catch((error) => {
  console.error('Error calculating deployment gas estimate:', error.message || error);
  process.exit(1);
});
