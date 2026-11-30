import { DatabaseSync } from 'node:sqlite';

export interface MintRequest {
  hash: string;
  merchant: string;
  txid: string;
  address: string;
  amount: bigint;
  status: 'pending' | 'approved' | 'canceled' | 'rejected';
}

export interface MintFactory {
  readRequests(): Promise<MintRequest[]>;
  confirm(hash: string): Promise<void>;
}

interface RelayerOptions {
  statePath: string;
  factoryId: string;
  merchant: string;
  depositAddress: string;
  factory: MintFactory;
  verifyDeposit(request: MintRequest): Promise<boolean>;
}

export default class Relayer {
  private readonly state: DatabaseSync;
  private inFlight?: Promise<void>;

  /** Opens the durable deposit ledger scoped to the configured Factory. */
  public constructor(private readonly options: RelayerOptions) {
    if (options.statePath === ':memory:') throw new Error('Relay state requires a persistent SQLite file');
    this.state = new DatabaseSync(options.statePath);
    this.state.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS relay (id INTEGER PRIMARY KEY CHECK (id = 1), factory TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS deposits (txid TEXT PRIMARY KEY, request TEXT NOT NULL);
    `);
    this.state.prepare('INSERT OR IGNORE INTO relay VALUES (1, ?)').run(options.factoryId);
    if (this.state.prepare('SELECT factory FROM relay WHERE id = 1').get()?.factory !== options.factoryId) {
      this.state.close();
      throw new Error('Relay database belongs to a different Factory');
    }
  }

  /** Runs one reconciliation and shares it with concurrent callers in this process. */
  public poll(): Promise<void> {
    this.inFlight ??= this.reconcile().finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }

  /** Closes the ledger after any in-flight reconciliation finishes. */
  public async close(): Promise<void> {
    try {
      await this.inFlight;
    } finally {
      this.state.close();
    }
  }

  /** Replays authoritative request state and reserves each deposit before sending. */
  private async reconcile(): Promise<void> {
    const requests = await this.options.factory.readRequests();
    for (const request of requests) {
      if (request.status === 'canceled' || request.status === 'rejected') {
        this.state.prepare('DELETE FROM deposits WHERE request = ?').run(request.hash);
      }
      if (request.status !== 'approved') continue;
      // Old approvals may use a different spelling of the same transaction ID.
      const txid = request.txid.toLowerCase().replace(/^0x/, '');
      if (!/^[a-f0-9]{64}$/.test(txid)) continue;
      if (!this.reserve(txid, request.hash)) {
        throw new Error('On-chain mint conflicts with an existing RXD deposit reservation');
      }
    }

    for (const request of requests) {
      const txid = request.txid.toLowerCase();
      if (
        request.status !== 'pending' ||
        request.merchant.toLowerCase() !== this.options.merchant.toLowerCase() ||
        request.address !== this.options.depositAddress ||
        request.amount <= 0n ||
        !/^[a-f0-9]{64}$/.test(txid)
      ) continue;

      const reservation = this.state.prepare('SELECT request FROM deposits WHERE txid = ?').get(txid);
      if (reservation && reservation.request !== request.hash) continue;
      if (!await this.options.verifyDeposit({ ...request, txid })) continue;
      if (this.reserve(txid, request.hash)) await this.options.factory.confirm(request.hash);
    }
  }

  /** Atomically binds the deposit to its first request, including across restarts. */
  private reserve(txid: string, hash: string): boolean {
    return this.state.prepare(`
      INSERT INTO deposits (txid, request) VALUES (?, ?)
      ON CONFLICT(txid) DO UPDATE SET request = excluded.request
      WHERE deposits.request = excluded.request
    `).run(txid, hash).changes === 1;
  }
}
