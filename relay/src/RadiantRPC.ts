import radiant from '@radiant-core/radiantjs';
import { parseUnits, type FetchRequest } from 'ethers';
import rpcRequest from './rpc.js';
import custodyVault from './custody.js';

const genesis = {
  mainnet: '0000000065d8ed5d8be28d6876b3ffb660ac2a6c0ca59e437e1f7a6f4e003fb4',
  testnet: '000000000d8ada264d16f87a590b2af320cd3c7e3f9be5482163e830fd00aca2',
  regtest: '7c1797514a165b0d99953a993a2a42081d6c0706026c36c06fc6fe728f93a5dd',
} as const;

export type RadiantNetwork = keyof typeof genesis;

interface RadiantRpcResult<T> {
  id: number;
  result: T;
  error?: { code: number };
}

interface RadiantTransaction {
  hex: string;
  confirmations?: number;
}

/** Reads confirmed deposits from a Radiant Core node. */
export default class RadiantRPC {
  private readonly requestTemplate: FetchRequest;
  private readonly vault?: ReturnType<typeof custodyVault>;
  private requestId = 0;

  /** Configures the fixed RPC endpoint, including optional URL credentials. */
  public constructor(rpcUrl: string, private readonly network: RadiantNetwork = 'testnet', custodyOwners?: string) {
    this.requestTemplate = rpcRequest(rpcUrl, 'RADIANT_RPC_URL', network === 'regtest');
    if (custodyOwners !== undefined) this.vault = custodyVault(custodyOwners, network);
  }

  /** Checks one address against the configured Radiant network. */
  public assertAddress(address: string): void {
    try {
      new radiant.Address(address, this.addressNetwork);
    } catch {
      throw new Error('Invalid Radiant address for the configured network');
    }
  }

  /** Verifies the Radiant chain and that the vault RPC wallet cannot hold signing keys. */
  public async assertNetwork(): Promise<void> {
    if (await this.request<string>('getblockhash', [0]) !== genesis[this.network]) {
      throw new Error(`Radiant RPC is not on ${this.network}`);
    }
    if (this.vault) {
      const wallet = await this.request<{ private_keys_enabled: boolean }>('getwalletinfo', []);
      if (wallet?.private_keys_enabled !== false) throw new Error('Disable private keys in the Radiant vault RPC wallet');
    }
  }

  /** Returns the confirmed output to the expected address, in photons. */
  public async confirmedAmount(txid: string, address: string, minConfirmations: number): Promise<bigint | undefined> {
    const transaction = await this.request<RadiantTransaction>('getrawtransaction', [txid, true], -5);
    const confirmations = transaction?.confirmations ?? 0;
    if (!transaction || !Number.isInteger(confirmations) || confirmations < minConfirmations) return undefined;

    const output = this.payment(transaction.hex, address);
    if (output.txid !== txid) throw new Error('Radiant returned a different transaction');
    return output.amount;
  }

  /** Checks one payment in a serialized transaction without trusting a JSON amount. */
  public payment(hex: string, address: string, requireSigned = false): { txid: string; amount?: bigint } {
    const parsed = new radiant.Transaction(hex);
    if (requireSigned && (!parsed.inputs.length || parsed.inputs.some(input => !input.script.toBuffer().length))) {
      throw new Error('Radiant payout contains an unsigned input');
    }
    const destination = new radiant.Address(address, this.addressNetwork);
    const outputs = parsed.outputs.filter(output =>
      (output.script.isPublicKeyHashOut() || output.script.isScriptHashOut()) &&
      String(output.script.toAddress(this.addressNetwork.name)) === String(destination)
    );
    return { txid: parsed.id, amount: outputs.length === 1 ? BigInt(outputs[0].satoshisBN.toString()) : undefined };
  }

  /** Verifies that a confirmed competing spend invalidates the registered payout without paying its recipient. */
  public async assertPayoutConflict(
    expectedTxid: string, signedHex: string, conflictingTxid: string, destination: string,
  ): Promise<void> {
    if (!/^[a-f0-9]{64}$/.test(conflictingTxid) || conflictingTxid === expectedTxid ||
        !/^(?:[a-f0-9]{2})+$/i.test(signedHex)) throw new Error('Invalid Radiant payout recovery inputs');

    const payout = new radiant.Transaction(signedHex);
    if (payout.id !== expectedTxid) throw new Error('Signed payout does not match the registered TXID');
    const [original, confirmed] = await Promise.all([
      this.request<RadiantTransaction>('getrawtransaction', [expectedTxid, true], -5),
      this.request<RadiantTransaction>('getrawtransaction', [conflictingTxid, true], -5),
    ]);
    if (original && (original.confirmations ?? 0) > 0) throw new Error('Registered payout was already confirmed');
    if (!confirmed || !Number.isSafeInteger(confirmed.confirmations) || confirmed.confirmations! < 6) {
      throw new Error('Conflicting spend needs six Radiant confirmations');
    }
    const conflict = new radiant.Transaction(confirmed.hex);
    if (conflict.id !== conflictingTxid) throw new Error('Radiant returned a different conflict transaction');
    const spent = new Set(payout.inputs.map(input => `${input.prevTxId.toString('hex')}:${input.outputIndex}`));
    if (!conflict.inputs.some(input => spent.has(`${input.prevTxId.toString('hex')}:${input.outputIndex}`))) {
      throw new Error('Conflicting transaction does not spend a registered payout input');
    }
    this.assertAddress(destination);
    if (conflict.outputs.some(output =>
      (output.script.isPublicKeyHashOut() || output.script.isScriptHashOut()) &&
      String(output.script.toAddress(this.addressNetwork.name)) === destination
    )) throw new Error('Conflicting transaction pays the original payout recipient');
  }

  /** Verifies that the deposit lands in the configured custody wallet. */
  public async assertCustodyAddress(address: string): Promise<void> {
    const result = await this.request<{ ismine?: boolean; iswatchonly?: boolean }>('getaddressinfo', [address]);
    if (this.vault) {
      if (address !== this.vault.address || result?.iswatchonly !== true || result.ismine !== false) {
        throw new Error('RXD deposit must use the configured watch-only 2-of-3 vault');
      }
      return;
    }
    if (result?.ismine !== true || result.iswatchonly) throw new Error('RXD deposit address is not spendable by the custody wallet');
  }

  /** Counts confirmed native RXD held by the vault or the legacy regtest wallet. */
  public async reserves(minConfirmations: number): Promise<bigint> {
    const filters = this.vault ? [9_999_999, [this.vault.address], false] : [];
    const outputs = await this.request<Array<{
      txid: string; vout: number; confirmations: number; amount: string; scriptPubKey: string; spendable: boolean;
    }>>('listunspent', [minConfirmations, ...filters]);
    if (!Array.isArray(outputs)) throw new Error('Radiant custody wallet returned no reserve inventory');
    const counted = new Set<string>();
    return outputs.reduce((total, output) => {
      const native = /^(?:76a914[a-f0-9]{40}88ac|a914[a-f0-9]{40}87)$/i.test(output.scriptPubKey);
      if (this.vault) {
        if (output.scriptPubKey !== this.vault.script || output.spendable !== false) {
          throw new Error('RXD reserve inventory must contain only watch-only vault outputs');
        }
      } else if (output.spendable !== true || !native) return total;
      if (!/^[a-f0-9]{64}$/i.test(output.txid) || !Number.isSafeInteger(output.vout) || output.vout < 0 ||
          !Number.isSafeInteger(output.confirmations) || output.confirmations < minConfirmations ||
          typeof output.amount !== 'string' || !/^\d+(?:\.\d{1,8})?$/.test(output.amount)) {
        throw new Error('Invalid native output in Radiant reserve inventory');
      }
      const key = `${output.txid.toLowerCase()}:${output.vout}`;
      if (counted.has(key)) throw new Error('Duplicate output in Radiant reserve inventory');
      counted.add(key);
      return total + parseUnits(output.amount, 8);
    }, 0n);
  }

  /** Checks that each payout input belongs to the vault and change returns to it. */
  public async assertPayoutCustody(hex: string, address: string): Promise<void> {
    if (!this.vault) return;
    const vault = this.vault;
    const payout = new radiant.Transaction(hex);
    const destination = radiant.Script.fromAddress(new radiant.Address(address, this.addressNetwork)).toBuffer().toString('hex');
    const outputs = payout.outputs.map(output => output.script.toBuffer().toString('hex'));
    if (destination === vault.script || outputs.length > 2 ||
        outputs.some(script => script !== destination && script !== vault.script)) {
      throw new Error('Radiant payout change must return to the 2-of-3 vault');
    }
    for (const input of payout.inputs) {
      const txid = input.prevTxId.toString('hex');
      const source = await this.request<RadiantTransaction>('getrawtransaction', [txid, true], -5);
      if (!source) throw new Error('Radiant payout input transaction was not found');
      const previous = new radiant.Transaction(source.hex);
      const spent = previous.outputs[input.outputIndex];
      if (previous.id !== txid || spent?.script.toBuffer().toString('hex') !== vault.script) {
        throw new Error('Radiant payout inputs must belong to the 2-of-3 vault');
      }
    }
  }

  /** Stops operations on a stale or syncing production node. */
  public async assertSynced(): Promise<void> {
    if (this.network !== 'mainnet') return;
    const chain = await this.request<{ initialblockdownload?: boolean; blocks: number; headers: number; mediantime: number }>(
      'getblockchaininfo', [],
    );
    if (!chain || chain.initialblockdownload !== false || chain.blocks !== chain.headers ||
        !Number.isSafeInteger(chain.mediantime) || Date.now() / 1_000 - chain.mediantime > 7_200) {
      throw new Error('Radiant custody node is not caught up');
    }
  }

  /** Returns whether the node already knows the payout, including its mempool. */
  public async hasTransaction(txid: string): Promise<boolean> {
    return Boolean(await this.request<RadiantTransaction>('getrawtransaction', [txid, true], -5));
  }

  /** Checks custody transaction validity and fees without broadcasting it. */
  public async assertBroadcastable(hex: string, txid: string): Promise<void> {
    const result = await this.request<Array<{ txid: string; allowed: boolean }>>('testmempoolaccept', [[hex]]);
    if (result?.length !== 1 || result[0].txid !== txid || result[0].allowed !== true) {
      throw new Error('Radiant node rejected the prepared payout in mempool preflight');
    }
  }

  /** Broadcasts the already journaled signed transaction. */
  public async broadcast(hex: string, txid: string): Promise<void> {
    if (await this.request<string>('sendrawtransaction', [hex]) !== txid) {
      throw new Error('Radiant did not acknowledge the expected payout transaction');
    }
  }

  /** Uses Radiant testnet address encoding for regtest too. */
  private get addressNetwork() {
    return this.network === 'mainnet' ? radiant.Networks.livenet : radiant.Networks.testnet;
  }

  /** Sends a JSON-RPC request, allowing an explicitly recognized missing result. */
  private async request<T>(method: string, params: unknown[], missingCode?: number): Promise<T | undefined> {
    const request = this.requestTemplate.clone();
    const id = ++this.requestId;
    request.body = { jsonrpc: '1.0', id, method, params };
    const response = await request.send();
    let body: RadiantRpcResult<T>;
    try {
      body = JSON.parse(response.bodyText, (key, value, context?: { source: string }) =>
        key === 'amount' && typeof value === 'number' ? context?.source ?? String(value) : value,
      );
    } catch {
      throw new Error(`Invalid Radiant RPC response: ${method}`);
    }
    if (!body || body.id !== id || !Object.hasOwn(body, 'result')) {
      throw new Error(`Invalid Radiant RPC response: ${method}`);
    }
    if (missingCode !== undefined && body.error?.code === missingCode) return undefined;
    if (!response.ok() || body.error) throw new Error(`Radiant RPC failed: ${method}`);
    return body.result;
  }
}
