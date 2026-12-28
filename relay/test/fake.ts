/**
 * An in-memory Nado (real wire format, real signature checks) and an in-memory chain, for running the whole
 * relay offline.
 */
import { recoverTypedDataAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  UnreadableVault,
  type Chain,
  type Holding,
  type KeeperCall,
  type VaultSnapshot,
} from "../src/chain.ts";
import { loadConfig, MAINNET_PHRASE } from "../src/config.ts";
import { Db } from "../src/db.ts";
import { Indexer } from "../src/indexer.ts";
import { Keeper } from "../src/keeper.ts";
import { KeyRing } from "../src/keys.ts";
import { MarketData } from "../src/market.ts";
import { orderIntentData, type OrderIntent } from "../src/messages.ts";
import { NadoClient } from "../src/nado/client.ts";
import { orderDigest, orderTypedData, subaccountOf } from "../src/nado/sign.ts";
import { PublicApis } from "../src/public-apis.ts";
import { Service } from "../src/service.ts";
import { Sessions } from "../src/sessions.ts";
import { Traders, type Guard } from "../src/traders.ts";
import { Standing } from "../src/standing.ts";
import { Triggers } from "../src/triggers.ts";
import { Live } from "../src/live.ts";
import { Feed } from "../src/feed.ts";
import { NadoStream, type Socket } from "../src/nado/stream.ts";
import { messageData, SESSION_SCOPE, type Messages } from "../src/messages.ts";
import { Api } from "../src/http.ts";
import { abs, mul } from "../src/units.ts";
import { x } from "./helpers.ts";

export const ENDPOINT = "0x05ec92d78ed421f3d3ada77ffde167106565974e",
  FACTORY = "0x1111111111111111111111111111111111111111",
  VAULT = "0x4444444444444444444444444444444444444444" as Address;

/** Contract scale: 1 USDT0 per share. */
export const PRICE1 = 10n ** 24n;
export const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const s = (v: bigint) => v.toString();
const pastSub = (wallet: string, i: number): string => wallet + (i + 1).toString(16).padStart(24, "0");

interface Resting {
  product_id: number;
  sender: string;
  price_x18: string;
  amount: string;
  expiration: string;
  nonce: string;
  unfilled_amount: string;
  digest: string;
  placed_at: number;
  appendix: string;
  order_type: string;
}

/** Lets every question through, as if the caller had all the quota in the world. */
export const free: Guard = (_, f) => f();

/** One of a wallet's accounts in the archive: a point per day, `[value, total pnl, perp pnl, volume]`. */
export interface PastAccount {
  name: string;
  isolated?: boolean;
  /** The archive only has every seventh point. */
  weekly?: boolean;
  days: [number, number, number, number][];
}

/** A trader who meets the default rules: 90 days, $5,000 earned, $900,000 traded. */
export const goodPast = (): PastAccount[] => [
  {
    name: "default",
    days: Array.from({ length: 91 }, (_, i) => [10_000 + i * 50, i * 55.5, i * 55.5, i * 10_000]),
  },
];

/** A second market and the vault's position in it. `size`: base units on each level of its book. */
export interface Other {
  symbol: string;
  oracle: bigint;
  spreadBps: number;
  size: bigint;
  volume: number;
  oi: number;
  position: bigint;
  vQuote: bigint;
  status: string;
  /** A spot market: `position` is then the balance. */
  spot?: boolean;
}

export const other = (o: Partial<Other> = {}): Other => ({
  symbol: "TINY-PERP",
  oracle: x(10),
  spreadBps: 4,
  size: x(100),
  volume: 20_000,
  oi: 50_000,
  position: 0n,
  vQuote: 0n,
  status: "live",
  ...o,
});

/** X's public oembed endpoint and Ethos, as they answered when looked at. */
export class FakeWeb {
  tweets = new Map<string, { author: string; text: string }>();
  users = new Map<string, { score: number; id: string | null; avatar?: string }>();
  images = new Map<string, () => Response>();
  calls: string[] = [];
  xDown = false;
  ethosDown = false;
  raw: ((url: string) => Response | null) | null = null;
  private last = 1000n;

  /** Posts a tweet and returns its address. */
  post(author: string, text: string): string {
    const id = (++this.last).toString();
    this.tweets.set(id, { author, text });
    return `https://x.com/${author}/status/${id}`;
  }

  rename(from: string, to: string): void {
    for (const t of this.tweets.values()) if (t.author === from) t.author = to;
  }

  fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input),
      u = new URL(url);
    this.calls.push(url);
    if (init?.redirect !== "error") throw new Error("redirects must be refused");
    const own = this.raw?.(url);
    if (own) return own;
    if (u.origin === "https://publish.x.com" && u.pathname === "/oembed") {
      if (this.xDown) throw new Error("connect ETIMEDOUT");
      const id = /^https:\/\/x\.com\/i\/status\/(\d+)$/.exec(u.searchParams.get("url")!)![1]!,
        t = this.tweets.get(id);
      if (!t) return new Response("<html>not found</html>", { status: 404 });
      const esc = t.text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/\n/g, "<br>");
      return Response.json({
        url: `https://x.com/${t.author}/status/${id}`,
        author_name: "Some One",
        author_url: `https://x.com/${t.author}`,
        html: `<blockquote class="twitter-tweet" data-dnt="true"><p lang="en" dir="ltr">${esc}</p>&mdash; Some One (@${t.author}) <a href="https://x.com/${t.author}/status/${id}?ref_src=twsrc%5Etfw">March 21, 2026</a></blockquote>\n\n`,
        type: "rich",
      });
    }
    if (u.origin === "https://pbs.twimg.com")
      return this.images.get(url)?.() ?? new Response("", { status: 404 });
    const h =
      u.origin === "https://api.ethos.network"
        ? /^\/api\/v2\/user\/by\/x\/(\w+)$/.exec(u.pathname)?.[1]
        : undefined;
    if (!h) throw new Error(`fake web: unexpected ${url}`);
    if (this.ethosDown) return new Response("bad gateway", { status: 502 });
    const e = this.users.get(h.toLowerCase());
    return e
      ? Response.json({
          id: 1,
          username: h,
          score: e.score,
          avatarUrl: e.avatar,
          userkeys: e.id ? [`service:x.com:${e.id}`] : [],
        })
      : Response.json({ code: "NOT_FOUND", message: "User not found" }, { status: 404 });
  }) as typeof fetch;
}

export class FakeNado {
  /**
   * Volumes of the last whole days, yesterday's last; before them, and without an entry, every day is like
   * the last 24 hours. `young`: there was no market before them.
   */
  daily = new Map<number, number[]>();
  young = new Set<number>();
  /** What the archive knows about ordinary wallets. */
  past = new Map<string, PastAccount[]>();
  pastReads = 0;
  oracle = x(1000);
  spreadBps = 1;
  quote = x(20_000);
  position = 0n;
  vQuote = 0n;
  orders: Resting[] = [];
  matches: Record<string, unknown>[] = [];
  txs: Record<string, unknown>[] = [];
  background: { sender: string }[] = [];
  linked: Address = ZERO;
  signers: Address[] = [];
  exists = true;
  isolated = 0;
  withdrawableCap: bigint | null = null;
  idx = 100;
  executes: { kind: string; body: Record<string, unknown> }[] = [];
  /**
   * What happens to the next place_order: normal, lost before arriving, lost after being processed, or
   * refused.
   */
  next: "ok" | "lost" | "processed_no_answer" | "refuse" = "ok";
  down = false;
  counterparty = "0x9999999999999999999999999999999999999999";
  fillAtLimit = false;
  /** IOC orders trade only what the shown book has within their price. */
  realBook = false;
  /** The archive learns of trades this much later. */
  archiveLagMs = 0;
  archiveDown = false;
  clock = () => Date.now();
  others = new Map<number, Other>();
  rates = { taker: x(0.00035), maker: x(0.0001) };
  funding: { product_id: number; idx: string; timestamp: string; amount: string }[] = [];
  /** Product 2, or one of the others. */
  private market = (id: number): Other => this.others.get(id) ?? (this as unknown as Other);
  /** Withdrawals the exchange has booked, newest first; the chain may still not show them. */
  withdrawn: { time: number; before: bigint; after: bigint }[] = [];

  take(amount: bigint): void {
    const before = this.quote;
    this.quote -= amount;
    this.withdrawn.unshift({ time: Math.floor(this.clock() / 1000), before, after: this.quote });
  }

  readonly sub: Hex;

  constructor(vault: Address) {
    this.sub = subaccountOf(vault);
  }

  /** The event stream. `mute`: the connection is up but nothing arrives any more. */
  sockets: (Socket & { subs: string[] })[] = [];
  mute = false;
  lastBook = 0n;
  queries: string[] = [];
  /** Time a request takes, ms. */
  delay = 0;

  open = (): Socket => {
    const k: Socket & { subs: string[] } = {
      readyState: 0,
      subs: [],
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      close: () => {
        k.readyState = 3;
        this.sockets = this.sockets.filter((q) => q !== k);
      },
      send: (t) => {
        const m = JSON.parse(t) as {
          method: string;
          id: number;
          client_time?: string;
          stream?: { type: string };
        };
        if (m.method === "subscribe") k.subs.push(m.stream!.type);
        const a =
          m.method === "ping"
            ? { result: { method: "pong", client_time: m.client_time }, id: m.id }
            : { result: null, id: m.id };
        if (!this.mute) queueMicrotask(() => k.onmessage?.({ data: JSON.stringify(a) }));
      },
    };
    this.sockets.push(k);
    queueMicrotask(() => {
      k.readyState = 1;
      k.onopen?.();
    });
    return k;
  };

  say(e: Record<string, unknown>): void {
    if (!this.mute)
      for (const k of this.sockets)
        if (k.subs.includes(e.type as string)) k.onmessage?.({ data: JSON.stringify(e) });
  }

  /** A change of the book: by default nothing but the time moves on. */
  tellBook(over: Record<string, unknown> = {}): void {
    const t = BigInt(this.clock()) * 1_000_000n + 1n;
    this.say({
      type: "book_depth",
      product_id: 2,
      last_max_timestamp: s(this.lastBook),
      min_timestamp: s(t),
      max_timestamp: s(t),
      bids: this.levels(-1),
      asks: this.levels(1),
      ...over,
    });
    this.lastBook = t;
  }

  private all = (): Other[] => [this.market(2), ...this.others.values()];
  equity = (): bigint => this.all().reduce((t, m) => t + mul(m.position, m.oracle) + m.vQuote, this.quote);
  private perps = (): number[] => [2, ...[...this.others].filter(([, m]) => !m.spot).map(([id]) => id)];
  private spots = (): number[] => [...this.others].filter(([, m]) => m.spot).map(([id]) => id);
  /** Nado's minimum for spot orders; null: it takes any. */
  spotMinimum: bigint | null = null;

  private margin = (rate: bigint) =>
    this.all().reduce((t, m) => t + mul(mul(abs(m.position), m.oracle), rate), 0n);

  withdrawable = (): bigint => {
    const f = this.equity() - this.margin(x(0.06)),
      a = f < this.quote ? f : this.quote;
    return this.withdrawableCap !== null && this.withdrawableCap < a ? this.withdrawableCap : a;
  };

  /** A trade against the vault that the vault's order `digest` takes part in. */
  fill(digest: string, signed: bigint, price: bigint, product = 2): void {
    const fee = mul(mul(abs(signed), price), x(0.00035)),
      quote = -mul(signed, price) - fee,
      idx = s(BigInt(++this.idx));
    const m = this.market(product);
    m.position += signed;
    m.vQuote += quote;
    const now = s(BigInt(this.clock()) * 1_000_000n);
    this.say({
      type: "fill",
      timestamp: now,
      product_id: product,
      subaccount: this.sub,
      order_digest: digest,
      filled_qty: s(abs(signed)),
      remaining_qty: "0",
      original_qty: s(abs(signed)),
      price: s(price),
      is_taker: true,
      is_bid: signed > 0n,
      fee: s(fee),
      submission_idx: idx,
    });
    this.say({
      type: "position_change",
      timestamp: now,
      product_id: product,
      subaccount: this.sub,
      isolated: false,
      amount: s(m.position),
      v_quote_amount: s(m.vQuote),
      reason: "match_orders",
    });
    if (m.spot || m.position === 0n) {
      this.quote += m.vQuote;
      m.vQuote = 0n;
    }
    this.matches.unshift({
      digest,
      order: { sender: this.sub },
      base_filled: s(signed),
      quote_filled: s(quote),
      fee: s(fee),
      builder_fee: "0",
      submission_idx: idx,
      isolated: false,
      is_taker: true,
      post_balance: { base: { [m.spot ? "spot" : "perp"]: { product_id: product } }, quote: null },
    });
    this.txs.unshift({
      tx: {
        match_orders: {
          product_id: product,
          taker: { order: { sender: this.sub } },
          maker: { order: { sender: subaccountOf(this.counterparty as Address) } },
        },
      },
      submission_idx: idx,
      timestamp: s(BigInt(Math.floor(this.clock() / 1000))),
    });
  }

  levels(side: 1 | -1, id = 2): [string, string][] {
    const m = this.market(id);
    return [m.spreadBps, 5, 10, 20, 30].map((b) => {
      const p = m.oracle + (m.oracle * BigInt(side * b)) / 10_000n;
      return [s(p), s(m.size ?? x(200))];
    });
  }

  fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (this.down) throw new Error("connect ECONNREFUSED");
    const url = String(input),
      body = init?.body ? (JSON.parse(String(init.body)) as Record<string, never>) : null;
    this.queries.push(String(body?.type ?? Object.keys(body ?? {})[0] ?? url.split("/").at(-1)));
    if (this.delay) await new Promise((z) => setTimeout(z, this.delay));
    if (body?.cached_oracle_prices)
      (body as Record<string, unknown>).oracle_price = body.cached_oracle_prices;
    const r = await this.route(url, body);
    return new Response(JSON.stringify(r), { status: 200 });
  }) as typeof fetch;

  private async route(url: string, b: Record<string, any> | null): Promise<unknown> {
    const ok = (data: unknown) => ({ status: "success", data }),
      bad = (error: string, error_code: number) => ({ status: "failure", error, error_code });
    // they lapse by themselves
    this.orders = this.orders.filter((o) => Number(o.expiration) * 1000 > this.clock());
    if (url.includes("/archive") && this.archiveDown) throw new Error("archive: connect ECONNREFUSED");
    if (url.endsWith("/archive/v2/symbols"))
      return Object.fromEntries(
        [[2, { symbol: "BTC-PERP", status: "live" }] as const, ...this.others].map(([id, m]) => [
          m.symbol,
          {
            type: (m as Partial<Other>).spot ? "spot" : "perp",
            product_id: id,
            symbol: m.symbol,
            price_increment_x18: s(id === 2 ? x(0.01) : x(0.0001)),
            size_increment: s(x(0.001)),
            min_size: s(id === 2 ? x(100) : x(10)),
            taker_fee_rate_x18: s(x(0.00035)),
            trading_status: m.status,
            isolated_only: false,
            market_hours: null,
            price_feed: { oracle: { primary: "stork" } },
          },
        ]),
      );
    if (url.endsWith("/archive/v2/contracts"))
      return {
        b: { product_id: 2, quote_volume: 5e7, open_interest_usd: 1e7, funding_rate: 0.0001 },
        ...Object.fromEntries(
          [...this.others].map(([id, m]) => [
            String(id),
            { product_id: id, quote_volume: m.volume, open_interest_usd: m.oi * 2, funding_rate: 0 },
          ]),
        ),
      };
    if (url.endsWith("/archive/v1")) {
      if (b!.oracle_price)
        return {
          prices: [2, ...this.others.keys()].map((id) => ({
            product_id: id,
            oracle_price_x18: s(this.market(id).oracle),
            update_time: s(BigInt(Math.floor(this.clock() / 1000))),
          })),
        };
      if (b!.market_snapshots) {
        // running totals: now, and at the end of each day before
        const q = b!.market_snapshots,
          today = Math.floor(this.clock() / 86_400_000),
          n = q.interval.count as number;
        if (n > 30) throw new Error("Invalid interval");
        const total = (id: number, back: number): number => {
          const v = this.daily.get(id) ?? [],
            plain = id === 2 ? 5e7 : (this.others.get(id)?.volume ?? 0);
          let t = 1e12;
          for (let k = 40; k >= back; k--) t += v.at(-k) ?? plain;
          return t;
        };
        return {
          snapshots: Array.from({ length: n + 1 }, (_, k) => ({
            timestamp: k ? (today - k + 1) * 86_400 - 1 : Math.floor(this.clock() / 1000),
            cumulative_volumes: Object.fromEntries(
              (q.product_ids as number[])
                .filter(
                  (id) =>
                    !this.daily.get(id)?.length || k <= this.daily.get(id)!.length + 1 || !this.young.has(id),
                )
                .map((id) => [String(id), s(x(total(id, Math.max(1, k))))]),
            ),
          })),
        };
      }
      if (b!.events) {
        const l = this.withdrawn.slice(0, b!.events.limit.raw),
          side = (n: bigint) => ({ spot: { product_id: 0, balance: { amount: s(n) } } });
        return {
          events: l.map((w, i) => ({
            subaccount: this.sub,
            product_id: 0,
            submission_idx: String(1000 - i),
            event_type: "withdraw_collateral",
            isolated: false,
            pre_balance: side(w.before),
            post_balance: side(w.after),
          })),
          txs: l.map((w, i) => ({
            tx: "execute_slow_mode",
            submission_idx: String(1000 - i),
            timestamp: String(w.time),
          })),
        };
      }
      if (b!.interest_and_funding) {
        const q = b!.interest_and_funding;
        return {
          interest_payments: [],
          funding_payments: this.funding
            .filter(
              (f) =>
                q.product_ids.includes(f.product_id) &&
                (q.max_idx === undefined || BigInt(f.idx) < BigInt(q.max_idx)),
            )
            .slice(0, q.limit),
        };
      }
      if (b!.subaccounts) {
        const w = b!.subaccounts.address as string,
          start = Number(b!.subaccounts.start);
        if (this.archiveDown) throw new Error("down");
        return {
          subaccounts: (this.past.get(w) ?? [])
            .map((a, i) => ({
              id: String(i + 1),
              subaccount: pastSub(w, i),
              address: w,
              subaccount_name: a.name,
              created_at: "1",
              isolated: a.isolated ?? false,
            }))
            .filter((a) => Number(a.id) >= start)
            .slice(0, b!.subaccounts.limit),
        };
      }
      if (b!.portfolio_history) {
        this.pastReads++;
        const id = b!.portfolio_history.subaccount as string,
          a = this.past.get(id.slice(0, 42))?.find((_, i) => pastSub(id.slice(0, 42), i) === id),
          today = Math.floor(this.clock() / 86_400_000) * 86_400,
          n = a?.days.length ?? 0;
        const of = (f: (d: [number, number, number, number]) => number) =>
          (a?.days ?? [])
            .map((d, i) => [today - (n - 1 - i) * 86_400, String(f(d))])
            .filter((_, i) => !a!.weekly || (n - 1 - i) % 7 === 0);
        return {
          spot: {
            accountValueHistory: of(() => 0),
            pnlHistory: of((d) => d[1] - d[2]),
            volumeHistory: of(() => 0),
          },
          perp: {
            accountValueHistory: of((d) => d[0]),
            pnlHistory: of((d) => d[2]),
            volumeHistory: of((d) => d[3]),
          },
        };
      }
      if (b!.portfolio_calendar) {
        const q = b!.portfolio_calendar,
          id = q.subaccount as string,
          a = this.past.get(id.slice(0, 42))!.find((_, i) => pastSub(id.slice(0, 42), i) === id)!,
          today = Math.floor(this.clock() / 86_400_000) * 86_400,
          n = a.days.length;
        if (q.start_time % 86_400 || q.end_time % 86_400 || q.end_time - q.start_time > 500 * 86_400)
          throw new Error("Invalid interval");
        const days = a.days
          .flatMap((d, i) =>
            i
              ? [
                  {
                    date: String(today - (n - i) * 86_400),
                    pnl: "0",
                    volume: "0",
                    trade_count: d[3] > a.days[i - 1]![3] ? "3" : "0",
                    product_ids: [],
                  },
                ]
              : [],
          )
          .filter((d) => +d.date >= q.start_time && +d.date <= q.end_time);
        return { spot: days.map((d) => ({ ...d, trade_count: "0" })), perp: days };
      }
      const seen = Math.floor((this.clock() - this.archiveLagMs) / 1000),
        n = this.archiveLagMs ? this.txs.filter((t) => Number(t.timestamp) > seen).length : 0,
        matches = this.matches.slice(n),
        txs = this.txs.slice(n);
      if (b!.orders)
        return {
          orders: (b!.orders.digests as string[]).flatMap((d) => {
            const m = matches.filter((y) => y.digest === d);
            return m.length
              ? [{ digest: d, base_filled: s(m.reduce((t, y) => t + BigInt(y.base_filled as string), 0n)) }]
              : [];
          }),
        };
      if (b!.matches?.subaccounts) return { matches, txs };
      // The newest trade of the whole exchange, somebody else's: shows how far the archive has got.
      if (b!.matches && !b!.matches.product_ids) {
        const o = { sender: subaccountOf(ZERO) };
        return {
          matches: [
            {
              digest: "0x0",
              order: o,
              base_filled: "1",
              quote_filled: "-1",
              fee: "0",
              builder_fee: "0",
              submission_idx: "1",
              isolated: false,
              is_taker: true,
              post_balance: { base: { perp: { product_id: 2 } }, quote: null },
            },
          ],
          txs: [
            {
              tx: { match_orders: { product_id: 2, taker: { order: o }, maker: { order: o } } },
              submission_idx: "1",
              timestamp: s(BigInt(seen)),
            },
          ],
        };
      }
      if (b!.matches) return { matches: [], txs: [] };
    }
    if (url.endsWith("/v1/query"))
      switch (b!.type) {
        case "status":
          return ok("active");
        case "contracts":
          return ok({ chain_id: "57073", endpoint_addr: ENDPOINT });
        case "all_products": {
          const list = (ids: number[]) =>
            ids.map((id) => ({
              product_id: id,
              oracle_price_x18: s(this.market(id).oracle),
              risk: { long_weight_maintenance_x18: s(x(0.97)), short_weight_maintenance_x18: s(x(1.03)) },
            }));
          return ok({ perp_products: list(this.perps()), spot_products: list(this.spots()) });
        }
        case "fee_rates":
          return ok({
            taker_fee_rates_x18: Array.from({ length: 100 }, () => s(this.rates.taker)),
            maker_fee_rates_x18: Array.from({ length: 100 }, () => s(this.rates.maker)),
            fee_tier: 0,
          });
        case "market_liquidity":
          return ok({
            bids: this.levels(-1, b!.product_id),
            asks: this.levels(1, b!.product_id),
            timestamp: s(BigInt(this.clock()) * 1_000_000n),
          });
        case "subaccount_info": {
          const e = this.equity(),
            h = (v: bigint) => ({ assets: "0", liabilities: "0", health: s(v) });
          return ok({
            exists: this.exists,
            healths: [h(e - this.margin(x(0.06))), h(e - this.margin(x(0.03))), h(e)],
            spot_balances: [
              { product_id: 0, balance: { amount: s(this.quote) } },
              ...this.spots().map((id) => ({
                product_id: id,
                balance: { amount: s(this.market(id).position) },
              })),
            ],
            perp_balances: this.perps().map((id) => ({
              product_id: id,
              balance: { amount: s(this.market(id).position), v_quote_balance: s(this.market(id).vQuote) },
            })),
          });
        }
        case "max_withdrawable":
          return ok({ max_withdrawable: s(this.withdrawable()) });
        case "isolated_positions":
          return ok({ isolated_positions: Array(this.isolated).fill({}) });
        case "orders":
          return ok({
            sender: this.sub,
            product_orders: (b!.product_ids as number[]).map((id) => ({
              product_id: id,
              orders: this.orders.filter((o) => o.product_id === id),
            })),
          });
        case "linked_signer":
          return ok({ linked_signer: this.linked });
        case "order_signers":
          return ok({ order_signers: this.signers });
        case "nonces":
          return ok({ tx_nonce: "0", order_nonce: "1" });
      }
    if (url.endsWith("/v1/execute")) {
      const kind = Object.keys(b!)[0]!,
        q = b![kind];
      this.executes.push({ kind, body: q });
      if (kind === "place_order") {
        const mode = this.next;
        this.next = "ok";
        if (mode === "lost") throw new Error("socket hang up");
        if (mode === "refuse") return bad("Insufficient account health.", 2006);
        const o = q.order,
          m = {
            sender: o.sender,
            priceX18: BigInt(o.priceX18),
            amount: BigInt(o.amount),
            expiration: BigInt(o.expiration),
            nonce: BigInt(o.nonce),
            appendix: BigInt(o.appendix),
          };
        const signer = (
          await recoverTypedDataAddress({ ...orderTypedData(57073, q.product_id, m), signature: q.signature })
        ).toLowerCase() as Address;
        if (!this.signers.includes(signer) || o.sender !== this.sub)
          return bad("The provided signature does not match", 2028);
        const spot = this.others.get(q.product_id)?.spot;
        if (spot) {
          if (this.spotMinimum !== null && mul(abs(m.amount), m.priceX18) < this.spotMinimum)
            return bad("Order notional too small", 2094);
          if (q.spot_leverage === false && (m.amount > 0n || -m.amount > this.market(q.product_id).position))
            return bad("The order would borrow", 2017);
        } else if (q.spot_leverage !== undefined)
          return bad("Spot leverage cannot be applied to a non-spot product", 2019);
        const digest = orderDigest(57073, q.product_id, m),
          type = Number((m.appendix >> 9n) & 3n);
        if ((type === 1 || type === 2) && this.realBook) {
          const buy = m.amount > 0n,
            id = q.product_id as number;
          let left = abs(m.amount);
          for (const [p, q] of this.levels(buy ? 1 : -1, id)) {
            if (left === 0n || (buy ? BigInt(p) > m.priceX18 : BigInt(p) < m.priceX18)) break;
            const z = BigInt(q) < left ? BigInt(q) : left;
            this.fill(digest, buy ? z : -z, BigInt(p), id);
            left -= z;
          }
        } else if (type === 1 || type === 2)
          this.fill(
            digest,
            m.amount,
            this.fillAtLimit
              ? m.priceX18
              : this.market(q.product_id).oracle +
                  (this.market(q.product_id).oracle * (m.amount > 0n ? 1n : -1n)) / 10_000n,
            q.product_id,
          );
        else
          this.orders.push({
            product_id: q.product_id,
            sender: o.sender,
            price_x18: o.priceX18,
            amount: o.amount,
            expiration: o.expiration,
            nonce: o.nonce,
            unfilled_amount: o.amount,
            digest,
            placed_at: 0,
            appendix: o.appendix,
            order_type: "default",
          });
        if (mode === "processed_no_answer") throw new Error("socket hang up");
        return ok({ digest });
      }
      if (kind === "cancel_and_place") {
        const mode = this.next;
        this.next = "ok";
        if (mode === "lost") throw new Error("socket hang up");
        const old = this.orders.find((o) => q.cancel_tx.digests.includes(o.digest));
        if (!old) return bad("One or more orders could not be cancelled.", 2121);
        if (BigInt(old.unfilled_amount) !== BigInt(q.required_unfilled_amount))
          return bad("Unfilled amount does not match", 2124);
        this.orders = this.orders.filter((o) => o !== old);
        this.next = mode;
        this.executes.pop();
        this.executes.push({ kind, body: q });
        const n = this.executes.length,
          r = await this.route(url, { place_order: q.place_order });
        this.executes.length = n;
        return r;
      }
      if (kind === "cancel_orders") {
        const hit = this.orders.filter((o) => q.tx.digests.includes(o.digest));
        if (!hit.length) return bad("not found", 2020);
        this.orders = this.orders.filter((o) => !hit.includes(o));
        return ok({ cancelled_orders: hit });
      }
      if (kind === "cancel_product_orders") {
        const ids = q.tx.productIds as number[],
          hit = this.orders.filter((o) => !ids.length || ids.includes(o.product_id));
        this.orders = this.orders.filter((o) => !hit.includes(o));
        return ok({ cancelled_orders: hit });
      }
      if (kind === "add_order_signer") {
        this.signers.push(q.tx.signer.slice(0, 42));
        return ok(null);
      }
    }
    throw new Error(`fake Nado: unexpected ${url} ${JSON.stringify(b)}`);
  }
}

export class FakeChain implements Chain {
  ownerKey = privateKeyToAccount(generatePrivateKey());
  down = false;
  signerOnChain = true;
  /** Shares per account; unset means none. */
  shares = new Map<string, bigint>();
  balanceReads: string[][] = [];
  fee = 1_000_000n;
  keeperUsdt = 0n;
  allowance = 0n;
  retryRefusal: string | null = null;
  sent: KeeperCall[] = [];
  reverts = new Set<string>(["retryWithdrawal", "triggerDrawdownStop", "triggerAutoExit"]);
  snap: VaultSnapshot;
  onSend: (c: KeeperCall) => void = () => undefined;

  constructor(snap: VaultSnapshot) {
    this.snap = snap;
  }

  private up(): void {
    if (this.down) throw new Error("rpc down");
  }

  /** The vault's value cannot be computed. */
  unreadable = false;
  refusals = 0;
  /** What a second RPC says about a refused call. */
  agree: boolean | null = true;
  settleRefusal: string | null = null;

  snapshot = async () => {
    this.up();
    if (this.unreadable)
      throw new UnreadableVault(["nav"], { ...this.snap, nav: 0n, sharePrice: 0n, cap: 0n, remaining: 0n });
    return { ...this.snap };
  };

  refused = async () => {
    this.up();
    this.refusals++;
    if (this.agree === null) throw new Error("the RPCs do not agree");
    return this.agree;
  };

  owner = async () => {
    this.up();
    return this.ownerKey.address.toLowerCase() as Address;
  };

  isOrderSigner = async () => {
    this.up();
    return this.signerOnChain;
  };

  /** Same order of checks as the contract: its own conditions first, then the fee from the caller. */
  simulate = async (_: Address, c: KeeperCall): Promise<string | null> => {
    this.up();
    if (c.fn === "settle" && this.settleRefusal) return this.settleRefusal;
    if (c.fn === "retryWithdrawal" && this.retryRefusal) return this.retryRefusal;
    if (this.reverts.has(c.fn)) return "reverted";
    return c.fn === "retryWithdrawal" &&
      this.snap.cash < this.fee &&
      (this.allowance < this.fee || this.keeperUsdt < this.fee)
      ? "ERC20: transfer amount exceeds allowance"
      : null;
  };

  shareBalances = async (_: Address, accounts: Address[]): Promise<(bigint | null)[]> => {
    this.up();
    this.balanceReads.push(accounts);
    return accounts.map((a) => this.shares.get(a) ?? 0n);
  };

  /** What wallets have, per vault and account. */
  has = new Map<string, Holding | null>();
  holdingReads = 0;

  holdings = async (account: Address, vaults: Address[]) => {
    this.up();
    this.holdingReads++;
    return vaults.map((v) => {
      const h = this.has.get(`${v}:${account}`);
      return h === undefined ? { shares: 0n, pendingRedeemShares: 0n, pendingDepositAssets: 0n } : h;
    });
  };

  feeFunds = async () => {
    this.up();
    return { fee: this.fee, balance: this.keeperUsdt, allowance: this.allowance };
  };

  send = async (_: Address, c: KeeperCall) => {
    this.up();
    this.sent.push(c);
    this.onSend(c);
    if (c.fn === "approveFee") this.allowance = c.amount;
    if (c.fn === "retryWithdrawal" && this.snap.cash < this.fee) {
      this.allowance -= this.fee;
      this.keeperUsdt -= this.fee;
    }
    return `0x${"ab".repeat(32)}` as Hex;
  };

  verify = async () => {
    this.up();
    return false;
  };

  keeperInfo = async () => ({
    address: ZERO,
    authorised: true,
    balanceWei: 1n,
    quoteBalance: this.keeperUsdt,
    relaySigner: ZERO,
  });

  rpcHealth = async () => [{ url: "fake", ok: !this.down, latencyMs: 1, block: 1000, lastError: null }];
}

export function rig(
  o: {
    live?: boolean;
    dbPath?: string;
    status?: VaultSnapshot["status"];
    trader?: ReturnType<typeof privateKeyToAccount>;
    nado?: FakeNado;
    chain?: FakeChain;
    /** With warm state and Nado's stream. */
    warm?: boolean;
    env?: Record<string, string>;
  } = {},
) {
  const live = o.live ?? true;
  const cfg = loadConfig({
    RELAY_MASTER_SECRET: "3f".repeat(16) + "a1".repeat(16),
    FACTORY_ADDRESS: FACTORY,
    FACTORY_DEPLOY_BLOCK: "1",
    MIN_EPOCH_SEC: "0",
    ...(live && { DRY_RUN: "false", CONFIRM_MAINNET: MAINNET_PHRASE }),
    ...o.env,
  });
  const db = new Db(o.dbPath ?? ":memory:"),
    keys = new KeyRing(cfg.masterSecret),
    trader = o.trader ?? privateKeyToAccount(generatePrivateKey()),
    t = trader.address.toLowerCase() as Address;
  const tradingKey = keys.trading(57073, cfg.factory, t, 0).address.toLowerCase() as Address,
    setupKey = keys.setup(57073, cfg.factory, t, 0).address.toLowerCase() as Address;
  const nado = o.nado ?? new FakeNado(VAULT);
  if (!o.nado && o.status !== "Setup") nado.signers = [tradingKey];
  const chain =
    o.chain ??
    new FakeChain({
      timeMs: 0,
      status: o.status ?? "Active",
      trader: t,
      tradingKey,
      maxDrawdownBps: 3000,
      maxLeverageX100: 300,
      allowedProducts: [2],
      subaccount: subaccountOf(VAULT),
      nav: 20_000n * 10n ** 6n,
      sharePrice: PRICE1,
      highWaterMark: PRICE1,
      cap: 20_000n * 10n ** 6n,
      remaining: 0n,
      pendingDepositAssets: 0n,
      pendingRedeemShares: 0n,
      inFlight: false,
      level: 1,
      queuedShares: 0n,
      currentEpoch: 1,
      cutoffSec: 0,
      cash: 0n,
      receivable: 0n,
      depositsPaused: false,
      feeBps: 1000,
      raise: null,
    });
  const client = new NadoClient({
    gateway: "http://nado/gateway",
    archive: "http://nado/archive",
    fetch: nado.fetch,
    canExecute: live,
  });
  let offset = 0;
  const now = () => Date.now() + offset,
    index = { stuck: false };
  const service = new Service({
    cfg,
    db,
    keys,
    nado: client,
    market: new MarketData(client, now, undefined, {
      line: { volumeX18: cfg.limits.smallVolumeX18, marginBps: cfg.limits.smallVolumeMarginBps },
      saved: { load: () => db.kv("volumes"), save: (v) => db.setKv("volumes", v) },
    }),
    chain,
    syncIndex: async () => undefined,
  });
  const indexer = new Indexer({
    db,
    nodes: [],
    factory: cfg.factory,
    levelManager: async () => ZERO,
    from: 1n,
    onVault: service.registerVault,
    extras: { boosts: cfg.boosts },
  });
  const web = new FakeWeb(),
    traders = new Traders(service, new PublicApis({ fetch: web.fetch, ethosClient: cfg.ethosClient, now }));
  const sessions = new Sessions(service),
    triggers = new Triggers(service),
    standing = new Standing(service),
    warm = o.warm ? new Live(service, new NadoStream("ws://nado", now, nado.open)) : null,
    feed = new Feed(service);
  const keeper = new Keeper(service, {
      sync: async () => {
        if (!index.stuck) db.setKv("indexed_time", String(Math.floor(now() / 1000)));
      },
    }),
    api = new Api(service, keeper, indexer, traders, feed);
  service.registerVault({ address: VAULT, trader: t, tradingKey, setupKey, block: 1, time: 1 });
  service.now = now;
  nado.clock = now;
  // The vault's trader has already proved an account and has a past.
  if (!db.xLink(t)) {
    nado.past.set(t, goodPast());
    const url = web.post("the_trader", "linked");
    db.saveXLink(
      {
        trader: t,
        handle: "the_trader",
        handleKey: "the_trader",
        xId: null,
        tweetId: url.split("/").at(-1)!,
        verifiedMs: now(),
        checkedMs: now(),
        misses: 0,
        conflict: false,
      },
      "linked",
    );
  }
  let n = BigInt(Date.now());
  const intent = (over: Partial<OrderIntent> = {}): OrderIntent => {
    const sec = BigInt(Math.floor(now() / 1000));
    return {
      vault: VAULT,
      productId: 2,
      isBuy: true,
      priceX18: x(1000.5),
      amountX18: x(10),
      orderType: 1,
      reduceOnly: false,
      expiration: sec + 60n,
      nonce: ++n,
      deadline: sec + 30n,
      ...over,
    };
  };
  const sign = (i: OrderIntent, who = trader) => who.signTypedData(orderIntentData(57073, cfg.factory, i));
  /** An indexed event, one block after the previous one. */
  let block = 100;
  const event = (name: string, args: Record<string, string>, time = 1) =>
    db.addEvent({
      block: ++block,
      logIndex: 0,
      address: VAULT,
      vault: VAULT,
      name,
      args,
      tx: "0x",
      time,
      account: args.account ?? null,
      epoch: args.epoch === undefined ? null : Number(args.epoch),
    });
  /** A redemption request on chain and in the index. */
  const requestRedeem = (
    shares: bigint,
    epoch = chain.snap.currentEpoch,
    account = "0x" + "a1".repeat(20),
  ) => {
    chain.snap.pendingRedeemShares += shares;
    event("RedeemRequested", { account, epoch: String(epoch), shares: s(shares) });
  };
  /** A signed message of any of the newer kinds; nonce and deadline are filled in. */
  const signed = async <K extends keyof Messages>(
    type: K,
    m: Omit<Messages[K], "vault" | "nonce" | "deadline"> & Partial<Messages[K]>,
    who = trader,
  ) => {
    const message = {
      vault: VAULT,
      nonce: ++n,
      deadline: BigInt(Math.floor(now() / 1000)) + 30n,
      ...m,
    } as unknown as Messages[K];
    return { message, signature: await who.signTypedData(messageData(57073, cfg.factory, type, message)) };
  };
  /** A session, and the key that has it. */
  const session = async (sec = 3600) => {
    const key = privateKeyToAccount(generatePrivateKey()),
      g = await signed("TradingSession", {
        sessionKey: key.address.toLowerCase() as Address,
        scope: SESSION_SCOPE,
        expiry: BigInt(Math.floor(now() / 1000) + sec),
      });
    await sessions.grant(g.message, g.signature);
    return { key, address: key.address.toLowerCase() as Address };
  };
  /** Lets the warm state catch up. */
  const settle = async (rounds = 6) => {
    for (let i = 0; i < rounds; i++) {
      warm?.tick();
      await new Promise((z) => setTimeout(z, 2));
    }
  };
  const submit = async (over: Partial<OrderIntent> = {}) => {
    const i = intent(over);
    return service.submitIntent(i, await sign(i));
  };
  const tick = async () => {
    await keeper.tick();
    if (keeper.lastError) throw new Error(keeper.lastError);
  };
  return {
    cfg,
    db,
    keys,
    nado,
    chain,
    client,
    service,
    keeper,
    indexer,
    traders,
    web,
    api,
    sessions,
    triggers,
    standing,
    warm,
    feed,
    signed,
    session,
    settle,
    trader,
    tradingKey,
    setupKey,
    intent,
    sign,
    submit,
    tick,
    event,
    requestRedeem,
    index,
    advance: (ms: number) => {
      offset += ms;
    },
  };
}

export type Rig = ReturnType<typeof rig>;
