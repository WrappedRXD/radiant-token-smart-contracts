import { DatabaseSync } from 'node:sqlite';
import type Factory from './factory.js';
import type RadiantRPC from './RadiantRPC.js';

const unregistered = '0'.repeat(64);

export default class Payout {
  private readonly state: DatabaseSync;

  /** Opens the durable outbox for signed Radiant payouts. */
  public constructor(
    statePath: string,
    private readonly factoryId: string,
    private readonly factory: Factory,
    private readonly radiant: RadiantRPC,
  ) {
    if (statePath === ':memory:') throw new Error('Payouts require a persistent SQLite file');
    this.state = new DatabaseSync(statePath);
    this.state.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS payouts (
        factory TEXT NOT NULL, nonce TEXT NOT NULL, request TEXT NOT NULL,
        txid TEXT UNIQUE NOT NULL, raw TEXT NOT NULL, PRIMARY KEY(factory, nonce)
      );
      CREATE TABLE IF NOT EXISTS payout_completions (
        factory TEXT NOT NULL, nonce TEXT NOT NULL, PRIMARY KEY(factory, nonce)
      );
    `);
  }

  /** Validates and persists an operator-signed payout without broadcasting it. */
  public async enqueue(nonce: bigint, signedHex: string): Promise<void> {
    const burn = await this.factory.readBurn(nonce);
    if (burn.status !== 'pending' || burn.address === undefined) throw new Error('Expected a finalized pending burn');
    if (!/^(?:[a-f0-9]{2})+$/i.test(signedHex)) throw new Error('Expected signed Radiant transaction hex');
    const candidate = this.radiant.payment(signedHex, burn.address, true);
    if (candidate.amount !== burn.amount) throw new Error('Payout destination or amount differs from the burn');
    const commitment = await this.factory.readPayout(burn.hash);
    if (commitment.latest !== unregistered && commitment.latest !== candidate.txid) {
      throw new Error('A different payout is already registered on Ethereum');
    }
    if (await this.factory.used(candidate.txid)) throw new Error('Payout transaction already used on Ethereum');
    await this.radiant.assertPayoutCustody(signedHex, burn.address);
    if (commitment.latest === unregistered && !this.readSaved(nonce)) {
      await this.radiant.assertBroadcastable(signedHex, candidate.txid);
    }
    this.state.prepare('INSERT OR IGNORE INTO payouts VALUES (?, ?, ?, ?, ?)')
      .run(this.factoryId, String(nonce), burn.hash, candidate.txid, signedHex);
    const saved = this.readSaved(nonce);
    if (saved?.txid !== candidate.txid || saved.request !== burn.hash) {
      throw new Error('A different signed transaction is already journaled or used');
    }
  }

  /** Advances every journaled payout, leaving retries durable if either RPC fails. */
  public async resume(): Promise<void> {
    const pending = this.state.prepare(`
      SELECT payouts.nonce FROM payouts
      LEFT JOIN payout_completions ON payouts.factory = payout_completions.factory AND payouts.nonce = payout_completions.nonce
      WHERE payouts.factory = ? AND payout_completions.nonce IS NULL ORDER BY payouts.rowid
    `).all(this.factoryId);
    let failure: unknown;
    for (const row of pending) {
      try {
        await this.settle(BigInt(String(row.nonce)));
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
  }

  /** Resumes one signed payout and confirms it once both chains have settled. */
  public async settle(nonce: bigint, signedHex?: string): Promise<string> {
    if (signedHex) await this.enqueue(nonce, signedHex);
    const burn = await this.factory.readBurn(nonce);
    const saved = this.readSaved(nonce);
    if (burn.status === 'canceling') return 'awaiting Ethereum cancellation finality';
    if (burn.status === 'canceled') {
      if (saved) this.markComplete(nonce);
      return 'canceled';
    }
    if (burn.status === 'approved' || burn.status === 'submitted') {
      if (saved && burn.txid.toLowerCase() !== saved.txid) throw new Error('Factory confirmed a different payout');
      if (saved && burn.status === 'approved') this.markComplete(nonce);
      return burn.status === 'approved' ? 'confirmed' : 'awaiting Ethereum finality';
    }
    if (burn.status !== 'pending' || burn.address === undefined) throw new Error('Expected a finalized pending burn');

    if (!saved || saved.request !== burn.hash || typeof saved.txid !== 'string' || typeof saved.raw !== 'string') {
      throw new Error('No matching signed payout in the outbox');
    }
    let commitment = await this.factory.readPayout(burn.hash);
    const payment = this.radiant.payment(saved.raw, burn.address, true);
    if (payment.txid !== saved.txid || payment.amount !== burn.amount) throw new Error('Signed payout does not match the outbox record');
    await this.radiant.assertPayoutCustody(saved.raw, burn.address);
    if (await this.factory.used(saved.txid)) throw new Error('Journaled payout transaction already used on Ethereum');
    if (commitment.latest === unregistered) {
      if (await this.radiant.hasTransaction(saved.txid)) throw new Error('Payout was broadcast outside its Ethereum commitment');
      await this.radiant.assertBroadcastable(saved.raw, saved.txid);
      await this.factory.registerPayout(burn.hash, saved.txid);
      commitment = await this.factory.readPayout(burn.hash);
    }
    if (commitment.latest !== saved.txid) throw new Error('Payout differs from the Ethereum commitment');
    if (commitment.finalized !== saved.txid) return 'awaiting Ethereum payout commitment finality';
    if (!await this.radiant.hasTransaction(saved.txid)) await this.radiant.broadcast(saved.raw, saved.txid);
    if (await this.radiant.confirmedAmount(saved.txid, burn.address, 6) !== burn.amount) {
      return 'awaiting Radiant confirmations';
    }

    await this.factory.confirmBurn(burn.hash, saved.txid);
    return 'confirmed on Ethereum';
  }

  /** Stops polling settled or refunded redemptions while keeping their signed record. */
  private markComplete(nonce: bigint): void {
    this.state.prepare('INSERT OR IGNORE INTO payout_completions VALUES (?, ?)').run(this.factoryId, String(nonce));
  }

  /** Reads the persisted signed transaction for one burn in this Factory. */
  private readSaved(nonce: bigint) {
    return this.state.prepare('SELECT request, txid, raw FROM payouts WHERE factory = ? AND nonce = ?')
      .get(this.factoryId, String(nonce));
  }

  /** Closes the outbox. */
  public close(): void {
    this.state.close();
  }
}
