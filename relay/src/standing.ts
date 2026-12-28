/**
 * Limit orders that outlive an hour. Nado would keep an order for as long as it is told to, but then it would
 * also outlive our checks: if the relay died, it would stay there at an old price. So the trader's signed
 * order is kept here, and at Nado there is only ever one that lapses within the hour. It is renewed before
 * that, in one step with taking the old one back, and only if it passes every rule anew.
 */
import type { Hex } from "viem";
import type { Db, OrderRowDb, StandingRow, VaultRow } from "./db.ts";
import { ApiError } from "./errors.ts";
import { errText, log } from "./log.ts";
import { inLane } from "./nado/client.ts";
import { evaluateOrder, withoutOwn } from "./risk/engine.ts";
import { OrderType, type OpenOrder, type OrderRequest } from "./risk/types.ts";
import type { Actor, Service } from "./service.ts";
import { abs } from "./units.ts";

const TICK_MS = 5000,
  RENEW_SEC = 300,
  AGAIN_MS = 30_000,
  AT_ONCE = 5,
  FAILS = 3;

/** Refusals that say something about this moment, not about the order. */
const LATER: ReadonlySet<string> = new Set([
  "STALE_ORACLE",
  "STALE_BOOK",
  "STALE_ACCOUNT",
  "MARKET_CLOSED",
  "MARKET_STATUS",
  "PRICE_DISLOCATED",
  "SPREAD_TOO_WIDE",
  "ILLIQUID_VOLUME",
  "ILLIQUID_OI",
  "ILLIQUID_DEPTH",
  "ORDER_VS_DEPTH",
  "POSITION_VS_DEPTH",
  "POSITION_VS_OI",
  "SLIPPAGE",
  "THIN_POSITION",
  "THIN_TOTAL",
  "THIN_LOSS",
  "SMALL_MARKET_LIMIT",
  "VAULT_TOO_SMALL_FOR_MARKET",
  "REDUCE_ONLY_MODE",
  "ISOLATED_POSITION",
  "SELF_CROSS",
  "ORDER_RATE_DAY",
  "ORDER_RATE_MINUTE",
  "OPEN_ORDER_COUNT",
]);

export class Standing {
  private readonly s: Service;
  private readonly db: Db;
  private timer: NodeJS.Timeout | null = null;
  private readonly next = new Map<string, number>();
  private readonly busy = new Set<string>();

  constructor(s: Service) {
    this.s = s;
    this.db = s.db;
    s.standing = this;
  }

  start(): void {
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (e) {
        log.error("standing orders could not be checked", { error: errText(e) });
      }
    }, TICK_MS);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    for (let i = 0; i < 100 && this.busy.size; i++) await new Promise((r) => setTimeout(r, 100));
  }

  /** How long the order at Nado may live, and whether the rest of its life is ours to look after. */
  split(req: OrderRequest, nowMs: number): { req: OrderRequest; until: number | null } {
    const now = Math.floor(nowMs / 1000),
      { maxOrderTtlSec: most, maxStandingSec } = this.s.cfg.limits,
      rests = req.orderType === OrderType.LIMIT || req.orderType === OrderType.POST_ONLY;
    if (
      !rests ||
      req.reduceOnly ||
      req.expirationSec <= now + most ||
      req.expirationSec > now + maxStandingSec + 5
    )
      return { req, until: null };
    return { req: { ...req, expirationSec: now + most }, until: req.expirationSec };
  }

  /** Resting orders and those waiting to return count together. */
  room(vault: string, n = 1): boolean {
    const live = this.db.liveOrders(vault);
    return (
      live.filter((o) => o.orderType === OrderType.LIMIT || o.orderType === OrderType.POST_ONLY).length +
        this.db.liveStanding(vault).filter((t) => !live.some((o) => o.standingId === t.id)).length +
        n <=
      this.s.cfg.limits.maxOpenOrders
    );
  }

  row = (
    id: string,
    v: VaultRow,
    req: OrderRequest,
    until: number,
    actor: Pick<Actor, "owner" | "session">,
  ): StandingRow => ({
    id: id as Hex,
    vault: v.address,
    productId: req.productId,
    isBuy: req.isBuy,
    priceX18: req.priceX18,
    amountX18: req.amountX18,
    orderType: req.orderType,
    expiration: until,
    author: actor.owner,
    session: actor.session,
    status: "live",
    reason: null,
    digest: null,
    createdMs: this.s.now(),
  });

  // ------------------------------------------------------------------ the end of one

  /** Those that `ids` names, by their own id or by the digest of any order of theirs. */
  named = (vault: string, ids: readonly string[]): StandingRow[] => {
    const own = new Set(ids.map((d) => this.db.order(d)?.standingId ?? d));
    return this.db.liveStanding(vault).filter((t) => own.has(t.id));
  };

  end(list: StandingRow[], why: string): Hex[] {
    for (const t of list) {
      this.db.patchStanding(t.id, { status: "cancelled", reason: why });
      this.next.delete(t.id);
    }
    return list.map((t) => t.id);
  }

  /** What of them is on the book right now. */
  open = (vault: string, ids: readonly string[]): Hex[] =>
    this.db
      .liveOrders(vault)
      .filter((o) => o.standingId !== null && ids.includes(o.standingId))
      .map((o) => o.digest);

  endAll = (vault: string, which: (t: StandingRow) => boolean, why: string): Hex[] =>
    this.end(this.db.liveStanding(vault).filter(which), why);

  /** The keeper takes this order off the book. Whether it may come back depends on the reason. */
  pulled(digest: string, why: string): void {
    const t = this.db.standing(this.db.order(digest)?.standingId ?? "");
    if (
      t &&
      t.status !== "cancelled" &&
      !/reduce_only|market closed|no fresh oracle|loss limit|too small|beyond the limit/.test(why)
    )
      this.end([t], why);
  }

  // ------------------------------------------------------------------ keeping them alive

  /** Public for tests. */
  tick(): void {
    const now = this.s.now(),
      sec = Math.floor(now / 1000);
    for (const t of this.db.liveStanding()) {
      if (this.busy.has(t.id)) continue;
      const v = this.db.vault(t.vault),
        orders = this.db.ordersOfStanding(t.id),
        live = orders.filter((o) => o.status === "open" || o.status === "submitting"),
        last = orders.at(-1),
        filled = this.filled(orders);
      if (!v || v.status === "Closed" || v.status === "Closing") {
        this.end([t], "the vault is closing");
        continue;
      }
      if (this.s.gate?.refused(t.author)) {
        this.end([t], "the platform does not accept this trader any more");
        if (live.length)
          this.later(t, () =>
            this.s.cancel(
              v,
              live.map((o) => o.digest),
            ),
          );
        continue;
      }
      if (filled >= t.amountX18) {
        this.db.patchStanding(t.id, { status: "done" });
        continue;
      }
      if (live.length > 1) continue; // a renewal without an answer: reconcile() finds out which one lives
      if (live.length === 1) {
        const o = live[0]!;
        this.db.patchStanding(t.id, { status: "live", digest: o.digest });
        if (o.status !== "open" || o.expiration - sec > RENEW_SEC || o.expiration >= t.expiration) continue;
      } else {
        if (last?.status === "dry_run") {
          this.end([t], "dry run");
          continue;
        }
        if (t.expiration - sec < this.s.cfg.limits.minOrderTtlSec) {
          this.db.patchStanding(t.id, { status: "expired", digest: null });
          continue;
        }
        // Never confirmed: whether the trader still wants it is the trader's to say.
        if (orders.length === 1 && last!.status === "failed") {
          this.end([t], last!.reason ?? "Nado refused it");
          continue;
        }
        if (orders.length >= FAILS && orders.slice(-FAILS).every((o) => o.status === "failed")) {
          this.end([t], last!.reason ?? "Nado refused it");
          continue;
        }
        this.db.patchStanding(t.id, { status: "waiting", digest: null });
      }
      if (now < (this.next.get(t.id) ?? 0) || this.busy.size >= AT_ONCE || !this.s.nado.budget.hasRoom())
        continue;
      this.later(t, () => this.renew(t.id, v));
    }
  }

  private later(t: StandingRow, f: () => Promise<unknown>): void {
    this.busy.add(t.id);
    this.next.set(t.id, this.s.now() + AGAIN_MS);
    void inLane("keeper", () => this.s.lock(t.vault, f, 2))
      .catch((e: unknown) => {
        log.warn("a standing order could not be looked after; trying again", {
          vault: t.vault,
          id: t.id,
          error: errText(e).slice(0, 200),
        });
      })
      .finally(() => {
        this.busy.delete(t.id);
      });
  }

  idle = async (): Promise<void> => {
    while (this.busy.size) await new Promise((r) => setTimeout(r, 5));
  };

  private filled = (orders: OrderRowDb[]): bigint => orders.reduce((x, o) => x + this.s.heard(o), 0n);
  filledOf = (id: string): bigint => this.filled(this.db.ordersOfStanding(id));

  /** Holds the vault lock. Judged as if the old order were gone, like a replace. */
  private async renew(id: string, v: VaultRow): Promise<void> {
    const look = await this.s.look(v, this.db.standing(id)!.productId),
      t = this.db.standing(id)!;
    if (t.status !== "live" && t.status !== "waiting") return; // ended while we were reading
    const orders = this.db.ordersOfStanding(id),
      live = orders.filter((o) => o.status === "open" || o.status === "submitting"),
      old = live[0];
    let { ctx, book } = look,
      was: OpenOrder | undefined;
    if (live.length > 1) return;
    if (old) {
      was = ctx.account.openOrders.find((o) => o.digest === old.digest && o.resting);
      if (!was || was.reduceOnly) return;
      ctx = {
        ...ctx,
        account: { ...ctx.account, openOrders: ctx.account.openOrders.filter((o) => o !== was) },
      };
      book = withoutOwn(book, [was]);
    }
    const left = was ? abs(was.amountX18) : t.amountX18 - this.filled(orders),
      l = this.s.cfg.limits;
    if (left <= 0n) return;
    const req: OrderRequest = {
      productId: t.productId,
      isBuy: t.isBuy,
      priceX18: t.priceX18,
      amountX18: left,
      orderType: t.orderType as OrderRequest["orderType"],
      reduceOnly: false,
      expirationSec: Math.min(t.expiration, Math.floor(ctx.nowMs / 1000) + l.maxOrderTtlSec),
    };
    // It was counted when the trader sent it.
    const d = evaluateOrder(
        req,
        { ...ctx, history: { ...ctx.history, ordersLastMinute: 0, ordersLast24h: 0, pending: [] }, book },
        l,
      ),
      codes = d.violations.map((x) => x.code).join(" ");
    if (!d.ok) {
      if (d.violations.every((x) => LATER.has(x.code))) {
        this.db.patchStanding(id, { reason: codes });
        return;
      }
      const rest = d.violations.every((x) => x.code === "BELOW_MIN_NOTIONAL" || LATER.has(x.code));
      if (rest && old) return; // too small to be placed again; it may stay for as long as Nado has it
      this.end([t], codes);
      this.db.addRejection(
        v.address,
        id,
        t.productId,
        t.isBuy,
        d.violations,
        this.s.now(),
        t.author,
        "renewal",
      );
      if (old) await this.s.cancel(v, [old.digest]);
      return;
    }
    try {
      const o = await this.s.place(v, {
        id: `${id}:${orders.length + 1}`,
        source: "trader",
        req,
        oracleX18: ctx.markets.get(t.productId)!.oracleX18,
        refX18: d.metrics.referencePriceX18,
        thin: d.metrics.thin === true,
        actor: { owner: t.author, session: t.session },
        kind: "renewal",
        standingId: id,
        ...(was && { replaces: { digest: old!.digest, unfilled: was.amountX18 } }),
      });
      // taken back while it was on its way
      if (this.db.standing(id)!.status === "cancelled") {
        await this.s.cancel(v, [o.digest]);
        return;
      }
      if (o.status === "open") this.db.patchStanding(id, { status: "live", digest: o.digest, reason: null });
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
    }
  }
}
