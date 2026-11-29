import radiant from '@radiant-core/radiantjs';
import { FetchRequest } from 'ethers';

const testnetGenesis = '000000000d8ada264d16f87a590b2af320cd3c7e3f9be5482163e830fd00aca2';

interface RadiantRpcResult<T> {
  result: T;
  error?: { code: number };
}

interface RadiantTransaction {
  hex: string;
  confirmations?: number;
}

/** Reads confirmed deposits from a Radiant Core node. */
export default class RadiantRPC {
  private readonly url: URL;

  /** Configures the RPC endpoint, including optional URL credentials. */
  public constructor(rpcUrl: string) {
    this.url = new URL(rpcUrl);
    if (!['http:', 'https:'].includes(this.url.protocol)) {
      throw new Error('RADIANT_RPC_URL must use HTTP or HTTPS');
    }
  }

  /** Rejects any node outside Radiant testnet. */
  public async assertTestnet(depositAddress: string): Promise<void> {
    try {
      new radiant.Address(depositAddress, radiant.Networks.testnet);
    } catch {
      throw new Error('RXD_DEPOSIT_ADDRESS must be a Radiant testnet address');
    }
    if (await this.request<string>('getblockhash', [0]) !== testnetGenesis) {
      throw new Error('Radiant RPC is not on testnet');
    }
  }

  /** Verifies the transaction ID, depth and exact deposit amount in photons. */
  public async verifyDeposit(txid: string, address: string, amount: bigint, minConfirmations: number): Promise<boolean> {
    const transaction = await this.request<RadiantTransaction>('getrawtransaction', [txid, true], -5);
    const confirmations = transaction?.confirmations ?? 0;
    if (!transaction || !Number.isInteger(confirmations) || confirmations < minConfirmations) return false;

    const parsed = new radiant.Transaction(transaction.hex);
    if (parsed.id !== txid) throw new Error('Radiant returned a different transaction');
    const destination = new radiant.Address(address, radiant.Networks.testnet);
    const outputs = parsed.outputs.filter(output =>
      (output.script.isPublicKeyHashOut() || output.script.isScriptHashOut()) &&
      String(output.script.toAddress('testnet')) === String(destination)
    );
    return outputs.length === 1 && BigInt(outputs[0].satoshisBN.toString()) === amount;
  }

  /** Sends a JSON-RPC request, allowing an explicitly recognized missing result. */
  private async request<T>(method: string, params: unknown[], missingCode?: number): Promise<T | undefined> {
    const url = new URL(this.url);
    url.username = '';
    url.password = '';
    const request = new FetchRequest(url.href);
    request.timeout = 15_000;
    if (this.url.username) {
      request.allowInsecureAuthentication = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      request.setCredentials(decodeURIComponent(this.url.username), decodeURIComponent(this.url.password));
    }
    request.body = { jsonrpc: '1.0', id: 'relay', method, params };
    const response = await request.send();
    const body = response.bodyJson as RadiantRpcResult<T>;
    if (missingCode !== undefined && body.error?.code === missingCode) return undefined;
    if (!response.ok() || body.error) throw new Error(`Radiant RPC failed: ${method}`);
    return body.result;
  }
}
