/**
 * What the contract does not expose, rebuilt from its indexed events: redemption shares per epoch, auto-exit
 * settings, and which accounts really put money in. Reads only new events on each call, so a flood of them is
 * paid for once.
 */
import type { Db, EventRow } from "./db.ts";

const NAMES = [
  "RedeemRequested",
  "RedeemCancelled",
  "RedemptionPaid",
  "EpochSettled",
  "AutoExitSet",
  "DepositRequested",
  "DepositCancelled",
];

const PAGE = 5000;

export interface AutoExit {
  sl: bigint;
  tp: bigint;
}

interface Book {
  cursor: { block: number; logIndex: number } | null;
  settled: number;
  /** Unpaid shares of each epoch's batch. */
  batches: Map<number, bigint>;
  /**
   * Each account's request that is not settled yet. The contract keeps one and moves it whole when it is
   * added to.
   */
  open: Map<string, { epoch: number; shares: bigint }>;
  exits: Map<string, AutoExit>;
  deposited: Map<string, bigint>;
}

export class Ledger {
  private readonly books = new Map<string, Book>();
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  private book(vault: string): Book {
    let b = this.books.get(vault);
    if (!b)
      this.books.set(
        vault,
        (b = {
          cursor: null,
          settled: 0,
          batches: new Map(),
          open: new Map(),
          exits: new Map(),
          deposited: new Map(),
        }),
      );
    for (;;) {
      const rows = this.db.events({
        vault,
        names: NAMES,
        limit: PAGE,
        asc: true,
        ...(b.cursor && { before: b.cursor }),
      });
      for (const e of rows) this.apply(b, e);
      const last = rows.at(-1);
      if (last) b.cursor = { block: last.block, logIndex: last.logIndex };
      if (rows.length < PAGE) return b;
    }
  }

  private apply(b: Book, e: EventRow): void {
    const epoch = e.epoch ?? 0,
      account = e.account ?? "",
      n = (k: string): bigint => BigInt(e.args[k] as string);
    const add = (at: number, shares: bigint): void => {
      const v = (b.batches.get(at) ?? 0n) + shares;
      v === 0n ? b.batches.delete(at) : b.batches.set(at, v);
    };
    switch (e.name) {
      case "RedeemRequested": {
        const old = b.open.get(account),
          moved = old && old.epoch > b.settled ? old.shares : 0n;
        if (moved) add(old!.epoch, -moved);
        add(epoch, moved + n("shares"));
        b.open.set(account, { epoch, shares: moved + n("shares") });
        break;
      }
      case "RedeemCancelled":
        add(epoch, -n("shares"));
        b.open.delete(account);
        break;
      case "RedemptionPaid":
        add(epoch, -n("shares"));
        break;
      case "EpochSettled":
        b.settled = epoch;
        break;
      case "AutoExitSet": {
        const sl = n("stopLossPrice"),
          tp = n("takeProfitPrice");
        sl === 0n && tp === 0n ? b.exits.delete(account) : b.exits.set(account, { sl, tp });
        break;
      }
      case "DepositRequested":
        b.deposited.set(account, (b.deposited.get(account) ?? 0n) + n("assets"));
        break;
      case "DepositCancelled":
        b.deposited.set(account, (b.deposited.get(account) ?? 0n) - n("assets"));
        break;
    }
  }

  /**
   * `queued`: settled and unpaid. `open`: requested for `currentEpoch`. Null while the index has not seen the
   * settle that opened `currentEpoch`.
   */
  redemptions(vault: string, currentEpoch: number): { queued: bigint; open: bigint } | null {
    const b = this.book(vault);
    if (b.settled !== Math.max(currentEpoch, 1) - 1) return null;
    let queued = 0n;
    for (const [epoch, shares] of b.batches) if (epoch < currentEpoch) queued += shares;
    return { queued, open: b.batches.get(currentEpoch) ?? 0n };
  }

  exits = (vault: string): ReadonlyMap<string, AutoExit> => this.book(vault).exits;

  /** Has put USDT0 in and not simply cancelled it. Costs real money, unlike an auto-exit setting. */
  hasDeposited = (vault: string, account: string): boolean =>
    (this.books.get(vault)?.deposited.get(account) ?? 0n) > 0n;
}
