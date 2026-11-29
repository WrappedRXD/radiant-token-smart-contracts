import 'dotenv/config';
import { ethers } from 'ethers';
import Global from '../src/global.js';

const rpcUrl = Global.rpcUrl;
const tokenAddress = process.env.TOKEN_ADDRESS ?? '0x0000000000000000000000000000000000000000';
const factoryAddress = process.env.FACTORY_ADDRESS ?? '0x0000000000000000000000000000000000000000';
const membersAddress = process.env.MEMBERS_ADDRESS ?? '0x0000000000000000000000000000000000000000';
const controllerAddress = process.env.CONTROLLER_ADDRESS ?? '0x0000000000000000000000000000000000000000';

const tokenAbi = [
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function owner() view returns (address)',
];

const controllerAbi = [
  'function factory() view returns (address)',
  'function members() view returns (address)',
  'function getWRXD() view returns (address)',
];

const membersAbi = [
  'function custodian() view returns (address)',
  'function isCustodian(address) view returns (bool)',
  'function isMerchant(address) view returns (bool)',
];

const factoryAbi = [
  'function getMintRequestsLength() view returns (uint256)',
  'function getBurnRequestsLength() view returns (uint256)',
  'function custodianBtcDepositAddress(address) view returns (string)',
  'function merchantBtcDepositAddress(address) view returns (string)',
];

/** Reads public on-chain state without exposing RPC configuration. */
export default async function main() {
  const provider = new ethers.JsonRpcProvider(rpcUrl);

  const token = new ethers.Contract(tokenAddress, tokenAbi, provider);
  const controller = new ethers.Contract(controllerAddress, controllerAbi, provider);
  const members = new ethers.Contract(membersAddress, membersAbi, provider);
  const factory = new ethers.Contract(factoryAddress, factoryAbi, provider);

  const [name, symbol, decimals, owner, factoryAddressFromController, membersAddressFromController, tokenFromController] = await Promise.all([
    token.name(),
    token.symbol(),
    token.decimals(),
    token.owner(),
    controller.factory(),
    controller.members(),
    controller.getWRXD(),
  ]);

  const [custodian, isCustodian, isMerchant, mintLen, burnLen, custodianBtcAddr, merchantBtcAddr] = await Promise.all([
    members.custodian(),
    members.isCustodian(process.env.MERCHANT_ADDRESS ?? '0x0000000000000000000000000000000000000000'),
    members.isMerchant(process.env.MERCHANT_ADDRESS ?? '0x0000000000000000000000000000000000000000'),
    factory.getMintRequestsLength(),
    factory.getBurnRequestsLength(),
    factory.custodianBtcDepositAddress(process.env.MERCHANT_ADDRESS ?? '0x0000000000000000000000000000000000000000'),
    factory.merchantBtcDepositAddress(process.env.MERCHANT_ADDRESS ?? '0x0000000000000000000000000000000000000000'),
  ]);

  console.log(JSON.stringify({
    tokenAddress,
    controllerAddress,
    membersAddress,
    factoryAddress,
    name,
    symbol,
    decimals: Number(decimals),
    owner,
    factoryAddressFromController,
    membersAddressFromController,
    tokenFromController,
    custodian,
    isCustodian,
    isMerchant,
    mintLen: Number(mintLen),
    burnLen: Number(burnLen),
    custodianBtcAddr,
    merchantBtcAddr,
  }, null, 2));
}

main().catch(() => {
  console.error('Could not read Ethereum state. Check the RPC and contract addresses.');
  process.exit(1);
});
