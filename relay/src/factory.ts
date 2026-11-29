import { Contract, type JsonRpcProvider, type Signer } from 'ethers';
import type { MintFactory, MintRequest } from './relayer.js';

const abi = [
  'function controller() view returns (address)',
  'function custodianBtcDepositAddress(address) view returns (string)',
  'function getMintRequestsLength() view returns (uint256)',
  'function getMintRequest(uint256) view returns (uint256, address merchant, uint256 amount, string depositAddress, string txid, uint256, string status, bytes32 requestHash)',
  'function confirmMintRequest(bytes32) returns (bool)',
];

export default class Factory implements MintFactory {
  private readonly contract: Contract;

  /** Connects to the Ethereum Factory with the custodian signer. */
  public constructor(private readonly provider: JsonRpcProvider, address: string, private readonly signer: Signer) {
    this.contract = new Contract(address, abi, signer);
  }

  /** Checks the configured token, roles and dedicated deposit address on-chain. */
  public async validate(tokenAddress: string, merchant: string, depositAddress: string): Promise<void> {
    const controller = new Contract(await this.contract.controller(), [
      'function token() view returns (address)',
      'function factory() view returns (address)',
      'function isMerchant(address) view returns (bool)',
      'function isCustodian(address) view returns (bool)',
    ], this.provider);
    const [token, registeredFactory, isMerchant, isCustodian, mappedAddress] = await Promise.all([
      controller.token(),
      controller.factory(),
      controller.isMerchant(merchant),
      controller.isCustodian(await this.signer.getAddress()),
      this.contract.custodianBtcDepositAddress(merchant),
    ]);
    const tokenContract = new Contract(token, [
      'function decimals() view returns (uint8)',
      'function owner() view returns (address)',
    ], this.provider);
    if (token !== tokenAddress || registeredFactory !== await this.contract.getAddress() ||
        await tokenContract.owner() !== await controller.getAddress() || await tokenContract.decimals() !== 8n) {
      throw new Error('Factory must control the configured 8-decimal WRXD token');
    }
    if (!isMerchant || !isCustodian || mappedAddress !== depositAddress) {
      throw new Error('Factory merchant, custodian or deposit-address configuration does not match');
    }
  }

  /** Reads every request at one block so prior credits are reconciled before new mints. */
  public async readRequests(): Promise<MintRequest[]> {
    const block = await this.provider.getBlock('latest');
    if (!block?.hash) throw new Error('No Ethereum block available');
    const overrides = { blockTag: block.number };
    const count: bigint = await this.contract.getMintRequestsLength(overrides);
    const requests: MintRequest[] = [];
    for (let index = 0n; index < count; index++) {
      const result = await this.contract.getMintRequest(index, overrides);
      requests.push({
        hash: result.requestHash,
        merchant: result.merchant,
        txid: result.txid,
        address: result.depositAddress,
        amount: result.amount,
        status: result.status,
      });
    }
    if ((await this.provider.getBlock(block.number))?.hash !== block.hash) {
      throw new Error('Ethereum chain changed while reading mint requests');
    }
    return requests;
  }

  /** Submits the reserved request and waits for inclusion. */
  public async confirm(hash: string): Promise<void> {
    const tx = await this.contract.confirmMintRequest(hash);
    await tx.wait(1, 120_000);
  }
}
