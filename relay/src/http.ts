/** The HTTP API described in API.md. Plain node:http; no framework, no sessions, no cookies. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Address } from "viem";
import type { EventRow, OrderRowDb, VaultRow } from "./db.ts";
import { json, SLIPPAGE_BPS, type Feed } from "./feed.ts";
import { Fees } from "./fees.ts";
import { FORMULA, Showcase } from "./showcase.ts";
import { allowance } from "./terminal.ts";
import { fillView, orderView, positionsView, shownOpen, standingView, triggerView } from "./views.ts";
import { cheapMode, depositGate, SIGNER } from "./gate.ts";
import type { Indexer } from "./indexer.ts";
import type { Keeper } from "./keeper.ts";
import { errText, log } from "./log.ts";
import { parseHandle, parseTweetUrl } from "./public-apis.ts";
import { CHALLENGE_SEC, type Guard, type Traders } from "./traders.ts";
import {
  BadRequest,
  orderIntentData,
  parseAddress,
  parseAdminAction,
  parseAccess,
  parseCancelIntent,
  parseCancelAll,
  parseClose,
  parseCloseAll,
  parseConditional,
  parseLadder,
  parseReverse,
  parseTriggerEdit,
  parseOrderIntent,
  parseReplace,
  parseRevoke,
  parseSession,
  parseSignature,
  parseTraderAdminAction,
  parseTrigger,
  parseXLink,
  relayDomain,
  SESSION_SCOPE,
  TYPES,
} from "./messages.ts";
import { inLane } from "./nado/client.ts";
import { subaccountOf } from "./nado/sign.ts";
import {
  effectiveEquity,
  marketClass,
  marketProblems,
  portfolioExposure,
  thinReasons,
} from "./risk/engine.ts";
import { categoryOf } from "./risk/hours.ts";
import { leverageLimit } from "./risk/limits.ts";
import type { Book, Market } from "./risk/types.ts";
import {
  ApiError,
  netPrice,
  OPERATOR_ONLY,
  type Context,
  type IntentResult,
  type Service,
} from "./service.ts";
import { mul, pos, ratioBps } from "./units.ts";

/** A screen that takes nothing for this long a queue is gone. */
const MAX_WAITING = 1_000_000;
const MAX_BODY = 32 * 1024;

const FLOW: Record<string, string> = {
  DepositRequested: "deposit_requested",
  DepositCancelled: "deposit_cancelled",
  RedeemRequested: "redeem_requested",
  RedeemCancelled: "redeem_cancelled",
  Claimed: "claimed",
};

/** Token bucket per client address. */
export class RateLimiter {
  private readonly b = new Map<string, { t: number; at: number }>();
  private readonly capacity: number;
  private readonly perSec: number;
  private sweptAt = 0;

  constructor(capacity: number, perSec: number) {
    this.capacity = capacity;
    this.perSec = perSec;
  }

  take(key: string, cost: number, now = Date.now()): boolean {
    if (this.b.size > 20_000 && now - this.sweptAt > 5000) {
      this.sweptAt = now;
      for (const [k, v] of this.b) if (now - v.at > 60_000) this.b.delete(k);
      if (this.b.size > 200_000) this.b.clear();
    }
    const e = this.b.get(key) ?? { t: this.capacity, at: now };
    e.t = Math.min(this.capacity, e.t + ((now - e.at) / 1000) * this.perSec);
    e.at = now;
    this.b.set(key, e);
    if (e.t < cost) return false;
    e.t -= cost;
    return true;
  }
}

/**
 * One visitor, one key: an IPv6 host owns a whole /64 and could otherwise use a new address for every
 * request.
 */
export function visitor(ip: string): string {
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4) return v4[1]!;
  if (!ip.includes(":")) return ip;
  const [head = "", tail] = ip.toLowerCase().split("%")[0]!.split("::"),
    a = head ? head.split(":") : [],
    b = tail ? tail.split(":") : [];
  const all =
    tail === undefined ? a : [...a, ...Array<string>(Math.max(0, 8 - a.length - b.length)).fill("0"), ...b];
  return `${all
    .slice(0, 4)
    .map((x) => x.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

/** Collapses identical slow reads, so page views cannot burn the Nado quota. */
class Shared {
  private readonly m = new Map<string, { at: number; p: Promise<unknown> }>();

  get<T>(key: string, ms: number, f: () => Promise<T>): Promise<T> {
    const now = Date.now(),
      hit = this.m.get(key);
    if (hit && now - hit.at < ms) return hit.p as Promise<T>;
    if (this.m.size > 5000) this.m.clear();
    const p = f(),
      entry = { at: now, p };
    this.m.set(key, entry);
    p.then(
      (v) => {
        if (this.last.size > 5000) this.last.clear();
        this.last.set(key, { at: now, v });
      },
      () => {
        if (this.m.get(key) === entry) this.m.delete(key);
      },
    );
    return p;
  }

  private readonly last = new Map<string, { at: number; v: unknown }>();

  /** The last good answer, for when a new one cannot be had. */
  stale<T>(key: string, maxAgeMs: number): T | undefined {
    const x = this.last.get(key);
    return x && Date.now() - x.at < maxAgeMs ? (x.v as T) : undefined;
  }
}

export class Api {
  private readonly limiter = new RateLimiter(60, 10);
  /** Reads that cost Nado weight, per visitor. */
  private readonly loads = new RateLimiter(60, 3);
  /**
   * Forecasts for a trader's own vault, per vault. Apart from the visitors': typing in the order form must
   * not use those up.
   */
  private readonly own = new RateLimiter(180, 8);
  private readonly shared = new Shared();
  private readonly s: Service;
  private readonly keeper: Keeper;
  private readonly indexer: Indexer;
  private readonly traders: Traders;
  private readonly fees: Fees;
  private readonly showcase: Showcase;
  private readonly feed: Feed;

  constructor(s: Service, keeper: Keeper, indexer: Indexer, traders: Traders, feed: Feed) {
    this.traders = traders;
    this.feed = feed;
    this.fees = new Fees(s);
    this.showcase = new Showcase(s);
    this.s = s;
    this.keeper = keeper;
    this.indexer = indexer;
  }

  server(): Server {
    const srv = createServer((q, r) => void this.handle(q, r));
    srv.requestTimeout = 15_000;
    srv.headersTimeout = 10_000;
    return srv;
  }

  private async handle(q: IncomingMessage, r: ServerResponse): Promise<void> {
    const origin = q.headers.origin,
      allowed = this.s.cfg.corsOrigins;
    if (origin && (allowed.includes("*") || allowed.includes(origin))) {
      r.setHeader("access-control-allow-origin", allowed.includes("*") ? "*" : origin);
      r.setHeader("vary", "origin");
    }
    r.setHeader("content-type", "application/json; charset=utf-8");
    r.setHeader("cache-control", "no-store");
    r.setHeader("x-content-type-options", "nosniff");
    const send = (status: number, body: unknown): void => {
      r.statusCode = status;
      r.end(json(body));
    };
    try {
      if (q.method === "OPTIONS") {
        r.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
        r.setHeader("access-control-allow-headers", "content-type,authorization,last-event-id");
        r.setHeader("access-control-max-age", "600");
        r.statusCode = 204;
        r.end();
        return;
      }
      const fwd = this.s.cfg.trustProxy
        ? String(q.headers["x-forwarded-for"] ?? "")
            .split(",")
            .at(-1)
            ?.trim()
        : "";
      const ip = visitor(fwd || q.socket.remoteAddress || "?");
      const url = parseUrl(q.url),
        costly = /^\/v1\/(admin|vault-approvals|traders)\b/.test(url.pathname);
      const typing =
          q.method === "POST" ? /^\/v1\/vaults\/([^/]+)\/preview$/.exec(url.pathname)?.[1] : undefined,
        self = typing === undefined ? null : this.trader(q.headers.authorization, typing);
      if (self ? !this.own.take(self, 1) : !this.limiter.take(ip, q.method !== "POST" ? 1 : costly ? 10 : 3))
        throw new ApiError(429, "RATE_LIMITED", "Too many requests");
      const live = q.method === "GET" ? /^\/v1\/vaults\/([^/]+)\/stream$/.exec(url.pathname) : null;
      if (live) return await this.stream(q, r, url, live[1]!, ip);
      const pic = q.method === "GET" ? /^\/v1\/traders\/([^/]+)\/avatar$/.exec(url.pathname) : null;
      if (pic) return this.picture(q, r, parseAddress(pic[1], "trader"));
      send(
        200,
        q.method === "GET"
          ? await this.get(url, ip, q.headers.authorization)
          : q.method === "POST"
            ? await this.post(url, await this.body(q), ip, self)
            : (() => {
                throw new ApiError(405, "METHOD_NOT_ALLOWED", "Use GET or POST");
              })(),
      );
    } catch (e) {
      if (e instanceof Rejected) return send(422, e.body);
      if (e instanceof ApiError)
        return send(e.status, { error: { code: e.code, message: e.message }, ...e.extra });
      if (e instanceof BadRequest) return send(400, { error: { code: "BAD_INTENT", message: e.message } });
      log.error("request failed", { path: q.url?.split("?")[0], error: errText(e) });
      send(500, { error: { code: "INTERNAL", message: "Internal error" } });
    }
  }

  /** Somebody else's image from our address: the browser must take it for a picture and nothing else. */
  private picture(q: IncomingMessage, r: ServerResponse, trader: Address): void {
    const p = this.traders.picture(trader);
    if (!p) throw new ApiError(404, "NOT_FOUND", "No picture");
    r.setHeader("cache-control", "public, max-age=86400");
    r.setHeader("etag", `"${p.tag}"`);
    r.setHeader("cross-origin-resource-policy", "cross-origin");
    r.setHeader("content-security-policy", "default-src 'none'; sandbox");
    if (q.headers["if-none-match"] === `"${p.tag}"`) {
      r.removeHeader("content-type");
      r.statusCode = 304;
      r.end();
      return;
    }
    r.setHeader("content-type", p.type);
    r.setHeader("content-length", p.bytes.length);
    r.end(p.bytes);
  }

  /** Server-sent events. */
  private async stream(
    q: IncomingMessage,
    r: ServerResponse,
    u: URL,
    address: string,
    ip: string,
  ): Promise<void> {
    const v = this.s.vault(parseAddress(address, "vault")),
      access = this.s.sessions!.reader(q.headers.authorization, v.address),
      after = q.headers["last-event-id"];
    let head = false;
    const close = await this.feed.open(
      v,
      access,
      ip,
      this.products(u, v, 3),
      typeof after === "string" ? after : null,
      {
        write: (t) => {
          if (!head) {
            head = true;
            r.setHeader("content-type", "text/event-stream; charset=utf-8");
            r.setHeader("x-accel-buffering", "no");
            r.writeHead(200);
          }
          if (r.writableLength > MAX_WAITING) r.destroy();
          else r.write(t);
        },
        end: () => {
          r.end();
        },
      },
    );
    r.on("close", close);
    r.on("error", close);
    if (r.destroyed) close();
  }

  /** `?products=`: only this vault's own markets, so that nobody can make the relay read others. */
  private products(u: URL, v: VaultRow, most: number): number[] {
    const t = u.searchParams.get("products"),
      ids = t ? [...new Set(t.split(",").map(Number))] : [],
      ok = (x: number): boolean => this.s.mayTrade(v.address, x);
    if (ids.length > most || !ids.every(ok))
      throw new BadRequest(`products: at most ${most} of the vault's own markets`);
    return ids;
  }

  private async body(q: IncomingMessage): Promise<Record<string, unknown>> {
    if (!/^application\/json\b/i.test(q.headers["content-type"] ?? ""))
      throw new BadRequest("content-type must be application/json");
    let size = 0;
    const parts: Buffer[] = [];
    for await (const c of q) {
      size += (c as Buffer).length;
      if (size > MAX_BODY) throw new ApiError(413, "TOO_LARGE", "Request body is too large");
      parts.push(c as Buffer);
    }
    try {
      const v: unknown = JSON.parse(Buffer.concat(parts).toString("utf8"));
      if (typeof v === "object" && v !== null && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {
      /* below */
    }
    throw new BadRequest("body must be a JSON object");
  }

  // ------------------------------------------------------------------ GET

  private async get(u: URL, ip: string, auth?: string): Promise<unknown> {
    const p = u.pathname.split("/").filter(Boolean),
      { s } = this;
    if (p[0] !== "v1") throw new ApiError(404, "NOT_FOUND", "Unknown path");
    if (p.length === 2)
      switch (p[1]) {
        case "health": {
          const st = await this.status();
          return {
            ok: st.ok,
            keeperFailures: st.keeper.failures,
            diskLow: st.disk?.low ?? null,
            diskFreeMb: st.disk?.freeMb ?? null,
            dryRun: st.dryRun,
            killSwitch: st.killSwitch.active,
            chainId: st.chainId,
            gateway: st.nado.gateway,
            lastKeeperTick: st.keeper.lastTick,
            time: st.time,
          };
        }
        case "status":
          return this.status();
        case "config":
          return {
            chainId: s.cfg.chainId,
            factory: s.cfg.factory,
            dryRun: s.cfg.dryRun,
            domain: relayDomain(s.cfg.chainId, s.cfg.factory),
            types: TYPES,
            limits: s.cfg.limits,
            builder: s.cfg.builder,
            traderRules: this.traders.rules(),
            features: { boosts: s.cfg.boosts !== null },
            boostManager: s.cfg.boosts?.address ?? null,
            sessions: { scope: SESSION_SCOPE, ...s.cfg.sessions },
            nado: { gateway: s.cfg.gateway, archive: s.cfg.archive },
          };
        case "markets":
          return this.load(ip, "markets", 20_000, () => this.markets(), 120_000);
        case "vaults":
          return this.vaultList(u);
        case "boosts":
          return this.boosts(u);
      }
    if (p[1] === "levels" && p[2] === "events" && p.length === 3)
      return this.events(u, {
        names: [
          "LevelAdded",
          "TokenChanged",
          "PriceChanged",
          "LevelUpgraded",
          "FeeRaisePriceChanged",
          "FeeRaiseDelayChanged",
        ],
      });
    if (p[1] === "accounts" && p[2] && p[3] === "fee-changes" && p.length === 4)
      return this.feeChanges(parseAddress(p[2], "account"), ip);
    if (p[1] === "traders" && p[2] && p.length <= 4) {
      const trader = parseAddress(p[2], "trader");
      if (p.length === 3) return this.traders.profile(trader, true);
      if (p[3] === "vaults") return this.picker(trader, u);
      if (p[3] === "eligibility") {
        const e = await this.traders.evaluate(trader, this.guard(ip));
        return {
          ...e,
          rulesSource: this.traders.rules().source,
          profile: await this.traders.profile(trader),
        };
      }
    }
    if (p[1] === "vaults" && p[2]) {
      const v = s.vault(parseAddress(p[2], "vault")),
        a = v.address,
        c = s.cache.get(a);
      if (p.length === 3) {
        const mode = await this.modeOf(a, ip);
        return {
          vault: a,
          trader: v.trader,
          tradingKey: v.tradingKey,
          subaccount: c?.snapshot.subaccount ?? null,
          status: c?.snapshot.status ?? v.status,
          markets: c ? { all: c.snapshot.allMarkets === true, products: c.snapshot.allowedProducts } : null,
          setup: { step: v.setupStep, detail: v.setupDetail },
          ...mode,
          level: c?.snapshot.level ?? null,
          capAssets: c?.snapshot.cap ?? null,
          remainingAssets: c?.snapshot.remaining ?? null,
          fee: this.fees.of(v),
          ...this.deposits(a),
          exitFunding: this.exits(a),
          forcedUnwind: this.unwinding(a),
          traderProfile: await this.traders.profile(v.trader),
          approval: approvalOf(s.db.vaultApproval(v.tradingKey)),
          updatedAt: c ? Math.floor(c.checkedMs / 1000) : null,
        };
      }
      if (p.length === 4)
        switch (p[3]) {
          case "orders": {
            const all = u.searchParams.get("status") === "all";
            return {
              orders: await this.orders(
                v,
                all ? s.db.orders(a, limitOf(u, 200, 50)) : shownOpen(s.db.liveOrders(a)),
              ),
            };
          }
          case "rejections":
            return {
              rejections: s.db.rejections(a, limitOf(u, 200, 50)).map((r) => ({
                intentHash: r.intentHash,
                productId: r.productId,
                isBuy: r.isBuy,
                time: Math.floor(r.ms / 1000),
                violations: r.violations,
                author: r.author ?? v.trader,
                kind: r.kind,
              })),
            };
          case "sessions":
            s.sessions!.reader(auth, a);
            return { sessions: s.sessions!.list(a) };
          case "triggers": {
            s.sessions!.reader(auth, a);
            const names = await this.symbols();
            return {
              triggers: [...s.db.liveTriggers(a), ...s.db.pastTriggers(a, 50)].map((t) =>
                triggerView(
                  t,
                  names.get(t.productId) ?? null,
                  s.db.ordersOfTrigger(t.id).map((o) => o.digest),
                ),
              ),
            };
          }
          case "standing": {
            const names = await this.symbols();
            return {
              standing: [...s.db.liveStanding(a), ...s.db.pastStanding(a, 50)].map((t) =>
                standingView(t, names.get(t.productId) ?? null, s.standing?.filledOf(t.id) ?? 0n),
              ),
            };
          }
          case "allowance":
            return this.allowance(u, v, ip);
          case "positions": {
            const x = await this.ctx(a, ip);
            return positionsView(s, a, x);
          }
          case "fills":
            s.sessions!.reader(auth, a);
            return this.fills(u, v);
          case "fee-rates":
            return this.feeRates(v, ip);
          case "equity": {
            const x = await this.ctx(a, ip),
              h = s.db.equitySince(a, numOf(u, "from", 0), numOf(u, "to", 2 ** 40)),
              step = Math.ceil(h.length / 1000) || 1;
            return {
              equityX18: x.account.equityX18,
              effectiveEquityX18: effectiveEquity(x),
              navAssets: c!.snapshot.nav,
              sharePrice: netPrice(c!.snapshot, c!.snapshot.sharePrice),
              grossSharePrice: c!.snapshot.sharePrice,
              highWaterMark: c!.snapshot.highWaterMark,
              updatedAt: Math.floor(x.nowMs / 1000),
              history: h
                .filter((_, i) => i % step === 0 || i === h.length - 1)
                .map((e) => ({ time: e.time, equityX18: e.equity, sharePrice: e.net ?? e.sharePrice })),
            };
          }
          case "risk":
            return this.risk(a, ip);
          case "epochs":
            return this.epochs(u, a);
          case "flows": {
            const account = u.searchParams.get("account");
            const r = await this.events(u, {
              vault: a,
              names: Object.keys(FLOW),
              ...(account && { account: parseAddress(account, "account") }),
            });
            return {
              flows: r.events.map((e) => ({
                type: FLOW[e.name],
                account: e.args.account,
                epoch: e.args.epoch === undefined ? null : Number(e.args.epoch),
                assets: e.args.assets ?? null,
                shares: e.args.shares ?? null,
                time: e.time,
                tx: e.tx,
              })),
              next: r.next,
              ...this.indexed(),
            };
          }
          case "events":
            return this.events(u, { vault: a });
        }
    }
    throw new ApiError(404, "NOT_FOUND", "Unknown path");
  }

  /**
   * Everything an anonymous caller can make the relay ask Nado goes through here: an answer is shared by all,
   * one visitor can only start so many, and all of them together have their own share of Nado's quota.
   * Traders and the keeper never pay for it.
   */
  private async load<T>(
    ip: string,
    key: string,
    ms: number,
    f: () => Promise<T>,
    staleMs = 0,
    self: string | null = null,
  ): Promise<T> {
    try {
      return await this.shared.get(key, ms, () => {
        if (self ? !this.own.take(self, 8) : !this.loads.take(ip, 8))
          throw new ApiError(429, "RATE_LIMITED", "Too many requests");
        const leave = this.s.nado.budget.enter("public");
        if (!leave) throw new ApiError(503, "BUSY", "The relay is busy; try again in a few seconds");
        return inLane("public", f).finally(leave);
      });
    } catch (e) {
      const old = staleMs ? this.shared.stale<T>(key, staleMs) : undefined;
      if (old !== undefined) return old;
      throw e instanceof ApiError ? e : new ApiError(503, "DATA_UNAVAILABLE", errText(e).slice(0, 200));
    }
  }

  /** The same for questions about traders: to X, Ethos and Nado's archive. */
  private guard =
    (ip: string): Guard =>
    async (nado, f) => {
      if (!this.loads.take(ip, 8)) throw new ApiError(429, "RATE_LIMITED", "Too many requests");
      const leave = nado ? this.s.nado.budget.enter("public") : () => undefined;
      if (!leave) throw new ApiError(503, "BUSY", "The relay is busy; try again in a few seconds");
      return inLane("public", f).finally(leave);
    };

  /** Pages may show figures up to a minute old when Nado or the quota fails; they carry `updatedAt`. */
  private ctx = (a: string, ip: string): Promise<Context> =>
    this.load(ip, `ctx:${a}`, 5000, () => this.s.context(this.s.vault(a)), 60_000);

  /**
   * Whose allowance a forecast is taken from: the vault of a valid access token, or null for a visitor. A
   * token that has ended makes a visitor, not an error.
   */
  private trader(header: string | undefined, address: string): string | null {
    if (!header) return null;
    try {
      return this.s.sessions!.reader(header, parseAddress(address, "vault")).vault;
    } catch {
      return null;
    }
  }

  /**
   * A forecast, so the figures may be seconds old. The intent itself is judged on fresh ones. `self`: the
   * vault's own trader is asking; what is kept warm for them costs nothing.
   */
  private async preview(
    b: Record<string, unknown>,
    vault: Address,
    ip: string,
    self: string | null,
  ): Promise<unknown> {
    const { s } = this,
      i = parseOrderIntent(b.intent),
      v = s.vault(vault);
    if (i.vault !== vault) throw new BadRequest("the vault in the message and in the URL differ");
    // Markets outside the vault are refused anyway, so they are not worth a request; the key space stays
    // small too.
    const known = s.mayTrade(vault, i.productId),
      warm =
        known && self ? await inLane("warm", () => s.warmContext(v, [i.productId])).catch(() => null) : null;
    const base =
      warm ??
      (known
        ? await this.load(ip, `ctx:${vault}:${i.productId}`, 5000, () => s.context(v, [i.productId]), 0, self)
        : await this.ctx(vault, ip));
    const book = known
      ? ((self ? s.live?.book(i.productId) : null) ??
        (await this.load(ip, `book:${i.productId}`, 1500, () => s.market.book(i.productId), 0, self)))
      : { bids: [], asks: [], timeMs: 0 };
    return { decision: s.judge(i, { ...s.withLocal(vault, base), nowMs: s.now() }, book) };
  }

  private async modeOf(a: string, ip: string): Promise<{ mode: string | null; reasons: unknown[] }> {
    const st = this.s.cache.get(a)?.snapshot.status;
    if (!st || st === "Setup" || st === "Closed")
      return {
        mode: "halted",
        reasons: [
          {
            code: "VAULT_SETUP",
            message: st ? `Vault status is ${st}` : "Vault state has not been read yet",
          },
        ],
      };
    try {
      return this.s.mode(this.s.withLocal(a, await this.ctx(a, ip)));
    } catch {
      if (this.s.cache.get(a)?.unexpectedSigner) return { mode: "halted", reasons: [SIGNER] };
      return {
        mode: null,
        reasons: [
          {
            code: "DATA_UNAVAILABLE",
            message: "Live data is unavailable; trading is refused until it returns",
          },
        ],
      };
    }
  }

  private deposits = (a: string) => depositGate(this.s, a);

  private unwinding(a: string): { atCostCap: boolean; widenedUntil: number | null } {
    const at = this.s.vault(a).widenAt;
    return {
      atCostCap: this.keeper.state(a).capped,
      widenedUntil: at && this.s.now() < at + 3_600_000 ? Math.floor(at / 1000) + 3600 : null,
    };
  }

  private exits(a: string): unknown {
    const m = this.keeper.state(a),
      e = m.exit;
    return {
      state: e.state,
      failed: m.failedWithdrawal,
      reason: e.reason?.slice(0, 200) ?? null,
      unpaidShares: e.unpaidShares,
      since: e.since,
    };
  }

  private async orders(v: VaultRow, rows: OrderRowDb[]): Promise<unknown[]> {
    const names = await this.symbols();
    return rows.map((o) => orderView(o, names.get(o.productId) ?? null, v.trader));
  }

  private async fills(u: URL, v: VaultRow): Promise<unknown> {
    const { s } = this,
      limit = limitOf(u, 200, 50),
      t = u.searchParams.get("before"),
      at = t === null ? null : /^(\d{1,15})-(0x[0-9a-f]{64})$/.exec(t),
      product = u.searchParams.get("productId"),
      names = await this.symbols();
    if ((t !== null && !at) || (product !== null && !/^\d{1,9}$/.test(product)))
      throw new BadRequest("bad cursor or productId");
    const rows = s.db.fillPage(
        v.address,
        limit + 1,
        at ? { idx: Number(at[1]), digest: at[2]! } : undefined,
        product === null ? undefined : Number(product),
      ),
      page = rows.slice(0, limit),
      last = page.at(-1),
      gains = s.pnl.of(v.address).realized;
    return {
      fills: page.map((f) => {
        const o = s.db.order(f.digest);
        return {
          ...fillView(f),
          symbol: names.get(f.productId) ?? null,
          realizedPnlX18: gains.get(`${f.idx}:${f.digest}`) ?? null,
          orderId: o?.id ?? null,
          kind: o ? (o.kind ?? (o.source === "relay" ? "relay" : "order")) : null,
          triggerId: o?.triggerId ?? null,
          standingId: o?.standingId ?? null,
        };
      }),
      next: rows.length > limit ? `${last!.idx}-${last!.digest}` : null,
    };
  }

  /** What the vault pays Nado now. Changes with its volume, so it is asked again every ten minutes. */
  private async feeRates(v: VaultRow, ip: string): Promise<unknown> {
    const { s } = this,
      r = await this.load(
        ip,
        `fees:${v.address}`,
        600_000,
        async () => ({ ...(await s.nado.feeRates(subaccountOf(v.address))), at: Math.floor(s.now() / 1000) }),
        86_400_000,
      ),
      names = await this.symbols();
    return {
      tier: r.tier,
      updatedAt: r.at,
      builderFee: s.cfg.builder,
      markets: s.marketsOf(v.address).flatMap((id) =>
        r.taker[id] === undefined || r.maker[id] === undefined
          ? []
          : [
              {
                productId: id,
                symbol: names.get(id) ?? null,
                takerX18: r.taker[id],
                makerX18: r.maker[id],
              },
            ],
      ),
    };
  }

  /**
   * The vault picker of a terminal: all vaults of one wallet, from what the keeper saw last. Asks Nado
   * nothing.
   */
  private picker(trader: Address, u: URL): unknown {
    const { s } = this,
      key = u.searchParams.get("session"),
      session = key === null ? null : parseAddress(key, "session"),
      sec = Math.floor(s.now() / 1000);
    return {
      vaults: s.db
        .vaults()
        .filter((v) => v.trader === trader)
        .slice(0, 50)
        .map((v) => {
          const x = s.seen.get(v.address),
            c = s.cache.get(v.address),
            y = x && c ? s.withLocal(v.address, x) : null,
            eq = y ? effectiveEquity(y) : 0n,
            k = session && s.db.session(v.address, session),
            mode = y ? s.mode(y) : null;
          return {
            vault: v.address,
            status: c?.snapshot.status ?? v.status,
            mode: mode?.mode ?? null,
            reasons: mode?.reasons ?? [],
            equityX18: y?.account.equityX18 ?? null,
            leverageX100:
              y && eq > 0n
                ? Math.round(
                    ratioBps(
                      portfolioExposure({ ...y.account, openOrders: [] }, y.markets, null).notional,
                      eq,
                    ) / 100,
                  )
                : null,
            unrealizedPnlX18: y
              ? y.account.positions.reduce(
                  (t, p) => t + mul(p.amountX18, y.markets.get(p.productId)?.oracleX18 ?? 0n) + p.vQuoteX18,
                  0n,
                )
              : null,
            positions: y?.account.positions.length ?? null,
            openOrders: s.db.liveOrders(v.address).length,
            updatedAt: y ? Math.floor(y.account.timeMs / 1000) : null,
            ...(session && { session: k ? { active: s.sessions!.view(k).active, expiry: k.expires } : null }),
          };
        }),
      time: sec,
    };
  }

  /** On shared data a few seconds old, like a preview. */
  private async allowance(u: URL, v: VaultRow, ip: string): Promise<unknown> {
    const { s } = this,
      l = s.cfg.limits,
      ids = this.products(u, v, 5),
      slip = Number(u.searchParams.get("slippageBps") ?? SLIPPAGE_BPS);
    if (!Number.isInteger(slip) || slip < 0 || slip > l.takerBandBps)
      throw new BadRequest(`slippageBps must be 0 to ${l.takerBandBps}`);
    const list = ids.length ? ids : s.marketsOf(v.address).slice(0, 5);
    return this.load(ip, `allowance:${v.address}:${[...list].sort().join()}:${slip}`, 3000, async () => {
      const ctx = await s.context(v, list),
        books = await Promise.all(list.map((id) => s.market.book(id).catch(() => null))),
        risk = s.budgets(v.address, ctx),
        mode = s.mode(ctx),
        a = ctx.account,
        eq = effectiveEquity(ctx);
      return {
        vault: v.address,
        ...mode,
        updatedAt: Math.floor(a.timeMs / 1000),
        markets: list.flatMap((id, i) => (books[i] ? (allowance(ctx, books[i], id, slip, l) ?? []) : [])),
        margin: {
          usageBps:
            a.equityX18 > 0n ? Math.round(ratioBps(a.equityX18 - a.maintHealthX18, a.equityX18)) : null,
          limitBps: l.maxMarginUsageBps,
          freeX18: pos(a.initHealthX18),
          leverageX100:
            eq > 0n ? Math.round(ratioBps(portfolioExposure(a, ctx.markets, null).notional, eq) / 100) : null,
          maxLeverageX100: leverageLimit(ctx.vault.maxLeverageX100, l),
        },
        budgets: {
          executionCost24h: risk.executionCost24h,
          executionCost7d: risk.executionCost7d,
          executionCost30d: risk.executionCost30d,
          fundingPaid24h: risk.fundingPaid24h,
        },
        orders: {
          lastMinute: ctx.history.ordersLastMinute,
          perMinute: l.ordersPerMinute,
          last24h: ctx.history.ordersLast24h,
          perDay: l.ordersPerDay,
          resting: a.openOrders.filter((o) => o.resting).length,
          maxResting: l.maxOpenOrders,
        },
      };
    });
  }

  /**
   * The showcase. Boosts are worked out anew for every answer, since they end by themselves. No place in it
   * for a vault that people should not enter.
   */
  private async boosts(u: URL): Promise<unknown> {
    const { s } = this,
      limit = limitOf(u, 200, 50),
      cfg = s.cfg.boosts,
      sec = Math.floor(s.now() / 1000),
      who = (v: VaultRow) => ({ vault: v.address, trader: v.trader, traderX: this.traders.brief(v.trader) });
    const ok = (v: VaultRow): boolean => {
      const c = s.cache.get(v.address);
      return (
        c?.snapshot.status === "Active" &&
        !c.snapshot.depositsPaused &&
        this.cheapMode(v.address) !== "halted" &&
        !this.deposits(v.address).refuseDeposits &&
        !this.traders.refused(v.trader)
      );
    };
    const boosts = this.showcase.boosted(ok),
      top = boosts.length ? [] : await this.showcase.top(ok);
    return {
      enabled: cfg !== null,
      catchingUp: cfg !== null && !this.indexer.ready("boosts"),
      time: sec,
      boosts: boosts.slice(0, limit).map(({ vault, ...b }) => ({ ...who(vault), ...b })),
      top: top.map(({ vault, record }) => ({ ...who(vault), ...record })),
      formula: FORMULA,
      ...this.indexed(),
    };
  }

  private symbols = (): Promise<Map<number, string>> =>
    this.shared
      .get("symbols", 300_000, () =>
        inLane(
          "public",
          async () => new Map((await this.s.nado.symbols()).map((x) => [x.productId, x.symbol])),
        ),
      )
      .catch(() => new Map<number, string>());

  private async markets(): Promise<unknown> {
    const { limits } = this.s.cfg,
      all = [...(await this.s.market.markets("all")).values()],
      out: unknown[] = [];
    for (let i = 0; i < all.length; i += 10)
      out.push(
        ...(await Promise.all(
          all.slice(i, i + 10).map(async (m: Market) => {
            // A book is only fetched when everything else already passes: it is one request per market.
            const quick = marketProblems(m, null, Date.now(), limits).filter(
              (x) => x.code !== "ILLIQUID_DEPTH" && !(limits.thinMarkets && thinReasons([x]).length),
            );
            let book: Book | null = null,
              reasons = quick;
            if (!quick.length) {
              book = await this.s.market.book(m.productId).catch(() => null);
              reasons = book
                ? marketProblems(m, book, Date.now(), limits)
                : [{ code: "STALE_BOOK", message: "Order book is unavailable" }];
            }
            const kind = marketClass(m, book, Date.now(), limits);
            return {
              productId: m.productId,
              symbol: m.symbol,
              assetClass: m.assetClass,
              category: categoryOf(m.symbol, m.assetClass),
              thin: kind === "thin",
              class: kind,
              maxPositionBps:
                kind === "small"
                  ? limits.smallPositionBps
                  : kind === "thin" && limits.thinMarkets
                    ? limits.thinPositionBps
                    : null,
              volumeDayX18: m.volumeDayX18 ?? null,
              status: !reasons.length
                ? "open"
                : m.tradingStatus === "not_tradable"
                  ? "closed"
                  : "reduce_only",
              reasons,
              oraclePriceX18: m.oracleX18,
              bidX18: book?.bids[0]?.[0] ?? null,
              askX18: book?.asks[0]?.[0] ?? null,
              priceIncrementX18: m.priceIncrementX18,
              sizeIncrementX18: m.sizeIncrementX18,
              minNotionalX18: m.minNotionalX18,
              volume24hX18: m.volume24hX18,
              openInterestX18: m.openInterestX18,
              fundingRate24h: m.fundingRate24h,
              maxLeverageX100: limits.platformMaxLeverageX100,
            };
          }),
        )),
      );
    return { markets: out };
  }

  private async risk(a: string, ip: string): Promise<unknown> {
    const x = this.s.withLocal(a, await this.ctx(a, ip)),
      mode = this.s.mode(x),
      eq = effectiveEquity(x),
      exp = portfolioExposure(x.account, x.markets, null);
    return {
      ...mode,
      leverageX100: eq > 0n ? Math.round(ratioBps(exp.notional, eq) / 100) : null,
      maxLeverageX100: leverageLimit(x.vault.maxLeverageX100, this.s.cfg.limits),
      marginUsageBps:
        x.account.equityX18 > 0n
          ? Math.round(ratioBps(x.account.equityX18 - x.account.maintHealthX18, x.account.equityX18))
          : null,
      budgets: this.s.budgets(a, x),
      sizeLimits: this.s.sizeLimits(x),
      withdrawals: {
        requestedX18: x.vault.requestedX18,
        owedX18: x.vault.owedX18,
        withdrawableX18: x.account.withdrawableX18,
        shortfallX18: pos(x.vault.owedX18 - x.account.withdrawableX18),
      },
      alerts: this.s.db.alerts(a, 20).map(({ time, code, message }) => ({ time, code, message })),
      updatedAt: Math.floor(x.nowMs / 1000),
    };
  }

  // --- history

  private indexed = (): { indexedToBlock: number; indexedToTime: number } => ({
    indexedToBlock: Number(this.indexer.cursor()),
    indexedToTime: this.indexer.indexedTime(),
  });

  private async events(
    u: URL,
    f: { vault?: string; names?: string[]; account?: string },
  ): Promise<{
    events: { name: string; args: Record<string, unknown>; time: number; block: number; tx: string }[];
    next: string | null;
    indexedToBlock: number;
    indexedToTime: number;
  }> {
    const limit = limitOf(u, 500, 100),
      asc = u.searchParams.get("order") === "asc",
      before = cursorOf(u);
    const rows = this.s.db.events({ ...f, limit: limit + 1, asc, ...(before && { before }) }),
      page = rows.slice(0, limit);
    return {
      events: page.map((e) => ({ name: e.name, args: e.args, time: e.time, block: e.block, tx: e.tx })),
      next: rows.length > limit ? cursor(page.at(-1)!) : null,
      ...this.indexed(),
    };
  }

  private async epochs(u: URL, vault: string): Promise<unknown> {
    const r = await this.events(u, { vault, names: ["EpochSettled"] });
    return {
      epochs: r.events.map((e) => {
        const w = this.s.db.get(
          "SELECT args FROM events WHERE vault=? AND name='WithdrawalSubmitted' AND epoch=? ORDER BY block DESC LIMIT 1",
          vault,
          Number(e.args.epoch),
        );
        return {
          epoch: Number(e.args.epoch),
          time: e.time,
          nav: e.args.nav,
          sharePrice: e.args.sharePrice,
          feeShares: e.args.feeShares,
          withdrawalAssets: w ? (JSON.parse(w.args as string) as { assets: string }).assets : null,
          tx: e.tx,
        };
      }),
      next: r.next,
      indexedToBlock: r.indexedToBlock,
      indexedToTime: r.indexedToTime,
    };
  }

  private async vaultList(u: URL): Promise<unknown> {
    const limit = limitOf(u, 500, 100),
      before = cursorOf(u);
    const rows = this.s.db
      .vaults()
      .reverse()
      .filter(
        (v) =>
          !before ||
          v.createdBlock < before.block ||
          (v.createdBlock === before.block && v.keyIndex < before.logIndex),
      );
    const page = rows.slice(0, limit);
    return {
      vaults: await Promise.all(
        page.map(async (v) => ({
          vault: v.address,
          trader: v.trader,
          traderX: this.traders.brief(v.trader),
          createdAt: v.createdAt,
          createdBlock: v.createdBlock,
          status: this.s.cache.get(v.address)?.snapshot.status ?? v.status,
          level: this.s.cache.get(v.address)?.snapshot.level ?? null,
          mode: this.cheapMode(v.address),
          fee: this.fees.of(v),
          ...this.deposits(v.address),
        })),
      ),
      next: rows.length > limit ? `${page.at(-1)!.createdBlock}-${page.at(-1)!.keyIndex}` : null,
      ...this.indexed(),
    };
  }

  /** Announced raises and recent changes in the vaults this wallet has something in. */
  private async feeChanges(account: Address, ip: string): Promise<unknown> {
    try {
      const r = await this.shared.get(`fees:${account}`, 30_000, async () => {
        if (!this.loads.take(ip, 8)) throw new ApiError(429, "RATE_LIMITED", "Too many requests");
        return this.fees.forWallet(account);
      });
      return {
        account,
        vaults: r.vaults.map(({ vault: v, holding, fee, changes }) => ({
          vault: v.address,
          trader: v.trader,
          traderX: this.traders.brief(v.trader),
          ...holding,
          fee,
          changes,
        })),
        unchecked: r.unchecked,
        time: Math.floor(this.s.now() / 1000),
        ...this.indexed(),
      };
    } catch (e) {
      throw e instanceof ApiError ? e : new ApiError(503, "DATA_UNAVAILABLE", errText(e).slice(0, 200));
    }
  }

  private cheapMode = (a: string): string | null => cheapMode(this.s, a);

  // --- admin panel

  private status = () => this.shared.get("status", 5000, () => inLane("public", () => this.buildStatus()));

  private async buildStatus() {
    const { s } = this,
      time = Math.floor(Date.now() / 1000),
      t0 = Date.now();
    let latencyMs: number | null = null;
    const [owner, rpc, gateway, archive, keeper] = await Promise.all([
      s.chain.owner().catch(() => null),
      s.chain.rpcHealth(),
      s.nado
        .status()
        .then((x) => {
          latencyMs = Date.now() - t0;
          return x;
        })
        .catch(() => "unreachable"),
      s.nado
        .oracle([2])
        .then(() => "ok")
        .catch(() => "unreachable"),
      s.chain.keeperInfo().catch(() => null),
    ]);
    const disk = s.disk(),
      lastTick = Number(s.db.kv("last_tick") ?? 0),
      lagSec = lastTick ? time - lastTick : null,
      kill = s.killSwitch();
    const head = Math.max(0, ...rpc.map((r) => r.block ?? 0)),
      idx = Number(this.indexer.cursor());
    return {
      disk,
      ok:
        !kill.active &&
        s.keeperFailures === 0 &&
        !disk?.low &&
        owner !== null &&
        this.indexer.lastError === null &&
        gateway === "active" &&
        rpc.some((r) => r.ok) &&
        lagSec !== null &&
        lagSec < Math.max(60, (s.cfg.keeperIntervalMs / 1000) * 5),
      time,
      dryRun: s.cfg.dryRun,
      chainId: s.cfg.chainId,
      owner,
      killSwitch: kill,
      keeper: {
        address: s.keys.keeper().address,
        authorised: keeper?.authorised ?? null,
        balanceWei: keeper?.balanceWei ?? null,
        quoteBalanceAssets: keeper?.quoteBalance ?? null,
        feeSpent24hAssets: s.db.feeSpent(s.now() - 86400_000),
        feeDailyCapAssets: s.cfg.keeperFeeDailyCap,
        feeVaultDailyCapAssets: s.cfg.keeperFeeVaultDailyCap,
        lastTick,
        lagSec,
        failures: s.keeperFailures,
        lastError: this.keeper.lastError,
      },
      indexer: {
        indexedToBlock: idx,
        headBlock: head || null,
        lagBlocks: head ? Math.max(0, head - idx) : null,
        lastError: this.indexer.lastError,
      },
      rpc,
      nado: { gateway, archive, latencyMs },
      approver: s.keys.approver().address,
      approverAuthorised: keeper
        ? keeper.relaySigner.toLowerCase() === s.keys.approver().address.toLowerCase()
        : null,
      vaults: s.db.vaults().map((v) => {
        const c = s.cache.get(v.address),
          m = this.keeper.state(v.address),
          e = s.db.events({ vault: v.address, names: ["EpochSettled"], limit: 1 })[0],
          w = s.db.events({ vault: v.address, names: ["WithdrawalSubmitted"], limit: 1 })[0];
        const reasons = [
          v.adminHalt && "ADMIN_HALT",
          v.cpFlag && "COUNTERPARTY",
          v.foreignFlag && "NOT_TRADED_FROM_RELAY",
          c?.unexpectedSigner && "UNEXPECTED_SIGNER",
          c?.hasIsolated && "ISOLATED_POSITION",
          c?.fillsUnconfirmed && "FILLS_UNCONFIRMED",
          c?.settleFailing && "SETTLE_FAILING",
          s.archiveDown() && "DATA_DEGRADED",
        ]
          .filter(Boolean)
          .map((code) => ({ code, message: String(code) }));
        return {
          vault: v.address,
          status: c?.snapshot.status ?? v.status,
          mode: this.cheapMode(v.address),
          reasons,
          ...this.deposits(v.address),
          setupStep: v.setupStep,
          lastSettleAt: e?.time ?? null,
          lastSettleEpoch: e?.epoch ?? null,
          pendingDepositAssets: c?.snapshot.pendingDepositAssets ?? null,
          pendingRedeemShares: c?.snapshot.pendingRedeemShares ?? null,
          nadoInFlight: c?.snapshot.inFlight ?? null,
          failedWithdrawal: m.failedWithdrawal,
          exitFunding: this.exits(v.address),
          forcedUnwind: this.unwinding(v.address),
          autoExitsWaiting: this.keeper.autoExits.waiting(v.address),
          lastWithdrawalAssets: w?.args.assets ?? null,
          lastWithdrawalAt: w?.time ?? null,
          lastError: v.lastError,
        };
      }),
      alerts: s.db.alerts(null, 50, OPERATOR_ONLY),
    };
  }

  // ------------------------------------------------------------------ POST

  private async post(u: URL, b: Record<string, unknown>, ip: string, self: string | null): Promise<unknown> {
    const p = u.pathname.split("/").filter(Boolean),
      { s } = this;
    if (p[0] === "v1" && p[1] === "vault-approvals" && p.length === 2)
      return s.approve(parseAddress(b.trader, "trader"), this.guard(ip));
    if (p[0] === "v1" && p[1] === "traders" && p[2] && p.length === 4) {
      const trader = parseAddress(p[2], "trader");
      if (p[3] === "x-challenge") {
        const handle = parseHandle(b.handle);
        if (handle === null)
          throw new BadRequest("handle must be an X handle: letters, digits and _, at most 15");
        return { ...this.traders.challenge(trader, handle), validForSec: CHALLENGE_SEC };
      }
      if (p[3] === "x-link") {
        const m = parseXLink(b.link),
          id = parseTweetUrl(b.tweetUrl);
        if (m.trader !== trader) throw new BadRequest("the trader in the message and in the URL differ");
        if (id === null) throw new BadRequest("tweetUrl must look like https://x.com/name/status/123");
        await this.traders.linkX(m, parseSignature(b.signature), id, this.guard(ip));
        return this.traders.profile(trader);
      }
    }
    if (p[0] === "v1" && p[1] === "admin" && p[2] === "trader-actions" && p.length === 3)
      return this.traders.admin(parseTraderAdminAction(b.action), parseSignature(b.signature));
    if (p[0] === "v1" && p[1] === "admin" && p[2] === "actions" && p.length === 3) {
      const v = await s.admin(parseAdminAction(b.action), parseSignature(b.signature));
      return {
        ok: true,
        killSwitch: s.killSwitch(),
        vault: v ? { vault: v.address, adminHalt: v.adminHalt, unwind: v.unwind } : null,
      };
    }
    if (p[0] === "v1" && p[1] === "vaults" && p[2] && p.length === 4) {
      const vault: Address = parseAddress(p[2], "vault"),
        signer = b.signer === undefined || b.signer === null ? undefined : parseAddress(b.signer, "signer");
      const same = (x: Address): void => {
        if (x !== vault) throw new BadRequest("the vault in the message and in the URL differ");
      };
      if (p[3] === "preview") return this.preview(b, vault, ip, self);
      if (p[3] === "cancels" && b.cancelAll !== undefined) {
        const c = parseCancelAll(b.cancelAll);
        same(c.vault);
        return { cancelled: await s.submitCancelAll(c, parseSignature(b.signature), signer) };
      }
      if (p[3] === "cancels") {
        const c = parseCancelIntent(b.cancel);
        same(c.vault);
        return { cancelled: await s.submitCancel(c, parseSignature(b.signature), signer) };
      }
      if (p[3] === "intents") {
        const i = parseOrderIntent(b.intent);
        same(i.vault);
        return this.answer(s.vault(vault), await s.submitIntent(i, parseSignature(b.signature), signer));
      }
      if (p[3] === "replaces") {
        const i = parseReplace(b.replace);
        same(i.vault);
        return this.answer(s.vault(vault), await s.submitReplace(i, parseSignature(b.signature), signer));
      }
      if (p[3] === "reverses") {
        const i = parseReverse(b.reverse);
        same(i.vault);
        return this.answer(s.vault(vault), await s.submitReverse(i, parseSignature(b.signature), signer));
      }
      if (p[3] === "ladders") {
        const i = parseLadder(b.ladder);
        same(i.vault);
        const r = await s.submitLadder(i, parseSignature(b.signature), signer);
        if (!r.accepted) throw new Rejected({ accepted: false, decision: r.decision });
        return {
          accepted: true,
          orders: r.orders.map((o) => orderView(o, s.market.symbol(o.productId), s.vault(vault).trader)),
          failed: i.count - r.orders.filter((o) => o.status !== "failed").length,
        };
      }
      if (p[3] === "closes" && b.closeAll !== undefined) {
        const i = parseCloseAll(b.closeAll);
        same(i.vault);
        return {
          results: (await s.submitCloseAll(i, parseSignature(b.signature), signer)).map((r) => ({
            productId: r.productId,
            accepted: r.order !== undefined,
            ...(r.order && {
              order: orderView(r.order, s.market.symbol(r.productId), s.vault(vault).trader),
            }),
            ...(r.decision && { decision: r.decision }),
            ...(r.error && { error: r.error }),
          })),
        };
      }
      if (p[3] === "closes") {
        const i = parseClose(b.close);
        same(i.vault);
        return this.answer(s.vault(vault), await s.submitClose(i, parseSignature(b.signature), signer));
      }
      if (p[3] === "triggers" && b.conditional !== undefined) {
        const i = parseConditional(b.conditional);
        same(i.vault);
        const t = await s.triggers!.armConditional(i, parseSignature(b.signature), signer);
        return triggerView(t, s.market.symbol(t.productId), []);
      }
      if (p[3] === "triggers") {
        const i = parseTrigger(b.trigger);
        same(i.vault);
        const t = await s.triggers!.arm(i, parseSignature(b.signature), signer);
        return triggerView(t, s.market.symbol(t.productId), []);
      }
      if (p[3] === "access") {
        const i = parseAccess(b.access);
        same(i.vault);
        return s.sessions!.access(i, parseSignature(b.signature), signer);
      }
      if (p[3] === "sessions") {
        if (signer) throw new ApiError(403, "NOT_THE_TRADER", "Only the wallet can authorise a session");
        const i = parseSession(b.session);
        same(i.vault);
        return s.sessions!.view(await s.sessions!.grant(i, parseSignature(b.signature)));
      }
    }
    if (
      p[0] === "v1" &&
      p[1] === "vaults" &&
      p[2] &&
      p[3] === "triggers" &&
      p[4] === "edit" &&
      p.length === 5
    ) {
      const i = parseTriggerEdit(b.edit);
      if (i.vault !== parseAddress(p[2], "vault"))
        throw new BadRequest("the vault in the message and in the URL differ");
      const t = await s.triggers!.edit(
        i,
        parseSignature(b.signature),
        b.signer === undefined || b.signer === null ? undefined : parseAddress(b.signer, "signer"),
      );
      return triggerView(t, s.market.symbol(t.productId), []);
    }
    if (
      p[0] === "v1" &&
      p[1] === "vaults" &&
      p[2] &&
      p[3] === "sessions" &&
      p[4] === "revoke" &&
      p.length === 5
    ) {
      const vault = parseAddress(p[2], "vault"),
        i = parseRevoke(b.revoke);
      if (i.vault !== vault) throw new BadRequest("the vault in the message and in the URL differ");
      return s.sessions!.revoke(
        i,
        parseSignature(b.signature),
        b.signer === undefined || b.signer === null ? undefined : parseAddress(b.signer, "signer"),
      );
    }
    throw new ApiError(404, "NOT_FOUND", "Unknown path");
  }

  private async answer(v: VaultRow, r: IntentResult): Promise<unknown> {
    if (!r.accepted) throw new Rejected({ accepted: false, decision: r.decision });
    return {
      accepted: true,
      order: orderView(r.order, this.s.market.symbol(r.order.productId), v.trader),
      decision: r.decision,
    };
  }
}

/** Anybody can send nonsense; it is answered, not logged. */
const parseUrl = (t = "/"): URL => {
  try {
    const u = new URL(t, "http://relay");
    decodeURIComponent(u.pathname);
    if (u.host === "relay") return u;
  } catch {
    /* below */
  }
  throw new BadRequest("malformed URL");
};

const approvalOf = (a: { origin: string; ms: number } | null): { origin: string; at: number } | null =>
  a ? { origin: a.origin, at: Math.floor(a.ms / 1000) } : null;

class Rejected extends Error {
  readonly body: unknown;

  constructor(body: unknown) {
    super("rejected");
    this.body = body;
  }
}

const limitOf = (u: URL, hi: number, d: number): number => {
  const n = Number(u.searchParams.get("limit") ?? d);
  if (!Number.isInteger(n) || n < 1) throw new BadRequest("limit must be a positive integer");
  return Math.min(n, hi);
};

const numOf = (u: URL, k: string, d: number): number => {
  const v = u.searchParams.get(k);
  if (v === null) return d;
  if (!/^\d{1,12}$/.test(v)) throw new BadRequest(`${k} must be unix seconds`);
  return Number(v);
};

const cursor = (e: EventRow): string => `${e.block}-${e.logIndex}`;

const cursorOf = (u: URL): { block: number; logIndex: number } | undefined => {
  const v = u.searchParams.get("before");
  if (v === null) return undefined;
  const m = /^(\d{1,12})-(\d{1,9})$/.exec(v);
  if (!m) throw new BadRequest("bad cursor");
  return { block: Number(m[1]), logIndex: Number(m[2]) };
};

export { orderIntentData };
