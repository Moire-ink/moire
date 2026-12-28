/**
 * Nado gateway and archive over HTTP. Parsing is strict: an unexpected shape throws, and callers treat that
 * as "no data".
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Address, Hex } from "viem";
import { log } from "../log.ts";
import { fromNumber, pos } from "../units.ts";
import { classify } from "../risk/hours.ts";
import type { Account, Book, Level, Market, OpenOrder } from "../risk/types.ts";
import { keepAliveFetch } from "./http.ts";
import {
  hasGaps,
  NO_ACCOUNT,
  parseCalendar,
  parseHistory,
  summarise,
  type TradingHistory,
} from "./history.ts";
import type { NadoOrder } from "./sign.ts";

type Json = Record<string, unknown>;

export class NadoError extends Error {
  code: number | null;
  /** true when Nado answered and said no; false when we do not know what happened */
  definite: boolean;

  constructor(message: string, code: number | null, definite: boolean) {
    super(message);
    this.code = code;
    this.definite = definite;
  }
}

export const ERR = { DIGEST_EXISTS: 2013, ORDER_NOT_FOUND: 2020, SIGNER_EXISTS: 2142 } as const;
/**
 * Answers to cancel_and_place that mean: the old order is not what it was, and the new one was not placed.
 */
export const REPLACE_ABORTED: ReadonlySet<number> = new Set([2020, 2120, 2121, 2123, 2124]);

const obj = (v: unknown, at: string): Json => {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw new Error(`Nado: expected object at ${at}`);
  return v as Json;
};

const arr = (v: unknown, at: string): unknown[] => {
  if (!Array.isArray(v)) throw new Error(`Nado: expected array at ${at}`);
  return v;
};

const int = (v: unknown, at: string): bigint => {
  if (typeof v === "string" && /^-?\d+$/.test(v)) return BigInt(v);
  throw new Error(`Nado: expected integer string at ${at}`);
};

const num = (v: unknown, at: string): number => {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`Nado: expected number at ${at}`);
  return v;
};

const str = (v: unknown, at: string): string => {
  if (typeof v !== "string") throw new Error(`Nado: expected string at ${at}`);
  return v;
};

export interface MarketStatic {
  productId: number;
  symbol: string;
  type: "perp" | "spot";
  tradingStatus: string;
  isolatedOnly: boolean;
  assetClass: Market["assetClass"];
  venueSessionOpen: boolean | null;
  priceIncrementX18: bigint;
  sizeIncrementX18: bigint;
  minNotionalX18: bigint;
  takerFeeX18: bigint;
}

export interface PerpState {
  oracleX18: bigint;
  longWeightMaintX18: bigint;
  shortWeightMaintX18: bigint;
}

export interface Stats {
  volume24hX18: bigint;
  openInterestX18: bigint;
  fundingRate24h: number;
}

export interface Match {
  submissionIdx: bigint;
  timeSec: number;
  digest: string;
  productId: number;
  sender: string;
  counterparty: string | null;
  baseX18: bigint;
  /** Fees included, as Nado reports it. */
  quoteX18: bigint;
  feeX18: bigint;
  builderFeeX18: bigint;
  isTaker: boolean;
  isolated: boolean;
}

export interface OrderRow extends OpenOrder {
  nonce: bigint;
}

/**
 * Parses a list of products one by one: a product we cannot read is left out (and so cannot be traded), the
 * others are not affected.
 */
const skipped = new Set<string>();

function each<T>(list: unknown[], what: string, parse: (x: unknown) => T): T[] {
  let last: unknown;
  const out = list.flatMap((x) => {
    try {
      return [parse(x)];
    } catch (e) {
      last = e;
      const o = (typeof x === "object" && x !== null ? x : {}) as Json,
        key = `${what} ${String(o.symbol ?? o.product_id ?? "?").slice(0, 40)}: ${(e as Error).message}`;
      if (!skipped.has(key) && skipped.size < 1000) {
        skipped.add(key);
        log.warn("Nado: product skipped", { why: key });
      }
      return [];
    }
  });
  if (list.length > 0 && out.length === 0) throw last;
  return out;
}

export function parseSymbols(raw: unknown): MarketStatic[] {
  return each(Object.values(obj(raw, "symbols")), "symbol", (x) => {
    const s = obj(x, "symbol"),
      name = str(s.symbol, "symbol.symbol");
    const feed = s.price_feed ? obj(obj(s.price_feed, "price_feed").oracle, "price_feed.oracle") : null;
    const type = str(s.type, "type");
    if (type !== "perp" && type !== "spot") throw new Error(`Nado: product type ${type}`);
    const inc = s.size_increment,
      minSize = s.min_size;
    return {
      productId: num(s.product_id, "product_id"),
      symbol: name,
      type,
      tradingStatus: str(s.trading_status, "trading_status"),
      isolatedOnly: s.isolated_only === true,
      assetClass: classify(
        name,
        feed
          ? {
              primary: str(feed.primary, "primary"),
              weekend:
                feed.weekend === undefined || feed.weekend === null
                  ? undefined
                  : str(feed.weekend, "weekend"),
            }
          : null,
      ),
      venueSessionOpen: s.market_hours ? obj(s.market_hours, "market_hours").is_open === true : null,
      priceIncrementX18: int(s.price_increment_x18, "price_increment_x18"),
      sizeIncrementX18: int(inc, "size_increment"),
      minNotionalX18: int(minSize, "min_size"),
      takerFeeX18: int(s.taker_fee_rate_x18, "taker_fee_rate_x18"),
    };
  });
}

/** The time of a book in nanoseconds, to line it up with the stream of changes. */
export const bookTime = (raw: unknown): bigint => int(obj(raw, "liquidity").timestamp, "timestamp");

export function parseBook(raw: unknown): Book {
  const d = obj(raw, "liquidity");
  const side = (v: unknown, at: string): Level[] =>
    arr(v, at).map((x) => {
      const t = arr(x, at);
      return [int(t[0], at), int(t[1], at)] as const;
    });
  return {
    bids: side(d.bids, "bids"),
    asks: side(d.asks, "asks"),
    timeMs: Number(int(d.timestamp, "timestamp") / 1_000_000n),
  };
}

export function parsePerpState(raw: unknown): [number, PerpState] {
  const p = obj(raw, "perp_product"),
    risk = obj(p.risk, "risk");
  return [
    num(p.product_id, "product_id"),
    {
      oracleX18: int(p.oracle_price_x18, "oracle_price_x18"),
      longWeightMaintX18: int(risk.long_weight_maintenance_x18, "long_weight_maintenance_x18"),
      shortWeightMaintX18: int(risk.short_weight_maintenance_x18, "short_weight_maintenance_x18"),
    },
  ];
}

export interface SubaccountInfo {
  exists: boolean;
  equityX18: bigint;
  maintHealthX18: bigint;
  initHealthX18: bigint;
  positions: Account["positions"];
  spotX18: Map<number, bigint>;
}

export function parseSubaccount(raw: unknown): SubaccountInfo {
  const d = obj(raw, "subaccount_info");
  const h = arr(d.healths, "healths").map((x) => int(obj(x, "health").health, "health"));
  if (h.length !== 3) throw new Error("Nado: expected 3 healths");
  const bal = (v: unknown) =>
    arr(v, "balances").map((x) => {
      const o = obj(x, "balance");
      return [num(o.product_id, "product_id"), obj(o.balance, "balance")] as const;
    });
  return {
    exists: d.exists === true,
    initHealthX18: h[0]!,
    maintHealthX18: h[1]!,
    equityX18: h[2]!,
    positions: bal(d.perp_balances)
      .map(([productId, b]) => ({
        productId,
        amountX18: int(b.amount, "amount"),
        vQuoteX18: int(b.v_quote_balance, "v_quote_balance"),
      }))
      .filter((p) => p.amountX18 !== 0n || p.vQuoteX18 !== 0n),
    spotX18: new Map(bal(d.spot_balances).map(([id, b]) => [id, int(b.amount, "amount")])),
  };
}

const parseOrder = (raw: unknown): OrderRow => {
  const o = obj(raw, "order"),
    appendix = int(o.appendix, "appendix");
  return {
    digest: str(o.digest, "digest").toLowerCase(),
    productId: num(o.product_id, "product_id"),
    amountX18: int(o.unfilled_amount, "unfilled_amount"),
    priceX18: int(o.price_x18, "price_x18"),
    reduceOnly: ((appendix >> 11n) & 1n) === 1n,
    resting: true,
    refX18: null,
    nonce: int(o.nonce, "nonce"),
  };
};

export function parseMatches(raw: unknown): Match[] {
  const d = obj(raw, "matches");
  const txs = new Map<string, { time: number; product: number | null; senders: string[] }>();
  for (const t of arr(d.txs, "txs")) {
    const o = obj(t, "tx"),
      body = obj(Object.values(obj(o.tx, "tx.tx"))[0], "tx body");
    const senders = ["taker", "maker"].flatMap((k) => {
      const side = body[k] as Json | undefined,
        order = side?.order as Json | undefined;
      return typeof order?.sender === "string" ? [order.sender.toLowerCase()] : [];
    });
    txs.set(str(o.submission_idx, "submission_idx"), {
      time: Number(int(o.timestamp, "timestamp")),
      product: typeof body.product_id === "number" ? body.product_id : null,
      senders,
    });
  }
  return arr(d.matches, "matches").map((x) => {
    const m = obj(x, "match"),
      idx = str(m.submission_idx, "submission_idx"),
      tx = txs.get(idx);
    if (!tx) throw new Error("Nado: match without transaction");
    const sender = str(obj(m.order, "order").sender, "sender").toLowerCase();
    const base = obj(obj(m.post_balance, "post_balance").base, "base"),
      perp = (base.perp ?? base.spot ?? null) as Json | null;
    const productId = tx.product ?? (perp ? num(perp.product_id, "product_id") : NaN);
    if (!Number.isInteger(productId)) throw new Error("Nado: match without product");
    const others = tx.senders.filter((s) => s !== sender);
    // A subaccount matched with itself still counts as a known counterparty.
    const counterparty = others[0] ?? (tx.senders.length === 2 ? sender : null);
    return {
      submissionIdx: BigInt(idx),
      timeSec: tx.time,
      digest: str(m.digest, "digest").toLowerCase(),
      productId,
      sender,
      counterparty,
      baseX18: int(m.base_filled, "base_filled"),
      quoteX18: int(m.quote_filled, "quote_filled"),
      feeX18: int(m.fee, "fee"),
      builderFeeX18: int(m.builder_fee ?? "0", "builder_fee"),
      isTaker: m.is_taker === true,
      isolated: m.isolated === true,
    };
  });
}

/**
 * Who a request is made for. Nado counts all of them against one IP, so each kind has a share it cannot
 * leave, and what strangers may cause (`public`, and `trader`: anyone can create a vault) never touches the
 * keeper's part.
 */
export type Lane = "keeper" | "trader" | "public" | "warm";
const lanes = new AsyncLocalStorage<{ lane: Lane; key: string }>();
export const inLane = <T>(lane: Lane, f: () => T, key = ""): T => lanes.run({ lane, key }, f);
export const currentLane = (): Lane => lanes.getStore()?.lane ?? "keeper";

/**
 * Weight per minute and per 10 seconds. The three together, with what may be on its way, stay below Nado's
 * 2400 and 400.
 */
export const LANES: Record<Exclude<Lane, "warm">, readonly [perMinute: number, per10s: number]> = {
  keeper: [1200, 200],
  trader: [640, 110],
  public: [420, 70],
};

/**
 * Keeping traders' vaults warm saves their orders the reads, so it is paid from the traders' share and stops
 * while orders need that themselves.
 */
export const WARM = [380, 60] as const;
const WARM_POOL = 0.85;
/** One vault's share of the trader lane: enough for `ordersPerMinute` intents. */
const PER_VAULT = 300;
/** Assumed for a request that was let in and is not counted yet. */
const TYPICAL = 12;

/**
 * Nado allows 2400 weight a minute and 400 per 10 seconds per IP. Background work waits for room and leaves
 * a third free, so traders' orders and cancels are not starved by housekeeping; its own share it always has.
 */
export class WeightBudget {
  private log: { at: number; w: number; lane: Lane; key: string }[] = [];
  private readonly entered = { trader: 0, public: 0 };
  private readonly perMinute: number;
  private readonly per10s: number;

  constructor(perMinute = 2400, per10s = 400) {
    this.perMinute = perMinute;
    this.per10s = per10s;
  }

  spend(w: number, now = Date.now()): void {
    this.log.push({ at: now, w, lane: currentLane(), key: lanes.getStore()?.key ?? "" });
  }

  used(ms: number, now = Date.now(), lane?: Lane, key?: string): number {
    while (this.log[0] && now - this.log[0].at >= 60_000) this.log.shift();
    return this.log.reduce(
      (t, x) =>
        now - x.at < ms && (!lane || x.lane === lane) && (key === undefined || x.key === key) ? t + x.w : t,
      0,
    );
  }

  private inLane = (ms: number, now: number, lane: Lane): number =>
    this.used(ms, now, lane) + (lane === "trader" ? this.used(ms, now, "warm") : 0);

  private inShare = (lane: Exclude<Lane, "warm">, now: number, extra = 0): boolean =>
    this.inLane(60_000, now, lane) + extra < LANES[lane][0] &&
    this.inLane(10_000, now, lane) + extra < LANES[lane][1];

  /** Room for `w` more of keeping warm. */
  warm = (w: number, now = Date.now()): boolean =>
    this.used(60_000, now, "warm") + w <= WARM[0] &&
    this.used(10_000, now, "warm") + w <= WARM[1] &&
    this.inLane(60_000, now, "trader") + w <= LANES.trader[0] * WARM_POOL &&
    this.inLane(10_000, now, "trader") + w <= LANES.trader[1] * WARM_POOL;

  hasRoom = (now = Date.now()): boolean =>
    this.inShare("keeper", now) ||
    (this.used(60_000, now) < this.perMinute * 0.66 && this.used(10_000, now) < this.per10s * 0.66);

  /**
   * Lets a trader's or a visitor's request in, or returns null when that share is used up. Call the result
   * when the request is done.
   */
  enter(lane: "trader" | "public", key = "", now = Date.now()): (() => void) | null {
    if (
      !this.inShare(lane, now, (this.entered[lane] + 1) * TYPICAL) ||
      (lane === "trader" && this.used(60_000, now, lane, key) >= PER_VAULT)
    )
      return null;
    this.entered[lane]++;
    let done = false;
    return () => {
      if (!done) {
        done = true;
        this.entered[lane]--;
      }
    };
  }

  async room(maxWaitMs = 30_000): Promise<void> {
    for (const end = Date.now() + maxWaitMs; !this.hasRoom() && Date.now() < end; )
      await new Promise((r) => setTimeout(r, 250));
  }
}

const WEIGHT: Record<string, number> = {
  status: 1,
  contracts: 1,
  nonces: 2,
  market_liquidity: 1,
  all_products: 5,
  subaccount_info: 2,
  max_withdrawable: 5,
  isolated_positions: 10,
  linked_signer: 5,
  order_signers: 5,
};

/** Nearly every answer comes within half a second. */
const SLOW_MS = 800;
/** Accounts of one wallet that are looked at; each costs 5 weight. */
const MAX_ACCOUNTS = 8;

export interface NadoClientOptions {
  gateway: string;
  archive: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  canExecute: boolean;
}

export class NadoClient {
  readonly canExecute: boolean;
  readonly budget = new WeightBudget();
  private readonly gateway: string;
  private readonly archive: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(o: NadoClientOptions) {
    this.gateway = o.gateway.replace(/\/$/, "");
    this.archive = o.archive.replace(/\/$/, "");
    this.timeoutMs = o.timeoutMs ?? 5000;
    this.fetchFn = o.fetch ?? keepAliveFetch;
    this.canExecute = o.canExecute;
  }

  private async http(url: string, body?: unknown, timeoutMs = this.timeoutMs): Promise<unknown> {
    let res: Response;
    try {
      const init: RequestInit = { signal: AbortSignal.timeout(timeoutMs), redirect: "error" };
      if (body !== undefined) {
        init.method = "POST";
        init.headers = { "content-type": "application/json" };
        init.body = JSON.stringify(body);
      }
      res = await this.fetchFn(url, init);
    } catch (e) {
      throw new NadoError(`Nado unreachable: ${(e as Error).message}`, null, false);
    }
    const text = await res.text().catch(() => "");
    try {
      return JSON.parse(text);
    } catch {
      throw new NadoError(
        `Nado HTTP ${res.status}: ${text.slice(0, 200)}`,
        res.status === 429 ? 1000 : null,
        false,
      );
    }
  }

  /**
   * A question, never an instruction. A few in a hundred hang for seconds; where a trader is waiting it is
   * then asked a second time, and the first answer counts.
   */
  private read(url: string, body: unknown, weight: number, timeoutMs?: number): Promise<unknown> {
    this.budget.spend(weight);
    const first = this.http(url, body, timeoutMs),
      lane = currentLane();
    if (lane !== "trader" && lane !== "warm") return first;
    return new Promise((done, failed) => {
      let open = 1;
      const good = (v: unknown): void => {
          clearTimeout(timer);
          done(v);
        },
        bad = (e: unknown): void => {
          if (--open === 0) {
            clearTimeout(timer);
            failed(e as Error);
          }
        };
      const timer = setTimeout(() => {
        if (!this.budget.warm(weight)) return;
        this.budget.spend(weight);
        open++;
        this.http(url, body).then(good, bad);
      }, SLOW_MS);
      first.then(good, bad);
    });
  }

  async query(body: Json): Promise<unknown> {
    const d = obj(
      await this.read(
        `${this.gateway}/v1/query`,
        body,
        body.type === "orders" ? 2 * (body.product_ids as number[]).length : (WEIGHT[String(body.type)] ?? 5),
      ),
      "response",
    );
    if (d.status !== "success")
      throw new NadoError(
        String(d.error ?? "query failed"),
        typeof d.error_code === "number" ? d.error_code : null,
        true,
      );
    return d.data;
  }

  private async archiveQuery(body: Json, weight = 2, timeoutMs?: number): Promise<Json> {
    const d = obj(await this.read(`${this.archive}/v1`, body, weight, timeoutMs), "archive response");
    if (d.error !== undefined)
      throw new NadoError(String(d.error), typeof d.error_code === "number" ? d.error_code : null, true);
    return d;
  }

  status = async (): Promise<string> => str(await this.query({ type: "status" }), "status");

  contracts = async (): Promise<{ chainId: number; endpoint: Address }> => {
    const d = obj(await this.query({ type: "contracts" }), "contracts");
    return {
      chainId: Number(int(d.chain_id, "chain_id")),
      endpoint: str(d.endpoint_addr, "endpoint_addr").toLowerCase() as Address,
    };
  };

  symbols = async (): Promise<MarketStatic[]> => parseSymbols(await this.http(`${this.archive}/v2/symbols`));

  perpStates = async (): Promise<Map<number, PerpState>> =>
    new Map(
      each(
        arr(obj(await this.query({ type: "all_products" }), "all_products").perp_products, "perp_products"),
        "perp product",
        parsePerpState,
      ),
    );

  /** Oracle prices of the spot markets; the shape is the same. */
  spotStates = async (): Promise<Map<number, PerpState>> =>
    new Map(
      each(
        arr(obj(await this.query({ type: "all_products" }), "all_products").spot_products, "spot_products"),
        "spot product",
        parsePerpState,
      ),
    );

  book = async (productId: number, depth = 100): Promise<Book> =>
    parseBook(await this.query({ type: "market_liquidity", product_id: productId, depth }));

  timedBook = async (productId: number, depth = 100): Promise<{ book: Book; ns: bigint }> => {
    const raw = await this.query({ type: "market_liquidity", product_id: productId, depth });
    return { book: parseBook(raw), ns: bookTime(raw) };
  };

  /** Volume, open interest (converted to one side) and the 24h funding rate. */
  stats = async (): Promise<Map<number, Stats>> =>
    new Map(
      each(
        Object.values(obj(await this.http(`${this.archive}/v2/contracts`), "contracts")),
        "contract",
        (x) => {
          const c = obj(x, "contract");
          return [
            num(c.product_id, "product_id"),
            {
              volume24hX18: fromNumber(num(c.quote_volume, "quote_volume")),
              openInterestX18: fromNumber(num(c.open_interest_usd, "open_interest_usd")) / 2n,
              fundingRate24h: num(c.funding_rate, "funding_rate"),
            },
          ] as const;
        },
      ),
    );

  /**
   * Everything traded so far in each market, now and at the end (UTC) of each of the last `count` days, 30 at
   * most. One request for all markets; it takes some seconds.
   */
  volumeTotals = async (
    ids: number[],
    count: number,
  ): Promise<{ time: number; volume: Map<number, bigint> }[]> =>
    arr(
      (
        await this.archiveQuery(
          { market_snapshots: { interval: { count, granularity: 86_400 }, product_ids: ids } },
          Math.max(2, Math.ceil((count * ids.length) / 100)),
          20_000,
        )
      ).snapshots,
      "snapshots",
    ).map((x) => {
      const s = obj(x, "snapshot");
      return {
        time: num(s.timestamp, "timestamp"),
        volume: new Map(
          Object.entries(obj(s.cumulative_volumes, "cumulative_volumes")).map(([id, v]) => [
            Number(id),
            int(v, "cumulative volume"),
          ]),
        ),
      };
    });

  /**
   * `cached`: the same prices with the same times from a cache Nado renews every 100 ms. It has an allowance
   * of its own, far larger, so it is not counted here.
   */
  oracle = async (
    ids: number[],
    cached = false,
  ): Promise<Map<number, { priceX18: bigint; timeMs: number }>> =>
    new Map(
      each(
        arr(
          (
            await this.archiveQuery(
              { [cached ? "cached_oracle_prices" : "oracle_price"]: { product_ids: ids } },
              cached ? 0 : 2,
            )
          ).prices,
          "prices",
        ),
        "oracle price",
        (x) => {
          const p = obj(x, "price");
          return [
            num(p.product_id, "product_id"),
            {
              priceX18: int(p.oracle_price_x18, "oracle_price_x18"),
              timeMs: Number(int(p.update_time, "update_time")) * 1000,
            },
          ] as const;
        },
      ),
    );

  /** What this account pays per trade, by product. Negative: it is paid. */
  feeRates = async (sender: Hex): Promise<{ taker: bigint[]; maker: bigint[]; tier: number | null }> => {
    const d = obj(await this.query({ type: "fee_rates", sender }), "fee_rates"),
      list = (k: string): bigint[] => arr(d[k], k).map((x) => int(x, k));
    return {
      taker: list("taker_fee_rates_x18"),
      maker: list("maker_fee_rates_x18"),
      tier: typeof d.fee_tier === "number" ? d.fee_tier : null,
    };
  };

  /** Funding as it was booked, newest first. Positive: received. `maxIdx` is exclusive. */
  fundingPayments = async (
    subaccount: Hex,
    productIds: number[],
    limit: number,
    maxIdx?: bigint,
  ): Promise<{ productId: number; idx: bigint; time: number; amountX18: bigint }[]> =>
    arr(
      (
        await this.archiveQuery(
          {
            interest_and_funding: {
              subaccount,
              product_ids: productIds,
              limit,
              ...(maxIdx !== undefined && { max_idx: maxIdx.toString() }),
            },
          },
          5,
        )
      ).funding_payments,
      "funding_payments",
    )
      .map((x) => obj(x, "payment"))
      .filter((p) => p.isolated !== true)
      .map((p) => ({
        productId: num(p.product_id, "product_id"),
        idx: int(p.idx, "idx"),
        time: Number(int(p.timestamp, "timestamp")),
        amountX18: int(p.amount, "amount"),
      }));

  /**
   * USDT0 withdrawn from an account, newest first, as the exchange booked it: a second after the request was
   * mined. The chain shows the same withdrawal only with one of Nado's next batches, up to 40 minutes later.
   */
  withdrawals = async (subaccount: Hex, limit: number): Promise<{ timeSec: number; amountX18: bigint }[]> => {
    const d = await this.archiveQuery(
      { events: { subaccounts: [subaccount], event_types: ["withdraw_collateral"], limit: { raw: limit } } },
      2 + limit / 10,
    );
    const at = new Map(
      arr(d.txs, "txs").map((x) => {
        const t = obj(x, "tx");
        return [String(t.submission_idx), Number(int(t.timestamp, "timestamp"))] as const;
      }),
    );
    const amount = (e: Json, k: string): bigint => int(obj(obj(obj(e[k], k).spot, k).balance, k).amount, k);
    return arr(d.events, "events")
      .map((x) => obj(x, "event"))
      .filter(
        (e) =>
          e.event_type === "withdraw_collateral" && e.product_id === 0 && at.has(String(e.submission_idx)),
      )
      .map((e) => ({
        timeSec: at.get(String(e.submission_idx))!,
        amountX18: amount(e, "pre_balance") - amount(e, "post_balance"),
      }));
  };

  subaccount = async (subaccount: Hex): Promise<SubaccountInfo> =>
    parseSubaccount(await this.query({ type: "subaccount_info", subaccount }));

  withdrawable = async (sender: Hex): Promise<bigint> =>
    pos(
      int(
        obj(
          await this.query({ type: "max_withdrawable", product_id: 0, sender, spot_leverage: "false" }),
          "max_withdrawable",
        ).max_withdrawable,
        "max_withdrawable",
      ),
    );

  hasIsolated = async (subaccount: Hex): Promise<boolean> =>
    arr(
      obj(await this.query({ type: "isolated_positions", subaccount }), "isolated").isolated_positions,
      "isolated_positions",
    ).length > 0;

  openOrders = async (sender: Hex, productIds: number[]): Promise<OrderRow[]> =>
    productIds.length === 0
      ? []
      : arr(
          obj(await this.query({ type: "orders", sender, product_ids: productIds }), "orders").product_orders,
          "product_orders",
        ).flatMap((x) => arr(obj(x, "product_orders").orders, "orders").map(parseOrder));

  linkedSigner = async (subaccount: Hex): Promise<Address> =>
    str(
      obj(await this.query({ type: "linked_signer", subaccount }), "linked_signer").linked_signer,
      "linked_signer",
    ).toLowerCase() as Address;

  orderSigners = async (subaccount: Hex): Promise<Address[]> =>
    arr(
      obj(await this.query({ type: "order_signers", subaccount }), "order_signers").order_signers,
      "order_signers",
    ).map((x) => str(x, "order_signer").toLowerCase() as Address);

  txNonce = async (address: Address): Promise<bigint> =>
    int(obj(await this.query({ type: "nonces", address }), "nonces").tx_nonce, "tx_nonce");

  /** `maxIdx` is inclusive. The archive silently ignores parameters it does not know, so the name matters. */
  matches = async (f: {
    subaccounts?: Hex[];
    productIds?: number[];
    limit: number;
    maxIdx?: bigint;
  }): Promise<Match[]> =>
    parseMatches(
      await this.archiveQuery(
        {
          matches: {
            ...(f.subaccounts && { subaccounts: f.subaccounts }),
            ...(f.productIds && { product_ids: f.productIds }),
            limit: f.limit,
            ...(f.maxIdx !== undefined && { idx: f.maxIdx.toString() }),
          },
        },
        2 + (f.limit * (f.subaccounts?.length ?? 1)) / 10,
      ),
    );

  /**
   * Time of the newest match of the whole exchange that the archive knows, ms. Matches are indexed in order,
   * so a fill older than this that the archive does not list did not happen. Null when it lists none: then
   * absence proves nothing.
   */
  indexedTo = async (): Promise<number | null> => {
    const t = (await this.matches({ limit: 1 }))[0]?.timeSec;
    return t === undefined ? null : t * 1000;
  };

  /** Filled base per digest. The archive only lists orders that traded at all. */
  filledByDigest = async (digests: Hex[]): Promise<Map<string, bigint>> =>
    new Map(
      arr((await this.archiveQuery({ orders: { digests } })).orders, "orders").map((x) => {
        const o = obj(x, "order");
        return [str(o.digest, "digest").toLowerCase(), int(o.base_filled, "base_filled")] as const;
      }),
    );

  /**
   * Everything the wallet has traded, over all its cross-margin accounts: a loss hidden in a second account
   * counts. Isolated ones are part of their parent already. A vault of ours is an account of the vault's own
   * address and never shows up here.
   */
  async tradingHistory(wallet: Address): Promise<TradingHistory> {
    const cross = new Map<string, string>();
    let start = 0n;
    for (let page = 0; ; page++) {
      const list = arr(
        (await this.archiveQuery({ subaccounts: { address: wallet, start: start.toString(), limit: 500 } }))
          .subaccounts,
        "subaccounts",
      ).map((v) => obj(v, "subaccount"));
      for (const a of list) {
        const sub = str(a.subaccount, "subaccount").toLowerCase(),
          id = int(a.id, "id");
        if (!sub.startsWith(wallet) || !/^0x[0-9a-f]{64}$/.test(sub))
          throw new Error("Nado: account of another wallet");
        if (a.isolated !== true) cross.set(sub, str(a.subaccount_name, "subaccount_name"));
        if (id >= start) start = id + 1n;
      }
      if (cross.size > MAX_ACCOUNTS || (list.length === 500 && page === 3))
        return { ...NO_ACCOUNT, hasAccount: true, tooManyAccounts: true, accounts: cross.size };
      if (list.length < 500) break;
    }
    const end = Math.floor(Date.now() / 1000),
      midnight = end - (end % 86_400),
      out = [],
      days: number[] = [];
    for (const [sub, name] of cross) {
      const series = parseHistory(
        await this.archiveQuery({ portfolio_history: { subaccount: sub, start_time: 1, end_time: end } }, 5),
      );
      out.push({ name, series });
      // Nado gives at most 500 days at once; the latest ones are enough.
      if (hasGaps(series))
        days.push(
          ...parseCalendar(
            await this.archiveQuery(
              {
                portfolio_calendar: {
                  subaccount: sub,
                  start_time: Math.max(
                    midnight - 498 * 86_400,
                    series.time[0]! - (series.time[0]! % 86_400) - 7 * 86_400,
                  ),
                  end_time: midnight,
                },
              },
              5,
            ),
          ),
        );
    }
    return summarise(out, days);
  }

  private async execute(body: Json): Promise<unknown> {
    if (!this.canExecute) throw new Error("DRY_RUN: refusing to send a signed request to Nado");
    const d = obj(await this.http(`${this.gateway}/v1/execute`, body), "response");
    if (d.status !== "success")
      throw new NadoError(
        String(d.error ?? "execute failed"),
        typeof d.error_code === "number" ? d.error_code : null,
        true,
      );
    return d.data;
  }

  /** `ownOnly`, for spot: Nado refuses the order if it would borrow anything. */
  placeOrder = (productId: number, o: NadoOrder, signature: Hex, ownOnly = false): Promise<unknown> =>
    this.execute({
      place_order: {
        product_id: productId,
        order: {
          sender: o.sender,
          priceX18: o.priceX18.toString(),
          amount: o.amount.toString(),
          expiration: o.expiration.toString(),
          nonce: o.nonce.toString(),
          appendix: o.appendix.toString(),
        },
        signature,
        ...(ownOnly && { spot_leverage: false }),
      },
    });

  /** Both in one step, and only if the old order still has exactly `unfilled` left. */
  cancelAndPlace = (
    cancel: { sender: Hex; productIds: number[]; digests: Hex[]; nonce: bigint },
    cancelSignature: Hex,
    productId: number,
    o: NadoOrder,
    signature: Hex,
    unfilled: bigint,
  ): Promise<unknown> =>
    this.execute({
      cancel_and_place: {
        cancel_tx: { ...cancel, nonce: cancel.nonce.toString() },
        cancel_signature: cancelSignature,
        required_unfilled_amount: unfilled.toString(),
        place_order: {
          product_id: productId,
          order: {
            sender: o.sender,
            priceX18: o.priceX18.toString(),
            amount: o.amount.toString(),
            expiration: o.expiration.toString(),
            nonce: o.nonce.toString(),
            appendix: o.appendix.toString(),
          },
          signature,
        },
      },
    });

  /**
   * What was cancelled and how much of it had not traded. Empty when the answer cannot be read: then nothing
   * is concluded from it.
   */
  private cancelled = async (p: Promise<unknown>): Promise<Map<string, bigint>> => {
    const d = await p;
    try {
      return new Map(
        arr(obj(d, "cancelled").cancelled_orders, "cancelled_orders").map((x) => {
          const o = obj(x, "order");
          return [str(o.digest, "digest").toLowerCase(), int(o.unfilled_amount, "unfilled_amount")];
        }),
      );
    } catch {
      return new Map();
    }
  };

  cancelOrders = (
    tx: { sender: Hex; productIds: number[]; digests: Hex[]; nonce: bigint },
    signature: Hex,
  ): Promise<Map<string, bigint>> =>
    this.cancelled(this.execute({ cancel_orders: { tx: { ...tx, nonce: tx.nonce.toString() }, signature } }));

  cancelProductOrders = (
    tx: { sender: Hex; productIds: number[]; nonce: bigint },
    signature: Hex,
  ): Promise<Map<string, bigint>> =>
    this.cancelled(
      this.execute({ cancel_product_orders: { tx: { ...tx, nonce: tx.nonce.toString() }, signature } }),
    );

  addOrderSigner = (tx: { sender: Hex; signer: Hex; nonce: bigint }, signature: Hex): Promise<unknown> =>
    this.execute({ add_order_signer: { tx: { ...tx, nonce: tx.nonce.toString() }, signature } });
}
