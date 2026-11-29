import 'dotenv/config';
import { Contract, JsonRpcProvider, Wallet, getAddress, parseUnits } from 'ethers';

/** Submits a merchant request on Sepolia using eight decimal places. */
export default async function createMintRequest(): Promise<void> {
  const { RPC_URL, FACTORY_ADDRESS, MERCHANT_PRIVATE_KEY, AMOUNT_RXD, RXD_TXID, RXD_DEPOSIT_ADDRESS } = process.env;
  if (!RPC_URL || !FACTORY_ADDRESS || !MERCHANT_PRIVATE_KEY || !AMOUNT_RXD || !RXD_TXID || !RXD_DEPOSIT_ADDRESS) {
    throw new Error('Set RPC_URL, FACTORY_ADDRESS, MERCHANT_PRIVATE_KEY, AMOUNT_RXD, RXD_TXID and RXD_DEPOSIT_ADDRESS');
  }

  const txid = RXD_TXID.toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(txid)) throw new Error('RXD_TXID must be a 64-character transaction ID');
  const amount = parseUnits(AMOUNT_RXD, 8);
  if (amount <= 0n) throw new Error('AMOUNT_RXD must be positive');

  const provider = new JsonRpcProvider(RPC_URL);
  try {
    if ((await provider.getNetwork()).chainId !== 11155111n) throw new Error('Ethereum RPC must use Sepolia');
    const signer = new Wallet(MERCHANT_PRIVATE_KEY, provider);
    const factory = new Contract(getAddress(FACTORY_ADDRESS), [
      'function custodianBtcDepositAddress(address) view returns (string)',
      'function addMintRequest(uint256,string,string) returns (bool)',
    ], signer);
    if (await factory.custodianBtcDepositAddress(signer.address) !== RXD_DEPOSIT_ADDRESS) {
      throw new Error('RXD_DEPOSIT_ADDRESS does not match the merchant deposit address on-chain');
    }
    const transaction = await factory.addMintRequest(amount, txid, RXD_DEPOSIT_ADDRESS);
    await transaction.wait(1, 120_000);
    console.log(`Mint request submitted: ${transaction.hash}`);
  } finally {
    provider.destroy();
  }
}

try {
  await createMintRequest();
} catch (error) {
  console.error(error instanceof Error && !('code' in error) ? error.message : 'Failed to submit mint request');
  process.exitCode = 1;
}
