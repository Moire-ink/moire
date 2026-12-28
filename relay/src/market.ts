/**
 * Market data with short caches. Every price carries the time it was made, so the engine can refuse old ones.
 */
import {
  currentLane,
  type NadoClient,
  type MarketStatic,
  type PerpState,
  type Stats,
} from "./nado/client.ts";
import type { Book, Market } from "./risk/types.ts";
import { abs, ratioBps } from "./units.ts";
import { Volumes, type Line } from "./volumes.ts";

class Cached<T> {
  private at = -Infinity;
  private value: T | undefined;
  private inflight: Promise<T> | null = null;
  private failed: { at: number; e: unknown } | null = null;
  private readonly load: () => Promise<T>;
  private readonly now: () => number;

  constructor(load: () => Promise<T>, now: () => number, last?: T) {
    this.load = load;
    this.now = now;
    this.value = last;
  }

  get(maxAgeMs: number): Promise<T> {
    if (this.value !== undefined && this.now() - this.at < maxAgeMs) return Promise.resolve(this.value);
    const started = this.now();
    this.inflight ??= this.load()
      .then(
        (v) => {
          this.value = v;
          this.at = started;
          this.failed = null;
          return v;
        },
        (e: unknown) => {
          this.failed = { at: this.now(), e };
          throw e;
        },
      )
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  /** What is at hand and was asked for less than this long ago. */
  peek = (maxAgeMs: number): T | undefined => (this.now() - this.at < maxAgeMs ? this.value : undefined);

  /**
   * The newest value if it can be had, else the last one however old. A source that has just failed is not
   * asked again at once.
   */
  async lastKnown(maxAgeMs: number): Promise<T | undefined> {
    if (this.failed && this.now() - this.failed.at < RETRY_MS) return this.value;
    return this.get(maxAgeMs).catch(() => this.value);
  }
}

const RETRY_MS = 10_000;

/**
 * Gateway prices this old still count if the archive's price, asked for within the last `FRESH_MS`, differs
 * by no more than `SAME_BPS`. The gateway changes its price only about every 25 seconds and usually differs
 * from the archive by 2 to 8 bps, so asking it again sooner tells nothing new. What an order may cost is
 * measured from the worse of this price and the middle of a fresh book.
 */
const HELD_MS = 5000,
  FRESH_MS = 1500,
  SAME_BPS = 10;

/** Where the last known list of markets survives a restart. */
export interface Saved {
  load(): string | null;
  save(v: string): void;
}

interface OraclePrice {
  priceX18: bigint;
  timeMs: number;
}

export class MarketData {
  private readonly nado: NadoClient;
  private readonly statics: Cached<Map<number, MarketStatic>>;
  private readonly stats: Cached<Map<number, Stats>>;
  private readonly states: Cached<Map<number, PerpState>>;
  private readonly oracles: Cached<Map<number, OraclePrice>>;
  private readonly now: () => number;
  private readonly shares = new Map<number, { at: number; bps: Map<string, number> }>();

  /** Only with `large`: which markets are large. */
  private readonly volumes: Volumes | null;

  constructor(
    nado: NadoClient,
    now: () => number = Date.now,
    saved?: Saved,
    large?: { line: Line; saved?: Saved },
  ) {
    this.nado = nado;
    this.now = now;
    this.volumes = large ? new Volumes(nado, now, large.line, large.saved) : null;
    let text = saved?.load() ?? null,
      last: Map<number, MarketStatic> | undefined;
    try {
      if (text)
        last = new Map(
          (
            JSON.parse(text, (k, x: unknown) =>
              k.endsWith("X18") ? BigInt(x as string) : x,
            ) as MarketStatic[]
          ).map((s) => [s.productId, s]),
        );
    } catch {
      /* read again from Nado */
    }
    this.statics = new Cached(
      async () => {
        const list = await nado.symbols(),
          t = JSON.stringify(list, (_, x: unknown) => (typeof x === "bigint" ? x.toString() : x));
        if (t !== text) saved?.save((text = t));
        return new Map(list.map((s) => [s.productId, s]));
      },
      now,
      last,
    );
    this.stats = new Cached(() => nado.stats(), now);
    this.states = new Cached(() => nado.perpStates(), now);
    // All markets in one request, shared by all vaults and visitors.
    this.oracles = new Cached(async () => {
      const [statics, states] = await Promise.all([
        this.statics.get(30_000),
        this.states.peek(60_000) ?? this.states.get(4000),
      ]);
      const live = [...statics.values()]
        .filter((s) => s.type === "perp" && states.has(s.productId))
        .map((s) => s.productId);
      return live.length ? nado.oracle(live, currentLane() === "warm") : new Map<number, OraclePrice>();
    }, now);
  }

  /**
   * `degraded`: the archive may be down. Then prices come from the gateway alone and keep the time of their
   * last confirmation, so they soon count as old.
   */
  async markets(ids: number[] | "all", degraded = false): Promise<Map<number, Market>> {
    const fresh = currentLane() === "public" ? 4000 : FRESH_MS,
      statesNow = Promise.resolve(this.held(ids) ?? this.states.get(fresh));
    const [statics, stats, states] = await Promise.all(
      degraded
        ? [
            this.statics.lastKnown(30_000).then((x) => x ?? new Map<number, MarketStatic>()),
            this.stats.lastKnown(60_000).then((x) => x ?? new Map<number, Stats>()),
            statesNow,
          ]
        : [this.statics.get(30_000), this.stats.get(60_000), statesNow],
    );
    const oracles = degraded
      ? ((await this.oracles.lastKnown(fresh)) ?? new Map<number, OraclePrice>())
      : await this.oracles.get(fresh);
    if (!degraded)
      await this.volumes?.refresh(
        [...statics.values()].filter((s) => s.type === "perp").map((s) => s.productId),
      );
    const perps = [...statics.values()].filter(
      (s) => s.type === "perp" && (ids === "all" || ids.includes(s.productId)),
    );
    const out = new Map<number, Market>();
    for (const s of perps) {
      const st = states.get(s.productId),
        x = stats.get(s.productId),
        o = oracles.get(s.productId);
      if (!st) continue;
      // The gateway price has no timestamp and the archive one does. If they disagree, trust neither.
      const agree =
        o !== undefined && o.priceX18 > 0n && ratioBps(abs(o.priceX18 - st.oracleX18), o.priceX18) < 100;
      out.set(s.productId, {
        ...s,
        oracleX18: st.oracleX18,
        longWeightMaintX18: st.longWeightMaintX18,
        shortWeightMaintX18: st.shortWeightMaintX18,
        oracleTimeMs: agree ? o.timeMs : 0,
        volume24hX18: x?.volume24hX18 ?? 0n,
        openInterestX18: x?.openInterestX18 ?? 0n,
        fundingRate24h: x?.fundingRate24h ?? 0,
        ...this.volumes?.of(s.productId),
      });
    }
    return out;
  }

  /**
   * A spot market with its price, read afresh: only needed to sell what somebody sent to a vault. The price
   * counts when gateway and archive agree.
   */
  async spot(id: number): Promise<Market | null> {
    const s = (await this.statics.get(30_000)).get(id);
    if (!s || s.type !== "spot") return null;
    const [states, prices] = await Promise.all([this.nado.spotStates(), this.nado.oracle([id])]),
      st = states.get(id),
      o = prices.get(id);
    if (!st) return null;
    const agree =
      o !== undefined && o.priceX18 > 0n && ratioBps(abs(o.priceX18 - st.oracleX18), o.priceX18) < 100;
    return {
      ...s,
      ...st,
      oracleTimeMs: agree ? o.timeMs : 0,
      volume24hX18: 0n,
      openInterestX18: 0n,
      fundingRate24h: 0,
    };
  }

  isSpot = (id: number): boolean => this.statics.peek(Infinity)?.get(id)?.type === "spot";
  symbol = (id: number): string | null => this.statics.peek(Infinity)?.get(id)?.symbol ?? null;

  /** The perps Nado lists, as last read. */
  perps = (): number[] =>
    [...(this.statics.peek(Infinity)?.values() ?? [])]
      .filter((s) => s.type === "perp")
      .map((s) => s.productId);

  private held(ids: number[] | "all"): Map<number, PerpState> | undefined {
    const states = ids === "all" ? undefined : this.states.peek(HELD_MS),
      prices = states && this.oracles.peek(FRESH_MS);
    return prices &&
      (ids as number[]).every((id) => {
        const a = states!.get(id),
          b = prices.get(id);
        return a && b && b.priceX18 > 0n && ratioBps(abs(a.oracleX18 - b.priceX18), b.priceX18) <= SAME_BPS;
      })
      ? states
      : undefined;
  }

  /**
   * Renews early what orders in these markets will need, so that they find it there. `may`: is there quota
   * for this weight?
   */
  async warm(ids: number[], may: (w: number) => boolean): Promise<void> {
    await Promise.all([this.statics.get(20_000), this.stats.get(45_000), this.oracles.get(700)]);
    if (this.held(ids) && this.states.peek(HELD_MS - 1000)) return;
    if (may(5)) await this.states.get(700);
  }

  book = (productId: number): Promise<Book> => this.nado.book(productId);

  /**
   * How much of each market's recent volume every wallet accounts for. Used to tell market makers from
   * accomplices.
   */
  async refreshShares(ids: number[], ownVaults: ReadonlySet<string>, maxAgeMs = 600_000): Promise<void> {
    for (const id of ids) {
      if (this.now() - (this.shares.get(id)?.at ?? -Infinity) < maxAgeMs) continue;
      const vol = new Map<string, bigint>();
      let total = 0n;
      for (const m of await this.nado.matches({ productIds: [id], limit: 500 })) {
        // Trades with our own vaults are left out, or an accomplice would look like a busy market maker.
        if (
          ownVaults.has(m.sender.slice(0, 42)) ||
          (m.counterparty && ownVaults.has(m.counterparty.slice(0, 42)))
        )
          continue;
        const w = m.sender.slice(0, 42),
          q = abs(m.quoteX18);
        vol.set(w, (vol.get(w) ?? 0n) + q);
        total += q;
      }
      // Each trade appears once per side, so a wallet on every trade would show as half of the total.
      this.shares.set(id, {
        at: this.now(),
        bps: new Map([...vol].map(([w, v]) => [w, Math.min(10_000, ratioBps(v * 2n, total))])),
      });
    }
  }

  shareBps = (productId: number, wallet: string): number | null => {
    const s = this.shares.get(productId);
    return s ? (s.bps.get(wallet) ?? 0) : null;
  };
}
