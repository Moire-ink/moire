/**
 * Profit, fees and average entry price of a vault's positions, worked out from its own fills. Nado's
 * `v_quote` mixes all of these.
 */
import type { Db, FillRow } from "./db.ts";
import { abs, min, mul, pos } from "./units.ts";

export interface OpenLedger {
  /** Signed, as the fills add up. */
  amountX18: bigint;
  /** What the open part cost, signed like Nado's quote: negative for a long. Without fees and funding. */
  entryQuoteX18: bigint;
  /** Since the position was last at zero or turned round. Realised profit is without fees. */
  openedAt: number;
  realizedX18: bigint;
  feesX18: bigint;
}

export interface Close {
  time: number;
  productId: number;
  realizedX18: bigint;
  feeX18: bigint;
}

export class Book {
  readonly open = new Map<number, OpenLedger>();
  readonly closes: Close[] = [];
  readonly realized = new Map<string, bigint>();
  count = 0;
  last = -1;

  add(f: FillRow): void {
    this.count++;
    this.last = f.idx;
    if (f.baseX18 === 0n) return;
    const cash = f.quoteX18 + f.feeX18,
      p = this.open.get(f.productId) ?? {
        amountX18: 0n,
        entryQuoteX18: 0n,
        openedAt: f.time,
        realizedX18: 0n,
        feesX18: 0n,
      };
    let gain = 0n;
    if (p.amountX18 === 0n || p.amountX18 > 0n === f.baseX18 > 0n) {
      this.open.set(f.productId, {
        ...p,
        amountX18: p.amountX18 + f.baseX18,
        entryQuoteX18: p.entryQuoteX18 + cash,
        feesX18: p.feesX18 + f.feeX18,
      });
    } else {
      const size = abs(f.baseX18),
        closed = min(size, abs(p.amountX18)),
        entry = (p.entryQuoteX18 * closed) / abs(p.amountX18),
        got = (cash * closed) / size;
      gain = entry + got;
      const left = p.amountX18 + f.baseX18;
      if (size < abs(p.amountX18))
        this.open.set(f.productId, {
          ...p,
          amountX18: left,
          entryQuoteX18: p.entryQuoteX18 - entry,
          realizedX18: p.realizedX18 + gain,
          feesX18: p.feesX18 + f.feeX18,
        });
      else if (left === 0n) this.open.delete(f.productId);
      else
        this.open.set(f.productId, {
          amountX18: left,
          entryQuoteX18: cash - got,
          openedAt: f.time,
          realizedX18: 0n,
          feesX18: f.feeX18 - (f.feeX18 * closed) / size,
        });
      this.realized.set(`${f.idx}:${f.digest}`, gain);
    }
    this.closes.push({ time: f.time, productId: f.productId, realizedX18: gain, feeX18: f.feeX18 });
  }
}

export class Pnl {
  private readonly db: Db;
  private readonly books = new Map<string, Book>();

  constructor(db: Db) {
    this.db = db;
  }

  of(vault: string): Book {
    let b = this.books.get(vault) ?? new Book();
    const news = this.db.fillsAfter(vault, b.last);
    for (const f of news) b.add(f);
    // The archive may bring an older trade after a newer one.
    if (b.count !== this.db.fillCount(vault)) {
      b = new Book();
      for (const f of this.db.fillsAfter(vault, -1)) b.add(f);
    }
    this.books.set(vault, b);
    return b;
  }

  /**
   * What the vault has lost in these markets since `sec`, open positions at `price` included, fees too. Gains
   * in one make up for losses in another. Null when a price is missing.
   */
  lossSince(
    vault: string,
    products: ReadonlySet<number>,
    secs: readonly number[],
    price: (id: number) => bigint | null,
  ): bigint[] | null {
    const b = this.of(vault);
    let floating = 0n;
    for (const [id, p] of b.open)
      if (products.has(id)) {
        const at = price(id);
        if (at === null) return null;
        floating += p.entryQuoteX18 + mul(p.amountX18, at);
      }
    return secs.map((s) =>
      pos(
        -b.closes.reduce(
          (t, c) => (c.time >= s && products.has(c.productId) ? t + c.realizedX18 - c.feeX18 : t),
          floating,
        ),
      ),
    );
  }
}
