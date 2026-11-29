import 'dotenv/config';
import { ethers } from 'ethers';
import Global from '../src/global.js';

const rpcUrl = Global.rpcUrl;
const tokenAddress = process.env.TOKEN_ADDRESS ?? '0x0000000000000000000000000000000000000000';
const accountAddress = process.env.TARGET_ADDRESS ?? '0x0000000000000000000000000000000000000000';

const tokenAbi = [
  'function balanceOf(address) view returns (uint256)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
];

/** Reads public on-chain state without exposing RPC configuration. */
export default async function main() {
  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const token = new ethers.Contract(tokenAddress, tokenAbi, provider);
  const [balance, symbol, decimals] = await Promise.all([
    token.balanceOf(accountAddress),
    token.symbol(),
    token.decimals(),
  ]);

  console.log(JSON.stringify({
    tokenAddress,
    accountAddress,
    symbol,
    decimals: Number(decimals),
    balance: balance.toString(),
    formatted: ethers.formatUnits(balance, Number(decimals)),
  }, null, 2));
}

main().catch(() => {
  console.error('Could not read Ethereum state. Check the RPC and contract addresses.');
  process.exit(1);
});
