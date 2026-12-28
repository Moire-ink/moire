/**
 * Take profit and stop loss, held here and not at Nado. Nado's trigger service would keep them alive without
 * the relay, but such an order is signed in advance with a fixed price: nobody can check it against the band
 * and the budgets at the moment it fires, a halt of the vault or the kill switch would not reach it, and
 * after a jump it would sell at a price nobody would accept today. Here every order a trigger sends is judged
 * like any other, at that moment. The price for it: nothing happens while the relay is down.
 */
import type { Address, Hex } from "viem";
import { PLAIN, type Db, type OrderRowDb, type TriggerRow, type VaultRow } from "./db.ts";
import { ApiError } from "./errors.ts";
import { errText, log } from "./log.ts";
import {
  messageHash,
  NOTHING,
  type ConditionalIntent,
  type TriggerEdit,
  type TriggerIntent,
} from "./messages.ts";
import { inLane } from "./nado/client.ts";
import {
  affordable,
  evaluateOrder,
  marketClass,
  onlyCost,
  openMarkets,
  sizeProblems,
  withoutOwn,
} from "./risk/engine.ts";
import type { Book, Decision, Market, OrderRequest } from "./risk/types.ts";
import { closeRequest, entryRequest } from "./terminal.ts";
import type { Context, Service } from "./service.ts";
import { abs, applyBps, max, min, pos, ratioBps } from "./units.ts";

const TICK_MS = 1000,
  PER_VAULT = 40,
  LONGEST_SEC = 30 * 86_400;

/** An oracle price older than this fires nothing. */
const PRICE_MS = 15_000;

/** Pause between two orders of one trigger, longer after a refusal. */
const AGAIN_MS = 3000,
  REFUSED_MS = 5000;

/**
 * A stop at work gives up after this much time in which it could really try: the relay was up, the vault not
 * halted, the market open and its prices fresh.
 */
const WORK_MS = 3_600_000,
  UNKNOWN_MS = 30_000;

/** Between two tries no more than this counts, and what counted is on disk within this. */
const TRY_MS = 15_000,
  NOTE_MS = 60_000;

const NOT_TRIED: ReadonlySet<string> = new Set([
  "STALE_ORACLE",
  "STALE_BOOK",
  "STALE_ACCOUNT",
  "MARKET_STATUS",
  "MARKET_CLOSED",
]);

/** A stop that has waited this long to learn what its entry bought is unusual: the operator hears of it. */
const WAITING_MS = 60_000,
  ASK_MS = 2000;

/** A stop entry is tried for this long, and the outcome of a stop's own order is waited for this long. */
const ENTRY_MS = 60_000,
  ARCHIVE_MS = 5000;

/**
 * Orders of all triggers of one vault within a minute. They have a pace of their own, so that a stop does not
 * wait because the trader has used up the vault's.
 */
const PER_MINUTE = 12;
/**
 * A position must be gone for this long before its triggers go, unless Nado and every order of ours say that
 * it is closed.
 */
const GONE_MS = 60_000;
/**
 * `reason` of a stop for the whole position that has closed it, while an entry without a stop is still
 * resting.
 */
const ENTRY_LEFT = "entry_left_open";
const bad = (m: string): ApiError => new ApiError(400, "BAD_INTENT", m);
const trails = (t: { trailBps: number; trailX18: bigint }): boolean => t.trailBps > 0 || t.trailX18 > 0n;

/** Where a trailing stop closes now, or where it starts to trail. */
export const stopPrice = (
  t: Pick<TriggerRow, "isBuy" | "priceX18" | "peakX18" | "trailBps" | "trailX18">,
): bigint => {
  if (t.peakX18 === null) return t.priceX18;
  const d = t.trailX18 || applyBps(t.peakX18, t.trailBps);
  return t.isBuy ? t.peakX18 + d : pos(t.peakX18 - d);
};

export class Triggers {
  private readonly s: Service;
  private readonly db: Db;
  private timer: NodeJS.Timeout | null = null;
  private busy: Promise<void> | null = null;
  private readonly next = new Map<string, number>();
  private readonly gone = new Map<string, number>();
  private readonly shots = new Map<string, number[]>();
  private readonly shooting = new Set<string>();
  /** When it last tried, and how much of the time since it fired counts; see WORK_MS. */
  private readonly tried = new Map<string, { ms: number; worked: number }>();
  private readonly asked = new Map<string, number>();
  /** Attached ones whose entry has traded. */
  private readonly begun = new Set<string>();

  constructor(s: Service) {
    this.s = s;
    this.db = s.db;
    s.triggers = this;
  }

  start(): void {
    this.timer = setInterval(() => {
      if (!this.busy)
        this.busy = this.tick()
          .catch((e: unknown) => log.error("triggers could not be checked", { error: errText(e) }))
          .finally(() => {
            this.busy = null;
          });
    }, TICK_MS);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.busy;
    for (let i = 0; i < 100 && this.shooting.size; i++) await new Promise((r) => setTimeout(r, 100));
  }

  /** The simple kind: closes at the market. */
  arm = (i: TriggerIntent, signature: Hex, signer?: Address): Promise<TriggerRow> => {
    if (i.triggerPriceX18 === 0n) return Promise.reject(bad("triggerPriceX18 must be positive"));
    return this.accept(
      "TriggerIntent",
      i,
      {
        ...i,
        reduceOnly: true,
        trailBps: 0,
        trailX18: 0n,
        shareBps: 0,
        limitPriceX18: 0n,
        attachedTo: NOTHING,
      },
      signature,
      signer,
    );
  };

  armConditional = (i: ConditionalIntent, signature: Hex, signer?: Address): Promise<TriggerRow> =>
    this.accept("ConditionalIntent", i, i, signature, signer);

  private async accept(
    type: "TriggerIntent" | "ConditionalIntent",
    signed: TriggerIntent | ConditionalIntent,
    i: ConditionalIntent,
    signature: Hex,
    signer?: Address,
  ): Promise<TriggerRow> {
    const v = this.s.vault(i.vault),
      actor = this.s.actor(v, signer),
      hash = messageHash(this.s.cfg.chainId, this.s.cfg.factory, type, signed as never),
      scope = `vault:${v.address}${actor.scope}`;
    await this.s.checkActor(actor, hash, signature);
    const id = this.s.requestId(actor, hash),
      old = this.db.trigger(id);
    if (old) return old;
    const fresh = (): void => {
      if (this.db.nonce(scope, i.nonce))
        throw new ApiError(409, "NONCE_USED", "This nonce was used for a different request");
    };
    fresh();
    this.times(i);
    const attached = i.attachedTo !== NOTHING;
    if (!i.reduceOnly && (i.amountX18 === 0n || i.shareBps || i.trailBps || i.trailX18 || attached))
      throw bad("A stop entry needs an amount, and takes no share, trailing distance or entry to attach to");
    if (!this.s.mayTrade(v.address, i.productId)) throw bad("Not in this vault's list of markets");
    const leave = this.s.admitIntent(v.address, i.productId);
    try {
      const { ctx, book } = await inLane("trader", () => this.s.look(v, i.productId), v.address),
        m = ctx.markets.get(i.productId),
        p = ctx.account.positions.find((x) => x.productId === i.productId)?.amountX18 ?? 0n;
      this.values(
        i,
        i.triggerAbove,
        m,
        attached &&
          this.entry(v.address, this.db.order(i.attachedTo)?.standingId ?? i.attachedTo).filled === 0n,
      );
      let entry: Hex | null = null;
      if (attached) {
        const at = this.db.order(i.attachedTo)?.standingId ?? i.attachedTo,
          e = this.entry(v.address, at),
          one = e.orders[0] ?? this.db.trigger(at);
        const own =
          one &&
          one.vault === v.address &&
          one.productId === i.productId &&
          one.isBuy !== i.isBuy &&
          !one.reduceOnly &&
          (!("source" in one) || one.source === "trader");
        if (!own)
          throw bad("attachedTo must be an entry order of this vault, in this market and on the other side");
        if (!e.alive && e.filled === 0n)
          throw new ApiError(409, "NO_POSITION", "The entry order ended without a fill");
        entry = at as Hex;
      } else if (
        i.reduceOnly &&
        !(p !== 0n && p > 0n !== i.isBuy) &&
        !this.opening(v.address, i, ctx.account.openOrders)
      )
        throw new ApiError(
          409,
          "NO_POSITION",
          "There is no position on the other side, and no open order that would make one",
        );
      this.s.still(v, actor);
      // Nothing is awaited from here on.
      fresh();
      if (this.db.liveTriggers(v.address).length >= PER_VAULT)
        throw new ApiError(409, "TOO_MANY_TRIGGERS", `At most ${PER_VAULT} per vault`);
      if (!i.reduceOnly) {
        const used = openMarkets(ctx.account, [
            ...this.s.waiting(v.address),
            ...this.db
              .liveOrders(v.address)
              .filter((o) => !o.reduceOnly)
              .map((o) => o.productId),
          ]),
          most = this.s.cfg.limits.maxOpenMarkets;
        if (!used.has(i.productId) && used.size >= most)
          throw new ApiError(
            409,
            "OPEN_MARKET_COUNT",
            `At most ${most} markets at a time, open orders and stop entries included`,
          );
        this.fits(v, i, ctx, book);
      }
      const t: TriggerRow = {
        ...PLAIN,
        id,
        vault: v.address,
        productId: i.productId,
        isBuy: i.isBuy,
        priceX18: i.triggerPriceX18,
        above: i.triggerAbove,
        amountX18: i.amountX18,
        slippageBps: i.slippageBps,
        expiration: Number(i.expiration),
        author: actor.owner,
        session: actor.session,
        status: "armed",
        reason: null,
        createdMs: this.s.now(),
        triggeredMs: null,
        targetX18: null,
        reduceOnly: i.reduceOnly,
        limitX18: i.limitPriceX18,
        shareBps: i.shareBps,
        trailBps: i.trailBps,
        trailX18: i.trailX18,
        attachedTo: entry,
        active: !attached && !trails(i),
      };
      this.db.tx(() => {
        this.db.useNonce(scope, i.nonce, id, null, this.s.now());
        this.db.addTrigger(t);
      });
      return t;
    } finally {
      leave();
    }
  }

  /**
   * Replaces the values of one that has not fired. What it closes, where it is attached and how far the price
   * has come stay.
   */
  async edit(e: TriggerEdit, signature: Hex, signer?: Address): Promise<TriggerRow> {
    const v = this.s.vault(e.vault),
      actor = this.s.actor(v, signer),
      hash = messageHash(this.s.cfg.chainId, this.s.cfg.factory, "TriggerEdit", e),
      scope = `vault:${v.address}${actor.scope}`,
      id = this.s.requestId(actor, hash);
    await this.s.checkActor(actor, hash, signature);
    const now = (): TriggerRow => {
      const t = this.db.trigger(e.id);
      if (!t || t.vault !== v.address) throw new ApiError(404, "NOT_FOUND", "Unknown conditional order");
      return t;
    };
    const seen = (): boolean => {
      const s = this.db.nonce(scope, e.nonce);
      if (s && s.hash !== id)
        throw new ApiError(409, "NONCE_USED", "This nonce was used for a different request");
      return s !== null;
    };
    if (seen()) return now();
    const armed = (): TriggerRow => {
      const t = now();
      if (t.status !== "armed")
        throw new ApiError(409, "TRIGGER_FIRED", `It is ${t.status} and cannot be changed any more`);
      return t;
    };
    const old = armed();
    this.times(e);
    if (!old.reduceOnly && (e.amountX18 === 0n || e.shareBps || e.trailBps || e.trailX18))
      throw bad("A stop entry needs an amount, and takes no share or trailing distance");
    const leave = this.s.admitIntent(v.address, old.productId);
    try {
      const { ctx, book } = await inLane("trader", () => this.s.look(v, old.productId), v.address);
      this.s.still(v, actor);
      if (seen()) return now();
      const t = armed();
      if (!t.reduceOnly && e.amountX18 > t.amountX18)
        this.fits(v, { ...t, amountX18: e.amountX18 }, ctx, book, t.id);
      this.values(e, t.above, ctx.markets.get(t.productId), t.attachedTo !== null && !this.begun.has(t.id));
      const trail = trails(e),
        had = trails(t);
      return this.db.tx(() => {
        this.db.useNonce(scope, e.nonce, id, null, this.s.now());
        return this.db.patchTrigger(t, {
          priceX18: e.triggerPriceX18,
          trailBps: e.trailBps,
          trailX18: e.trailX18,
          amountX18: e.amountX18,
          shareBps: e.shareBps,
          limitX18: e.limitPriceX18,
          slippageBps: e.slippageBps,
          expiration: Number(e.expiration),
          reason: null,
          // One that went back to armed begins anew: its size and what it closed belong to the values before.
          sizeX18: null,
          skip: this.db.ordersOfTrigger(t.id).length,
          workedMs: 0,
          ...(trail !== had && { peakX18: null, active: !trail && !t.attachedTo }),
        });
      });
    } finally {
      leave();
    }
  }

  /**
   * A stop entry counts for the size limits of small and thin markets from the start. It is judged again when
   * it fires.
   */
  private fits(
    v: VaultRow,
    t: { productId: number; isBuy: boolean; amountX18: bigint },
    was: Context,
    book: Book,
    but?: string,
  ): void {
    const ctx = this.s.withLocal(v.address, was),
      m = ctx.markets.get(t.productId),
      l = this.s.cfg.limits;
    if (!m) return;
    const own = withoutOwn(
        book,
        ctx.account.openOrders.filter((o) => o.productId === t.productId),
      ),
      why = sizeProblems(
        { ...t, rests: false },
        { ...ctx, history: { ...ctx.history, pending: ctx.history.pending!.filter((x) => x.id !== but) } },
        m,
        own,
        l,
      )[0];
    if (why) throw new ApiError(409, why.code, why.message);
    if (l.thinMarkets && marketClass(m, own, ctx.nowMs, l) === "thin")
      this.s.markThin(v.address, t.productId);
  }

  private times(i: { deadline: bigint; expiration: bigint }): void {
    const sec = Math.floor(this.s.now() / 1000),
      age = this.s.cfg.limits.maxIntentAgeSec;
    if (i.deadline < BigInt(sec))
      throw new ApiError(400, "INTENT_EXPIRED", "The deadline has passed; sign again");
    if (i.deadline > BigInt(sec + age + 5)) throw bad(`The deadline can be at most ${age} seconds ahead`);
    if (i.expiration <= BigInt(sec) || i.expiration > BigInt(sec + LONGEST_SEC + 5))
      throw bad("expiration can be at most 30 days ahead");
  }

  private values(
    i: Omit<TriggerEdit, "vault" | "id">,
    above: boolean,
    m: Market | undefined,
    /** Its entry has not traded, so the price may be anywhere. */
    early = false,
  ): void {
    const most = this.s.cfg.limits.takerBandBps,
      trail = trails(i);
    if (i.slippageBps < 1 || i.slippageBps > most) throw bad(`slippageBps must be 1 to ${most}`);
    if (i.shareBps > 10_000 || (i.shareBps && i.amountX18))
      throw bad("shareBps must be 1 to 10000, with amountX18 0");
    if (i.triggerPriceX18 === 0n && !trail) throw bad("triggerPriceX18 must be positive");
    if (!m || m.oracleX18 <= 0n)
      throw new ApiError(503, "DATA_UNAVAILABLE", "No price for this market right now");
    if (m.sizeIncrementX18 > 0n && i.amountX18 % m.sizeIncrementX18 !== 0n)
      throw bad("amountX18 must be a multiple of the market's size step");
    if (m.priceIncrementX18 > 0n && i.limitPriceX18 % m.priceIncrementX18 !== 0n)
      throw bad("limitPriceX18 must be a multiple of the market's price step");
    if (trail) {
      const bps = i.trailBps || ratioBps(i.trailX18, m.oracleX18);
      if ((i.trailBps && i.trailX18) || bps < 10 || bps > 5000)
        throw bad("Give trailBps or trailX18, a distance of 10 to 5000 bps");
      if (i.limitPriceX18) throw bad("A trailing stop closes at the market; it has no limit price");
    } else if (!early && this.met({ above, priceX18: i.triggerPriceX18 }, m.oracleX18))
      throw new ApiError(409, "TRIGGER_ALREADY_MET", "The price is there already");
  }

  /** Something of the trader's that would make the position which `t` closes. */
  private opening = (
    vault: string,
    t: { productId: number; isBuy: boolean },
    open: readonly { productId: number; amountX18: bigint; reduceOnly: boolean }[] = [],
  ): boolean =>
    open.some((o) => o.productId === t.productId && !o.reduceOnly && o.amountX18 > 0n !== t.isBuy) ||
    [...this.db.liveOrders(vault).filter((o) => !this.s.accounted(o)), ...this.db.liveStanding(vault)].some(
      (o) => o.productId === t.productId && !("reduceOnly" in o && o.reduceOnly) && o.isBuy !== t.isBuy,
    );

  /**
   * The entry a conditional order is attached to: by the digest of an order, or the id of a standing order or
   * a stop entry. `sure`: it is known of each order how much has traded, from the book, the archive, the
   * stream, a cancel or the position itself.
   */
  private entry(
    vault: string,
    key: string,
    ctx?: Context,
  ): { orders: OrderRowDb[]; filled: bigint; alive: boolean; sure: boolean } {
    const one = this.db.order(key),
      orders = one
        ? [one]
        : [
            ...new Map(
              [...this.db.ordersOfStanding(key), ...this.db.ordersOfTrigger(key)].map((o) => [o.digest, o]),
            ).values(),
          ],
      standing = this.db.standing(key)?.status,
      stop = this.db.trigger(key)?.status;
    let filled = 0n,
      sure = true;
    for (const o of orders) {
      const there = ctx?.account.openOrders.find((x) => x.digest === o.digest && x.resting && !x.local),
        heard = this.s.heard(o);
      if (ctx && !there && !this.s.accounted(o)) sure = false;
      filled += max(heard, there ? o.amountX18 - abs(there.amountX18) : 0n);
    }
    return {
      orders,
      filled,
      sure,
      alive:
        orders.some(
          (o) => (o.status === "open" || o.status === "submitting") && this.s.heard(o) < o.amountX18,
        ) ||
        standing === "live" ||
        standing === "waiting" ||
        stop === "armed" ||
        stop === "working",
    };
  }

  /** Returns the ids that were live triggers of this vault. */
  cancel(vault: string, ids: Hex[], why: string): Hex[] {
    const mine = ids
      .map((id) => this.db.trigger(id))
      .filter(
        (t): t is TriggerRow =>
          t !== null && t.vault === vault && (t.status === "armed" || t.status === "working"),
      );
    for (const t of mine) this.db.patchTrigger(t, { status: "cancelled", reason: why });
    return mine.map((t) => t.id);
  }

  private met = (t: Pick<TriggerRow, "above" | "priceX18">, oracle: bigint): boolean =>
    t.above ? oracle >= t.priceX18 : oracle <= t.priceX18;

  private reached = (t: TriggerRow, oracle: bigint): boolean =>
    trails(t)
      ? t.peakX18 !== null && this.met({ above: t.isBuy, priceX18: stopPrice(t) }, oracle)
      : this.met(t, oracle);

  /**
   * A stop entry that was taken back while its order was on its way: the order goes as well. Tried again
   * until Nado has said so, also after a start.
   */
  private strays(now: number): void {
    for (const o of this.db.strayOrders()) {
      const id = o.triggerId!,
        v = this.db.vault(o.vault);
      if (!v || this.shooting.has(id) || now < (this.next.get(id) ?? 0)) continue;
      this.next.set(id, now + AGAIN_MS);
      this.shooting.add(id);
      void inLane("keeper", () => this.s.lock(v.address, () => this.unwanted(v, this.db.order(o.digest)!), 1))
        .catch((e: unknown) =>
          log.warn("the order of a cancelled stop entry could not be cancelled; trying again", {
            vault: v.address,
            id,
            error: errText(e).slice(0, 200),
          }),
        )
        .finally(() => {
          this.shooting.delete(id);
        });
    }
  }

  private async unwanted(v: VaultRow, o: OrderRowDb): Promise<void> {
    if (o.standingId)
      this.s.standing?.endAll(
        v.address,
        (x) => x.id === o.standingId,
        this.db.trigger(o.triggerId!)?.reason ?? "taken back",
      );
    if (o.status === "open" || o.status === "submitting") await this.s.cancel(v, [o.digest]);
  }

  /** One look at all of them. Public for tests. */
  async tick(): Promise<void> {
    const now = this.s.now(),
      live: TriggerRow[] = [];
    this.strays(now);
    for (let t of this.db.liveTriggers()) {
      const v = this.db.vault(t.vault),
        end = (reason: string): void => {
          this.db.patchTrigger(t, { status: "cancelled", reason });
        };
      if (!v || v.status === "Closed") {
        end("the vault is closed");
        continue;
      }
      if (
        t.expiration * 1000 <= now &&
        (t.status === "armed" || (t.reduceOnly && t.limitX18 > 0n && !this.shooting.has(t.id)))
      ) {
        this.db.patchTrigger(t, { status: "expired" });
        continue;
      }
      if (!t.reduceOnly && t.status === "armed") {
        if (v.status === "Closing") {
          end("the vault is closing");
          continue;
        }
        if (this.s.gate?.refused(t.author)) {
          end("the platform does not accept this trader any more");
          continue;
        }
      } else if (t.status === "armed") {
        if (t.attachedTo && !this.begun.has(t.id)) {
          const e = this.entry(v.address, t.attachedTo);
          if (e.filled > 0n) {
            this.begun.add(t.id);
            if (!trails(t)) t = this.db.patchTrigger(t, { active: true });
          } else if (!e.alive) {
            end("entry_ended");
            continue;
          }
        } else if (this.orphan(v, t, now)) {
          this.begun.delete(t.id);
          end("position_closed");
          continue;
        }
      }
      // It may wait at its limit for days, so nobody else would notice.
      else if (t.reduceOnly && t.limitX18 > 0n && !this.shooting.has(t.id) && this.orphan(v, t, now)) {
        this.db.patchTrigger(
          t,
          this.db.ordersOfTrigger(t.id).length
            ? { status: "done", reason: null }
            : { status: "cancelled", reason: "position_closed" },
        );
        continue;
      }
      live.push(t);
    }
    if (!live.length) return;
    const ids = [...new Set(live.map((t) => t.productId))],
      may = this.s.nado.budget;
    // Somebody's stop is worth the keeper's quota when the other is used up.
    const markets = await inLane(may.warm(5) ? "warm" : "keeper", async () => {
      await this.s.market.warm(ids, () => true);
      return this.s.market.markets(ids);
    });
    for (const old of live) {
      const m = markets.get(old.productId),
        usable = m !== undefined && now - m.oracleTimeMs <= PRICE_MS;
      let t = this.db.trigger(old.id)!,
        work = (): Promise<void> => (t.reduceOnly ? this.shoot(t.id) : this.enter(t.id));
      if (t.status === "armed") {
        if (!usable) continue;
        const waits = t.attachedTo !== null && !this.begun.has(t.id);
        if (trails(t) && !waits) t = this.trail(t, m.oracleX18);
        if (!this.reached(t, m.oracleX18)) continue;
        if (waits) {
          if (!this.mayHaveTraded(t, m.oracleX18)) continue;
          work = () => this.probe(t.id);
        } else if (t.reduceOnly && !t.attachedTo && !this.holds(t) && !this.halted(t.vault)) {
          if (this.s.live?.ready(t.vault, t.productId)) this.next.delete(t.id);
          work = () => this.arrive(t.id);
        } else {
          if (this.halted(t.vault)) {
            // A position is worth closing later as well. An entry is not: its moment has passed.
            if (!t.reduceOnly && this.s.cache.has(t.vault))
              this.db.patchTrigger(t, { status: "failed", triggeredMs: now, reason: "VAULT_HALTED" });
            continue;
          }
          this.next.delete(t.id);
          t = this.fire(t);
        }
      } else if (t.status !== "working") continue;
      else if (!t.reduceOnly) {
        if (
          now - (t.triggeredMs ?? now) > ENTRY_MS &&
          !this.shooting.has(t.id) &&
          !this.db.ordersOfTrigger(t.id).length
        ) {
          this.db.patchTrigger(t, {
            status: "failed",
            reason: t.reason ?? "no order could be sent within a minute",
          });
          continue;
        }
      } else if (
        t.limitX18 === 0n &&
        !this.shooting.has(t.id) &&
        (this.tried.get(t.id)?.worked ?? t.workedMs) > WORK_MS
      ) {
        this.tried.delete(t.id);
        this.db.patchTrigger(t, {
          status: "failed",
          reason: t.reason ?? "the position could not be closed at a protected price in an hour of trying",
        });
        this.db.alert(
          Math.floor(now / 1000),
          t.vault,
          "TRIGGER_UNFILLED",
          `A take profit or stop loss in market ${t.productId} has tried for an hour and could not close its position at a protected price. It has given up; what is left of the position is still open`,
        );
        continue;
      }
      if (now < (this.next.get(t.id) ?? 0) || this.shooting.has(t.id)) continue;
      // The book is never further from the oracle than this, so there is nothing to ask it.
      if (
        t.status === "working" &&
        t.reduceOnly &&
        t.limitX18 > 0n &&
        this.db.ordersOfTrigger(t.id).every((o) => o.status !== "submitting") &&
        (!usable || this.far(t, m.oracleX18))
      )
        continue;
      this.shooting.add(t.id);
      // Not awaited: one vault that waits for Nado must not hold up the stops of the others.
      void inLane("keeper", () => this.s.lock(t.vault, work, 1))
        .catch((e: unknown) => {
          this.next.set(t.id, this.s.now() + AGAIN_MS);
          log.warn("a trigger's order could not be sent; trying again", {
            vault: t.vault,
            id: t.id,
            error: errText(e).slice(0, 200),
          });
        })
        .finally(() => {
          this.shooting.delete(t.id);
        });
    }
  }

  private far(t: TriggerRow, oracle: bigint): boolean {
    const d = applyBps(oracle, this.s.cfg.limits.maxDislocationBps);
    return t.isBuy ? oracle - d > t.limitX18 : oracle + d < t.limitX18;
  }

  /** Whether the price has been where the entry could trade; else there is nothing to ask Nado. */
  private mayHaveTraded(t: TriggerRow, oracle: bigint): boolean {
    const d = applyBps(oracle, this.s.cfg.limits.maxDislocationBps);
    return this.entry(t.vault, t.attachedTo!).orders.some(
      (o) =>
        (o.status === "open" || o.status === "submitting") &&
        (o.isBuy ? oracle - d <= o.priceX18 : oracle + d >= o.priceX18),
    );
  }

  /** The best price so far, on disk once it is a basis point better. */
  private trail(t: TriggerRow, oracle: bigint): TriggerRow {
    if (t.peakX18 === null)
      return t.priceX18 === 0n || this.met(t, oracle)
        ? this.db.patchTrigger(t, { peakX18: oracle, active: true })
        : t;
    const better = t.isBuy ? t.peakX18 - oracle : oracle - t.peakX18;
    return better > 0n && better >= applyBps(t.peakX18, 1) ? this.db.patchTrigger(t, { peakX18: oracle }) : t;
  }

  /** For tests: until everything that was started has ended. */
  idle = async (): Promise<void> => {
    while (this.shooting.size) await new Promise((r) => setTimeout(r, 5));
  };

  private halted = (vault: string): boolean => {
    const v = this.s.vault(vault),
      c = this.s.cache.get(vault);
    return this.s.killSwitch().active || v.adminHalt || v.cpFlag || !c || c.unexpectedSigner;
  };

  /** Its position is gone, by the fills we know, and nothing is open that would bring it back. */
  private orphan(v: VaultRow, t: TriggerRow, now: number): boolean {
    const p = this.s.known(v.address).get(t.productId) ?? 0n,
      needed =
        (p !== 0n && p > 0n !== t.isBuy) ||
        this.opening(v.address, t) ||
        (t.attachedTo !== null && this.entry(v.address, t.attachedTo).alive);
    if (needed) {
      this.gone.delete(t.id);
      return false;
    }
    if (this.s.flat(v.address, t.productId)) return (this.gone.delete(t.id), true);
    const since = this.gone.get(t.id) ?? now;
    this.gone.set(t.id, since);
    if (now - since < GONE_MS) return false;
    this.gone.delete(t.id);
    return true;
  }

  /**
   * The price is there before we have heard of a fill of the entry. Nado knows more than the archive does.
   */
  private async probe(id: string): Promise<void> {
    this.next.set(id, this.s.now() + AGAIN_MS);
    const { vault, productId } = this.db.trigger(id)!,
      { ctx } = await this.s.look(this.s.vault(vault), productId),
      t = this.db.trigger(id)!,
      p = ctx.account.positions.find((x) => x.productId === productId)?.amountX18 ?? 0n,
      e = this.entry(vault, t.attachedTo!, ctx);
    if (t.status !== "armed" || p === 0n || p > 0n === t.isBuy) return;
    if (e.filled > 0n || !e.sure) {
      this.begun.add(id);
      this.next.delete(id);
      if (!trails(t)) this.db.patchTrigger(t, { active: true });
    }
  }

  /** Whether there is, for all we know, something it could close. */
  private holds = (t: TriggerRow): boolean => {
    const p = this.s.known(t.vault).get(t.productId) ?? 0n;
    return p !== 0n && p > 0n !== t.isBuy;
  };

  /**
   * The price is there and the position is not: an order that would make it may trade any moment, or has just
   * done so.
   */
  private async arrive(id: string): Promise<void> {
    this.next.set(id, this.s.now() + AGAIN_MS);
    const { vault, productId } = this.db.trigger(id)!,
      { ctx } = await this.s.look(this.s.vault(vault), productId),
      p = ctx.account.positions.find((x) => x.productId === productId)?.amountX18 ?? 0n,
      m = ctx.markets.get(productId);
    let t = this.db.trigger(id)!;
    if (
      t.status !== "armed" ||
      p === 0n ||
      p > 0n === t.isBuy ||
      !m ||
      this.s.now() - m.oracleTimeMs > PRICE_MS
    )
      return;
    // It may have been edited, and the price may have moved, while Nado was asked.
    if (trails(t)) t = this.trail(t, m.oracleX18);
    if (!this.reached(t, m.oracleX18)) return;
    this.next.delete(id);
    this.fire(t);
    await this.shoot(id);
  }

  private fire(t: TriggerRow): TriggerRow {
    log.info("trigger fires", { vault: t.vault, id: t.id, productId: t.productId });
    this.tried.delete(t.id);
    return this.db.patchTrigger(t, { status: "working", triggeredMs: this.s.now(), workedMs: 0 });
  }

  /**
   * It has come as far as an order, or as a refusal of this very order. Pauses in which that was impossible
   * do not count.
   */
  private worked(t: TriggerRow): void {
    const now = this.s.now(),
      was = this.tried.get(t.id),
      worked = (was?.worked ?? t.workedMs) + (was ? Math.min(TRY_MS, now - was.ms) : 0);
    this.tried.set(t.id, { ms: now, worked });
    if (worked - t.workedMs >= NOTE_MS) this.db.patchTrigger(t, { workedMs: worked });
  }

  /**
   * The one order of a stop entry. Holds the vault lock. It is judged like any new order; nothing that was
   * sent is ever sent again.
   */
  private async enter(id: string): Promise<void> {
    const t = this.db.trigger(id);
    if (!t || t.status !== "working") return;
    const fail = (reason: string): void => {
      this.next.delete(id);
      this.db.patchTrigger(this.db.trigger(id)!, { status: "failed", reason });
    };
    const sent = this.db.ordersOfTrigger(id)[0];
    if (sent) {
      this.db.patchTrigger(
        t,
        sent.status === "failed"
          ? { status: "failed", reason: sent.reason }
          : { status: "done", reason: null, standingId: sent.standingId as Hex | null },
      );
      return;
    }
    if (this.halted(t.vault)) return fail("VAULT_HALTED");
    const v = this.s.vault(t.vault),
      l = this.s.cfg.limits,
      { ctx, book } = await this.s.look(v, t.productId),
      m = ctx.markets.get(t.productId);
    if (!m || this.db.trigger(id)?.status !== "working") return; // taken back while we were reading
    const whole = entryRequest(ctx, book, m, t, l),
      { req, until } = this.s.split(whole, ctx.nowMs),
      now = this.s.now();
    // First come, first served: the others are judged when they fire, with this one in place.
    const d = evaluateOrder(req, { ...ctx, history: { ...ctx.history, pending: [] }, book }, l);
    if (!d.ok) {
      this.next.set(id, now + REFUSED_MS);
      const codes = d.violations.map((x) => x.code).join(" ");
      if (codes !== t.reason)
        this.db.tx(() => {
          this.db.addRejection(v.address, id, t.productId, t.isBuy, d.violations, now, t.author, "trigger");
          this.db.patchTrigger(t, { reason: codes });
        });
      return;
    }
    if (until !== null && !this.s.standing!.room(v.address)) return fail("TOO_MANY_ORDERS");
    if (this.s.gate?.refused(t.author)) return fail("the platform does not accept this trader any more");
    try {
      const o = await this.s.place(v, {
        id,
        source: "trader",
        req,
        oracleX18: m.oracleX18,
        refX18: d.metrics.referencePriceX18,
        thin: d.metrics.thin === true,
        actor: { owner: t.author, session: t.session },
        kind: "trigger",
        triggerId: id,
        until,
      });
      this.next.delete(id);
      const at = this.db.trigger(id)!;
      // taken back while its order was on its way
      if (at.status !== "working") {
        this.db.patchTrigger(at, { standingId: o.standingId as Hex | null });
        return await this.unwanted(v, this.db.order(o.digest)!);
      }
      this.db.patchTrigger(
        at,
        o.status === "failed"
          ? { status: "failed", reason: o.reason }
          : {
              status: "done",
              reason: this.s.cfg.dryRun ? "dry run" : null,
              standingId: o.standingId as Hex | null,
            },
      );
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      fail(e.message);
    }
  }

  /**
   * What of these orders has traded: `most` counts everything whose fate is open as traded. `since`: when the
   * youngest of those was sent, null if there is none.
   */
  private traded(orders: OrderRowDb[]): { most: bigint; since: number | null } {
    let most = 0n,
      since: number | null = null;
    for (const o of orders)
      if (this.s.accounted(o)) most += this.s.heard(o);
      else {
        most += o.amountX18;
        since = Math.max(since ?? 0, o.createdMs);
      }
    return { most, since };
  }

  /**
   * What belongs to a stop: its share, less what it has closed itself. Nothing else is remembered, so
   * whatever else happens to the position in the meantime, another stop, a close by hand, a new entry, can
   * neither end it early nor make it close more.
   * - attached: what its entry bought, or a part of that, and never more than the others attached to the same
   * entry have left of it;
   * - with an amount or a share of the position: that size, fixed when it first fires;
   * - else null: the whole position, whatever it is.
   * Orders of stops whose fate is not known yet count as traded, and of an entry only what has traded for
   * certain: it errs on the side of closing too little, `unknownSince` and `entrySure` say to look again, and
   * the rest follows when it is known. `most`: the other way round for the entry.
   */
  private share(
    t: TriggerRow,
    position: bigint,
    step: bigint,
    ctx: Context,
    most = false,
  ): { leftX18: bigint | null; unknownSince: number | null; entrySure: boolean } {
    const all = this.db.ordersOfTrigger(t.id),
      own = this.traded(all.slice(t.skip)),
      up = (n: bigint): bigint => (step > 0n && n % step !== 0n ? n - (n % step) + step : n),
      whole = t.amountX18 === 0n && t.shareBps === 0;
    if (!t.attachedTo) {
      if (whole) return { leftX18: null, unknownSince: null, entrySure: true };
      const size =
        t.sizeX18 ??
        (t.amountX18 ||
          up((pos(position - this.others(t, position, step, ctx)) * BigInt(t.shareBps)) / 10_000n));
      return { leftX18: pos(size - own.most), unknownSince: own.since, entrySure: true };
    }
    const e = this.entry(t.vault, t.attachedTo, ctx),
      mates = this.traded(
        this.db
          .triggersOf(t.vault, t.attachedTo)
          .filter((x) => x.id !== t.id)
          .flatMap((x) => this.db.ordersOfTrigger(x.id)),
      );
    const bought =
        e.sure || !most
          ? e.filled
          : e.orders.reduce((n, o) => n + (this.s.accounted(o) ? this.s.heard(o) : o.amountX18), 0n),
      rest = pos(bought - mates.most - this.traded(all).most);
    const size = whole ? null : t.amountX18 || up((bought * BigInt(t.shareBps)) / 10_000n),
      since = mates.since === null && own.since === null ? null : Math.max(mates.since ?? 0, own.since ?? 0);
    return {
      leftX18: size === null ? rest : min(rest, pos(size - own.most)),
      unknownSince: since,
      entrySure: e.sure,
    };
  }

  /** What the others that have fired in this market still have to close. */
  private others = (t: TriggerRow, position: bigint, step: bigint, ctx: Context): bigint =>
    this.db
      .liveTriggers(t.vault)
      .filter(
        (x) =>
          x.id !== t.id &&
          x.reduceOnly &&
          x.productId === t.productId &&
          x.status === "working" &&
          (x.attachedTo !== null || x.shareBps === 0 || x.sizeX18 !== null),
      )
      .reduce((n, x) => n + min(position, this.share(x, position, step, ctx, true).leftX18 ?? position), 0n);

  /**
   * Whether another stop watches over what the resting orders in this market may still open: one that would
   * act on a loss, for whatever there is or for one of them.
   */
  private covered = (t: TriggerRow): boolean => {
    const loss = (x: TriggerRow): boolean => trails(x) || x.above === x.isBuy,
      stops = this.db
        .liveTriggers(t.vault)
        .filter(
          (x) =>
            x.id !== t.id && x.reduceOnly && x.productId === t.productId && x.isBuy === t.isBuy && loss(x),
        );
    if (stops.some((x) => !x.attachedTo)) return true;
    const open = [
      ...this.db
        .liveOrders(t.vault)
        .filter((o) => !o.reduceOnly && !this.s.accounted(o))
        .map((o) => ({ ...o, key: o.standingId ?? o.digest })),
      ...this.db.liveStanding(t.vault).map((o) => ({ ...o, key: o.id as string })),
    ].filter((o) => o.productId === t.productId && o.isBuy !== t.isBuy);
    return open.every((o) =>
      stops.some((x) => x.attachedTo === o.key || ("triggerId" in o && x.attachedTo === o.triggerId)),
    );
  };

  /**
   * The price is there, and what the entry bought is not known: it has left the book, no stream told of it,
   * and the position leaves more than one answer. The archive has the trades a second or a few later, so it
   * is asked at once instead of at the keeper's next pass. What it has is certain and is closed without
   * waiting for more; taking the entry as filled instead could close what other orders have bought.
   */
  private async learn(v: VaultRow, t: TriggerRow, later: (ms: number) => void): Promise<void> {
    const now = this.s.now();
    later(1000);
    if (now - (t.triggeredMs ?? now) >= WAITING_MS)
      this.db.alert(
        Math.floor(now / 1000),
        v.address,
        "STOP_WAITS_FOR_FILLS",
        `A take profit or stop loss in market ${t.productId} has fired, but Nado does not say how much its entry has bought. What is certain is closed; the rest waits for Nado's archive. Close the position by hand if it should not wait`,
      );
    if (now < (this.asked.get(v.address) ?? 0) + ASK_MS || this.s.archiveSkip()) return;
    this.asked.set(v.address, now);
    try {
      if (await this.s.ingestFills(v)) this.next.delete(t.id);
    } catch (e) {
      this.s.archiveFailed();
      log.warn("a stop could not ask Nado's archive", { vault: v.address, error: errText(e).slice(0, 200) });
    }
  }

  /** One order towards the goal. Holds the vault lock; everything is read again. */
  private async shoot(id: string): Promise<void> {
    let t = this.db.trigger(id);
    if (!t || t.status !== "working" || this.halted(t.vault)) return;
    const v = this.s.vault(t.vault),
      sent = this.db.ordersOfTrigger(id),
      last: OrderRowDb | undefined = sent.at(-1),
      l = this.s.cfg.limits,
      later = (ms: number): void => {
        this.next.set(id, this.s.now() + ms);
      };
    if (last?.status === "submitting" && this.s.now() < last.recvMs + 1000) return; // it may still arrive
    const { ctx, book } = await this.s.look(v, t.productId),
      p = ctx.account.positions.find((x) => x.productId === t!.productId)?.amountX18 ?? 0n,
      m = ctx.markets.get(t.productId),
      there = p !== 0n && p > 0n !== t.isBuy;
    t = this.db.trigger(id);
    if (!m || t?.status !== "working") return; // taken back while we were reading
    const over = (why = "position_closed", note: string | null = null): void => {
      this.next.delete(id);
      this.tried.delete(id);
      this.db.patchTrigger(
        this.db.trigger(id)!,
        sent.length ? { status: "done", reason: note } : { status: "cancelled", reason: why },
      );
    };
    if (t.attachedTo) {
      // The rest of the entry must not open anew what is being closed.
      const open = this.entry(v.address, t.attachedTo, ctx)
        .orders.filter((o) =>
          ctx.account.openOrders.some((x) => x.digest === o.digest && x.resting && !x.local),
        )
        .map((o) => o.digest);
      this.s.standing?.endAll(
        v.address,
        (x) => x.id === t!.attachedTo,
        "a take profit or stop loss of it has fired",
      );
      if (open.length) {
        await this.s.cancel(v, open);
        return later(500);
      }
    }
    const { leftX18, unknownSince, entrySure } = this.share(t, there ? abs(p) : 0n, m.sizeIncrementX18, ctx),
      sure = entrySure && unknownSince === null,
      now0 = this.s.now();
    if (sure && leftX18 === 0n && (there || t.attachedTo || t.sizeX18 !== null)) return over();
    if (!there) {
      // Its position may be on its way: an entry that has left the book and is accounted for nowhere, or an
      // order that can still open it.
      if (!entrySure) return this.learn(v, t, later);
      if (
        !t.attachedTo &&
        this.opening(
          v.address,
          t,
          ctx.account.openOrders.filter((o) => !o.local),
        )
      ) {
        // One for the whole position has done its work once that is closed; what a resting order buys later
        // is another position. An order of its own whose outcome is not known yet counts as having closed it.
        // With a size of its own it goes on until that is closed, and one that closed nothing waits.
        if (
          t.amountX18 === 0n &&
          t.shareBps === 0 &&
          sent.slice(t.skip).some((o) => !this.s.accounted(o) || this.s.heard(o) > 0n)
        )
          return over(undefined, this.covered(t) ? null : ENTRY_LEFT);
        later(AGAIN_MS);
        this.db.patchTrigger(t, { status: "armed", triggeredMs: null, reason: null });
        return;
      }
      return over();
    }
    if (!entrySure && leftX18 === 0n) return this.learn(v, t, later);
    if (!sure && (leftX18 === 0n || (unknownSince !== null && now0 - unknownSince < ARCHIVE_MS)))
      return later(1000);
    if (!t.attachedTo && t.sizeX18 === null && t.shareBps) t = this.db.patchTrigger(t, { sizeX18: leftX18 });
    const left = leftX18 === null ? abs(p) : min(abs(p), leftX18),
      slow: typeof ctx = { ...ctx, history: { ...ctx.history, ordersLastMinute: 0 } };
    const ask = (bps: number): OrderRequest | null => {
      const r = left > 0n ? closeRequest(ctx, book, t!.productId, left, bps) : null;
      return r && t!.limitX18 > 0n
        ? { ...r, priceX18: r.isBuy ? min(r.priceX18, t!.limitX18) : max(r.priceX18, t!.limitX18) }
        : r;
    };
    let req = ask(t.limitX18 > 0n ? l.takerBandBps : t.slippageBps);
    if (!req) return sure ? over("TOO_SMALL") : later(1000);
    const at = { ...slow, book },
      judged = (o: OrderRequest): Decision => evaluateOrder(o, at, l);
    // An order of ours whose outcome is not known yet holds its part of the budget; it is worth waiting for.
    const wait = (): boolean => {
      const yes = last !== undefined && !this.s.accounted(last) && this.s.now() - last.createdMs < UNKNOWN_MS;
      if (yes) later(1000);
      return yes;
    };
    // The vault's budget for bad prices does not pay for all of it at that slippage: as much as it does pay
    // for, at a better price or a part of it, and the rest with the next order. Once nothing is left, only at
    // a price that costs nothing against the reference.
    let d = judged(req),
      spent: string | null = null;
    const fit = (): boolean => {
      const less = affordable(req!, at, l);
      if (less?.amountX18 !== req!.amountX18 && wait()) return false;
      if (!less) spent = d.violations[0]!.code;
      req = less ?? ask(0)!;
      d = judged(req);
      return true;
    };
    if (onlyCost(d) && !fit()) return;
    // The trader's own order on the other side must not keep a stop from working. It would only open again
    // what the stop closes.
    if (d.violations.some((x) => x.code === "SELF_CROSS")) {
      const way = this.db
        .liveOrders(v.address)
        .filter(
          (o) =>
            o.source === "trader" &&
            o.productId === t!.productId &&
            o.isBuy !== req!.isBuy &&
            (req!.isBuy ? o.priceX18 <= req!.priceX18 : o.priceX18 >= req!.priceX18),
        )
        .map((o) => o.digest);
      if (way.length) {
        await this.s.cancel(v, way);
        this.next.set(id, this.s.now() + 500);
        return;
      }
    }
    const now = this.s.now(),
      codes = d.violations.map((x) => x.code).join(" ");
    if (!d.violations.some((x) => NOT_TRIED.has(x.code))) this.worked(t);
    if (!d.ok) {
      this.next.set(id, now + REFUSED_MS);
      if (codes !== t.reason)
        this.db.tx(() => {
          this.db.addRejection(
            v.address,
            id,
            t!.productId,
            req!.isBuy,
            d.violations,
            now,
            t!.author,
            "trigger",
          );
          this.db.patchTrigger(t!, { reason: codes });
        });
      return;
    }
    // Nobody in the book takes this price: sending it would only use up the vault's orders of the day.
    const best = (req.isBuy ? book.asks : book.bids)[0]?.[0];
    if (best === undefined || (req.isBuy ? best > req.priceX18 : best < req.priceX18)) {
      this.next.set(id, now + AGAIN_MS);
      const reason = spent ?? "NO_LIQUIDITY_AT_PRICE";
      if (t.reason !== reason) this.db.patchTrigger(t, { reason });
      return;
    }
    const recent = (this.shots.get(v.address) ?? []).filter((x) => now - x < 60_000);
    if (recent.length >= PER_MINUTE) {
      this.next.set(id, now + REFUSED_MS);
      return;
    }
    this.shots.set(v.address, [...recent, now]);
    this.next.set(id, now + AGAIN_MS);
    if (this.db.trigger(id)?.status !== "working") return; // taken back while we were reading
    await this.s.place(v, {
      id: `${id}:${sent.length + 1}`,
      source: "trader",
      req,
      oracleX18: ctx.markets.get(t.productId)!.oracleX18,
      refX18: d.metrics.referencePriceX18,
      thin: d.metrics.thin === true,
      actor: { owner: t.author, session: t.session },
      kind: "trigger",
      triggerId: id,
    });
    if (this.s.cfg.dryRun)
      return this.db.patchTrigger(this.db.trigger(id)!, { status: "done", reason: "dry run" }) && undefined;
    if (t.reason) this.db.patchTrigger(this.db.trigger(id)!, { reason: null });
  }
}
