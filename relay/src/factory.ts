import { Contract, type JsonRpcProvider, type Signer } from 'ethers';
import type { MintFactory, MintRequest } from './relayer.js';

const abi = [
  'function controller() view returns (address)',
  'function custodianBtcDepositAddress(address) view returns (string)',
  'function getMintRequestsLength() view returns (uint256)',
  'function getMintRequest(uint256) view returns (uint256, address merchant, uint256 amount, string depositAddress, string txid, uint256, string status, bytes32 requestHash)',
  'function confirmMintRequest(bytes32) returns (bool)',
  'function usedRxdTransactions(bytes32) view returns (bool)',
  'function outstandingRedemptions() view returns (uint256)',
  'function getBurnRequest(uint256) view returns (uint256, address merchant, uint256 amount, string depositAddress, string txid, uint256, string status, bytes32 requestHash)',
  'function confirmBurnRequest(bytes32,string) returns (bool)',
  'function burnPayout(bytes32) view returns (bytes32)',
  'function registerBurnPayout(bytes32,string)',
];

export default class Factory implements MintFactory {
  private readonly contract: Contract;

  /** Connects to the Ethereum Factory with the custodian signer. */
  public constructor(private readonly provider: JsonRpcProvider, address: string, private readonly signer: Signer, private readonly blockTag = 'latest') {
    this.contract = new Contract(address, abi, signer);
  }

  /** Checks the configured token, roles and dedicated deposit address on-chain. */
  public async validate(tokenAddress: string, merchant: string, depositAddress: string, governance?: string): Promise<void> {
    await this.validateCustody(tokenAddress, governance);
    await this.validateMerchant(merchant, depositAddress);
  }

  /** Revalidates the assets, custodian and governance before either worker can settle. */
  public async validateCustody(tokenAddress: string, governance?: string): Promise<void> {
    const controller = new Contract(await this.contract.controller(), [
      'function token() view returns (address)',
      'function factory() view returns (address)',
      'function isCustodian(address) view returns (bool)',
      'function owner() view returns (address)',
      'function members() view returns (address)',
    ], this.provider);
    const [token, registeredFactory, isCustodian] = await Promise.all([
      controller.token(),
      controller.factory(),
      controller.isCustodian(await this.signer.getAddress()),
    ]);
    const tokenContract = new Contract(token, [
      'function decimals() view returns (uint8)',
      'function owner() view returns (address)',
    ], this.provider);
    if (token !== tokenAddress || registeredFactory !== await this.contract.getAddress() ||
        await tokenContract.owner() !== await controller.getAddress() || await tokenContract.decimals() !== 8n) {
      throw new Error('Factory must control the configured 8-decimal WRXD token');
    }
    if (!isCustodian) throw new Error('Factory custodian does not match');
    await this.contract.usedRxdTransactions('0x' + '00'.repeat(32));
    if (governance) {
      const members = new Contract(await controller.members(), ['function owner() view returns (address)'], this.provider);
      if (await this.provider.getCode(governance) === '0x' ||
          await controller.owner() !== governance || await members.owner() !== governance) {
        throw new Error('Controller and Members ownership must be claimed by the configured governance contract');
      }
    }
  }

  /** Checks the merchant and deposit route before accepting new mint work. */
  public async validateMerchant(merchant: string, depositAddress: string): Promise<void> {
    const controller = new Contract(await this.contract.controller(), [
      'function isMerchant(address) view returns (bool)',
    ], this.provider);
    const [isMerchant, mappedAddress] = await Promise.all([
      controller.isMerchant(merchant),
      this.contract.custodianBtcDepositAddress(merchant),
    ]);
    if (!isMerchant || mappedAddress !== depositAddress) {
      throw new Error('Factory merchant or deposit-address configuration does not match');
    }
  }

  /** Reports when governance has permanently closed new minting. */
  public async mintingFinished(): Promise<boolean> {
    const token = new Contract(await this.contract.controller(), ['function mintingFinished() view returns (bool)'], this.provider);
    return token.mintingFinished();
  }

  /** Reads every request at one block so prior credits are reconciled before new mints. */
  public async readRequests(): Promise<MintRequest[]> {
    const block = await this.provider.getBlock(this.blockTag);
    if (!block?.hash) throw new Error('No Ethereum block available');
    const overrides = { blockTag: block.number };
    const count: bigint = await this.contract.getMintRequestsLength(overrides);
    const requests: MintRequest[] = [];
    for (let index = 0n; index < count; index++) {
      const result = await this.contract.getMintRequest(index, overrides);
      if (result.status === 'pending' && /^[a-f0-9]{64}$/i.test(result.txid) &&
          await this.used(result.txid)) continue;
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

  /** Reads outstanding WRXD plus unpaid burns at the same Ethereum block. */
  public async liabilities(tokenAddress: string): Promise<bigint> {
    const token = new Contract(tokenAddress, ['function totalSupply() view returns (uint256)'], this.provider);
    const block = await this.provider.getBlock('latest');
    if (!block?.hash) throw new Error('No Ethereum block available');
    const overrides = { blockTag: block.number };
    const [supply, unpaid] = await Promise.all([
      token.totalSupply(overrides), this.contract.outstandingRedemptions(overrides),
    ]) as [bigint, bigint];
    if ((await this.provider.getBlock(block.number))?.hash !== block.hash) throw new Error('Ethereum chain changed during reconciliation');
    return supply + unpaid;
  }

  /** Loads the finalized redemption and checks that the current chain agrees. */
  public async readBurn(nonce: bigint) {
    const finalized = await this.contract.getBurnRequest(nonce, { blockTag: this.blockTag });
    const latest = await this.contract.getBurnRequest(nonce);
    if (finalized.status === 'pending' && latest.status === 'canceled') {
      return { hash: finalized.requestHash as string, txid: latest.txid as string, status: 'canceling' };
    }
    if (finalized.status === 'pending' && latest.status === 'approved') {
      return { hash: finalized.requestHash as string, txid: latest.txid as string, status: 'submitted' };
    }
    if (finalized.requestHash !== latest.requestHash) throw new Error('Ethereum redemption changed while reading');
    return {
      hash: finalized.requestHash as string, merchant: finalized.merchant as string,
      address: finalized.depositAddress as string, amount: finalized.amount as bigint,
      txid: finalized.txid as string, status: finalized.status as string,
    };
  }

  /** Checks whether a Radiant transaction has already settled any request. */
  public async used(txid: string): Promise<boolean> {
    return this.contract.usedRxdTransactions('0x' + txid);
  }

  /** Reads the same payout commitment from finalized and current Ethereum state. */
  public async readPayout(hash: string): Promise<{ latest: string; finalized: string }> {
    const [latest, finalized] = await Promise.all([
      this.contract.burnPayout(hash),
      this.contract.burnPayout(hash, { blockTag: this.blockTag }),
    ]) as [string, string];
    return { latest: latest.slice(2), finalized: finalized.slice(2) };
  }

  /** Commits the prepared payout transaction to Ethereum before broadcasting it on Radiant. */
  public async registerPayout(hash: string, txid: string): Promise<void> {
    const transaction = await this.contract.registerBurnPayout(hash, txid);
    await transaction.wait(1, 120_000);
  }

  /** Confirms the verified payout in the Factory. */
  public async confirmBurn(hash: string, txid: string): Promise<void> {
    const tx = await this.contract.confirmBurnRequest(hash, txid);
    await tx.wait(1, 120_000);
  }
}
