/**
 * Keeps what an order is judged by at hand while a trader is at work, so that the order itself is the only
 * round trip to Nado. What is handed out here is never older than a fresh read may be, and only if nothing is
 * known to have happened since:
 * - an account that was asked for before our own last order or cancel was answered, or before Nado reported a
 * trade of it, is void;
 * - a book is made of a read plus an unbroken chain of changes.
 * In every other case the answer is null and the caller reads directly, as if this file did not exist.
 */
import type { Address } from "viem";
import type { VaultRow } from "./db.ts";
import { errText, log } from "./log.ts";
import { inLane, type SubaccountInfo } from "./nado/client.ts";
import { subaccountOf } from "./nado/sign.ts";
import { StreamedBook, type NadoStream, type StreamEvent } from "./nado/stream.ts";
import type { Book, OpenOrder } from "./risk/types.ts";
import type { Service } from "./service.ts";

/**
 * Oldest account used while Nado's stream would have told us of any trade, and without the stream. The engine
 * itself accepts 10 seconds.
 */
const WATCHED_MS = 4000,
  BLIND_MS = 1500;

/** Oldest book used; the engine accepts 10 seconds. */
const BOOK_MS = 1500,
  AHEAD_MS = 1000;

/** Read again after this long, and not more often than this even when a lot happens. */
const EVERY_WATCHED_MS = 2800,
  EVERY_BLIND_MS = 900,
  AT_MOST_MS = 600;

/** A vault or market nobody has touched for this long is let go. */
const WAIT_MS = 500,
  IDLE_MS = 60_000,
  BOOK_RELOAD_MS = 30_000,
  MARKETS_MS = 850;

export interface AccountLook {
  startedMs: number;
  info: SubaccountInfo;
  orders: OpenOrder[];
  products: Set<number>;
  /** The positions as we knew them when we asked. */
  known: Map<number, bigint>;
}

interface Warm {
  row: VaultRow;
  screens: number;
  usedMs: number;
  products: Map<number, number>;
  look: AccountLook | null;
  asked: number;
  reading: Promise<void> | null;
  /** Goes up whenever earlier reads become void. */
  turn: number;
  readTurn: number;
}

export class Live {
  private readonly s: Service;
  readonly stream: NadoStream | null;
  private readonly vaults = new Map<string, Warm>();
  private readonly books = new Map<number, StreamedBook>();
  private timer: NodeJS.Timeout | null = null;
  private marketsAt = -Infinity;
  private busyMarkets = false;
  /** A trade of a vault, as Nado reports it. */
  onFill: (vault: Address, e: StreamEvent) => void = () => undefined;

  constructor(s: Service, stream: NadoStream | null) {
    this.s = s;
    this.stream = stream;
    s.live = this;
    if (stream) {
      stream.onEvent = (e) => this.event(e);
      stream.onDrop = () => {
        for (const b of this.books.values()) b.reset();
      };
    }
  }

  start(): void {
    this.timer = setInterval(() => this.tick(), 100);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.stream?.close();
  }

  // ------------------------------------------------------------------ who is at work

  private warm(row: VaultRow): Warm {
    let w = this.vaults.get(row.address);
    if (!w)
      this.vaults.set(
        row.address,
        (w = {
          row,
          screens: 0,
          usedMs: this.s.now(),
          products: new Map(),
          look: null,
          asked: -Infinity,
          reading: null,
          turn: 0,
          readTurn: 0,
        }),
      );
    return w;
  }

  /** The trader has just signed something for this market. Never called for strangers. */
  used(row: VaultRow, productId?: number): void {
    const w = this.warm(row),
      now = this.s.now();
    w.usedMs = now;
    if (productId !== undefined) w.products.set(productId, now);
  }

  /** A trader's screen is open. Call the result when it closes. */
  watch(row: VaultRow, products: number[]): () => void {
    const w = this.warm(row);
    let open = true;
    w.screens++;
    this.used(row);
    for (const p of products) w.products.set(p, Infinity);
    return () => {
      if (open) {
        open = false;
        w.screens--;
        this.used(row);
        if (!w.screens) for (const p of w.products.keys()) w.products.set(p, this.s.now());
      }
    };
  }

  /**
   * Our own order or cancel has been answered, or left without an answer: what we read before may not show
   * it.
   */
  sent(vault: string): void {
    const w = this.vaults.get(vault);
    if (w) {
      w.turn++;
      w.look = null;
      this.read(w, true);
    }
  }

  // ------------------------------------------------------------------ answers

  private good(w: Warm, need: number[]): AccountLook | null {
    const l = w.look,
      now = this.s.now();
    if (!l || now < l.startedMs) return null;
    const since = this.watchedSince(w.row.address);
    if (now - l.startedMs > (since !== null && since <= l.startedMs ? WATCHED_MS : BLIND_MS)) return null;
    return [
      ...need,
      ...l.info.positions.map((p) => p.productId),
      ...this.s.db.liveOrders(w.row.address).map((o) => o.productId),
    ].every((id) => l.products.has(id))
      ? l
      : null;
  }

  private watchedSince(vault: string): number | null {
    const a = this.stream?.since(`fill:${vault}`, 2 * WATCHED_MS) ?? null,
      b = this.stream?.since(`pos:${vault}`, 2 * WATCHED_MS) ?? null;
    return a === null || b === null ? null : Math.max(a, b);
  }

  /**
   * The account as it is now for all we know, or null. Waits for a read that is already on its way: that is
   * no slower than a new one.
   */
  async account(vault: string, need: number[]): Promise<AccountLook | null> {
    const w = this.vaults.get(vault);
    if (!w) return null;
    const hit = this.good(w, need);
    if (hit || !w.reading || w.readTurn !== w.turn) return hit;
    // Unless it hangs: then the caller asks for itself.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      w.reading,
      new Promise((r) => {
        timer = setTimeout(r, WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    return this.good(w, need);
  }

  book(productId: number): Book | null {
    const b = this.books.get(productId)?.get(),
      age = b ? this.s.now() - b.timeMs : Infinity;
    return age <= BOOK_MS && age >= -AHEAD_MS ? b! : null;
  }

  /** Would an order in this market be judged without asking Nado anything? */
  ready = (vault: string, productId: number): boolean => {
    const w = this.vaults.get(vault);
    return w !== undefined && this.good(w, [productId]) !== null && this.book(productId) !== null;
  };

  // ------------------------------------------------------------------ keeping it warm

  tick(): void {
    const now = this.s.now(),
      wanted = new Set<number>();
    for (const [a, w] of this.vaults) {
      if (!w.screens && now - w.usedMs > IDLE_MS) {
        this.vaults.delete(a);
        this.stream?.want(`fill:${a}`, null);
        this.stream?.want(`pos:${a}`, null);
        continue;
      }
      for (const [p, at] of w.products)
        if (now - at > IDLE_MS) w.products.delete(p);
        else wanted.add(p);
      const subaccount = subaccountOf(w.row.address);
      this.stream?.want(`fill:${a}`, { type: "fill", product_id: null, subaccount });
      this.stream?.want(`pos:${a}`, { type: "position_change", product_id: null, subaccount });
    }
    for (const id of wanted) if (!this.books.has(id)) this.books.set(id, new StreamedBook());
    for (const [id, b] of this.books) {
      this.stream?.want(`book:${id}`, wanted.has(id) ? { type: "book_depth", product_id: id } : null);
      if (!wanted.has(id)) this.books.delete(id);
      else this.loadBook(id, b);
    }
    this.stream?.tick();
    if (!this.vaults.size) return;
    if (!this.busyMarkets && now - this.marketsAt >= MARKETS_MS) {
      this.busyMarkets = true;
      this.marketsAt = now;
      const ids = new Set(wanted);
      for (const w of this.vaults.values())
        for (const p of w.look?.info.positions ?? []) ids.add(p.productId);
      void inLane("warm", () => this.s.market.warm([...ids], (w) => this.s.nado.budget.warm(w)))
        .catch((e: unknown) => log.warn("prices could not be kept warm", { error: errText(e).slice(0, 200) }))
        .finally(() => {
          this.busyMarkets = false;
        });
    }
    // Longest waiting first, so that with too many vaults for the quota each gets its turn.
    for (const w of [...this.vaults.values()].sort((a, b) => a.asked - b.asked))
      if (
        now - w.asked >=
        (!w.look ? AT_MOST_MS : this.watchedSince(w.row.address) !== null ? EVERY_WATCHED_MS : EVERY_BLIND_MS)
      )
        this.read(w, false);
  }

  /** Right after our own order there is no pause: the next one may follow at once. */
  private read(w: Warm, now: boolean): void {
    if (w.reading && w.readTurn === w.turn) return;
    const a = w.row.address,
      products = new Set([
        ...w.products.keys(),
        ...(w.look?.info.positions ?? []).map((p) => p.productId),
        ...[...this.s.db.positions(a)].filter(([, x]) => x !== 0n).map(([id]) => id),
        ...this.s.db.liveOrders(a).map((o) => o.productId),
      ]);
    if ((!now && this.s.now() - w.asked < AT_MOST_MS) || !this.s.nado.budget.warm(2 + 2 * products.size))
      return;
    const startedMs = this.s.now(),
      sub = subaccountOf(a),
      turn = (w.readTurn = w.turn),
      known = this.s.known(a);
    w.asked = startedMs;
    const p: Promise<void> = inLane("warm", () =>
      Promise.all([this.s.nado.subaccount(sub), this.s.nado.openOrders(sub, [...products])]),
    )
      .then(
        ([info, orders]) => {
          if (turn !== w.turn || (w.look && w.look.startedMs > startedMs)) return;
          // a market we did not ask about: next time
          for (const x of info.positions)
            w.products.set(x.productId, Math.max(w.products.get(x.productId) ?? 0, this.s.now()));
          w.look = { startedMs, info, orders, products, known };
        },
        (e: unknown) =>
          log.warn("an account could not be kept warm", { vault: a, error: errText(e).slice(0, 200) }),
      )
      .finally(() => {
        if (w.reading === p) w.reading = null;
      });
    w.reading = p;
  }

  private loadBook(id: number, b: StreamedBook): void {
    const now = this.s.now();
    if (
      !this.stream ||
      b.loading ||
      this.stream.since(`book:${id}`, 10_000) === null ||
      now - b.loadedMs < (b.get() ? BOOK_RELOAD_MS : 300) ||
      !this.s.nado.budget.warm(1)
    )
      return;
    b.loading = true;
    void inLane("warm", () => this.s.nado.timedBook(id))
      .then(({ book, ns }) => {
        if (!b.load(book, ns, this.s.now())) b.loadedMs = this.s.now();
      })
      .catch(() => {
        b.loadedMs = this.s.now();
      })
      .finally(() => {
        b.loading = false;
      });
  }

  private event(e: StreamEvent): void {
    if (e.type === "book_depth") return this.books.get(e.product_id as number)?.apply(e);
    const vault = String(e.subaccount).slice(0, 42).toLowerCase(),
      w = this.vaults.get(vault);
    if (!w || (e.type !== "fill" && e.type !== "position_change")) return;
    w.turn++;
    w.look = null; // it may be in what we read already: then this is one read too many
    if (e.type !== "fill") return;
    this.s.traded(w.row, e);
    this.onFill(w.row.address, e);
  }
}
