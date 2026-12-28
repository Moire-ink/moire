/**
 * Random trading with stops, long or short: entries that rest, lapse, trade at once or wait as stop entries;
 * stops and take profits on them or on the position, fixed or trailing, with and without a limit price; edits
 * and cancels at any moment, also while the relay waits for an answer; closes by hand of any size, fills
 * while the relay waits, thin books, orders that get lost, with and without Nado's stream, restarts, an
 * archive that is up to 45 seconds late, fractional sizes, and in a part of the runs the real cost budgets.
 * node test/fuzz.ts <runs> <first seed>
 * What must hold whatever happens:
 * - nothing that was cancelled trades afterwards or comes back, and an order that was cancelled is off the
 * book;
 * - a stop never closes more than its amount, those of one entry together never more than it bought, and none
 * ever turns a position round;
 * - an edited stop acts on its new price only, and one for the whole position does not act again on what is
 * bought after it has closed that;
 * - a stop never ends while a part of its share is still open, and in calm conditions closes that part within
 * a minute;
 * - what the relay says an order has traded is what it has traded;
 * - in every third run the market is a small one: the position never grows beyond a quarter of equity,
 * however it came about.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Hex } from "viem";
import type { OrderRowDb, TriggerRow } from "../src/db.ts";
import { setLogSink } from "../src/log.ts";
import { cancelIntentData, NOTHING } from "../src/messages.ts";
import { rig, VAULT } from "./fake.ts";
import { x } from "./helpers.ts";

const CRUMB = 10n ** 15n;

/** Lets everything that waits for nothing but its turn run; a timer of Windows would take 15 ms. */
const turns = async (): Promise<void> => {
    for (let i = 0; i < 12; i++) await new Promise((z) => setImmediate(z));
  },
  $ = (v: bigint) => Number(v) / 1e18,
  ab = (v: bigint) => (v < 0n ? -v : v),
  min = (a: bigint, b: bigint) => (a < b ? a : b);

export interface Violation {
  seed: number;
  what: string;
  detail: string;
}

export interface Outcome {
  runs: number;
  ended: number;
  fired: number;
  orders: number;
  cancels: number;
  edits: number;
  restarts: number;
  entries: number;
  violations: Violation[];
}

export async function fuzz(
  runs: number,
  first: number,
  say: (v: Violation) => void = () => undefined,
): Promise<Outcome> {
  const out: Outcome = {
      runs,
      ended: 0,
      fired: 0,
      orders: 0,
      cancels: 0,
      edits: 0,
      restarts: 0,
      entries: 0,
      violations: [],
    },
    dir = mkdtempSync(join(tmpdir(), "fuzz-"));
  for (let seed = first; seed < first + runs; seed++) {
    let s = (seed * 2654435761) % 4294967296;
    const rnd = () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      },
      pick = (n: number) => Math.floor(rnd() * n);
    const warm = rnd() < 0.4,
      long = rnd() < 0.6,
      dear = rnd() < 0.2,
      whole = rnd() < 0.2,
      bumpy = rnd() < 0.3,
      dbPath = join(dir, `${seed}.db`);
    let r = rig({ warm, dbPath });
    const small = seed % 3 === 0;
    if (small) r.nado.daily.set(2, Array(30).fill(150_000));
    /** Prices are written for a long; for a short the other side of 1000. */
    const P = (v: number): bigint => x(long ? v : Math.round((2000 - v) * 100) / 100),
      held = (): bigint => (long ? r.nado.position : -r.nado.position),
      oracle = [1000, 984, 1011, 992, 979, 1013];
    const limits = (): void => {
      const l = r.cfg.limits;
      l.ordersPerMinute = l.ordersPerDay = 9999;
      if (!dear) l.costBudget24hBps = l.costBudget7dBps = l.costBudget30dBps = 9000;
      l.cpMinFills = 1e6;
      l.cpLossBps = l.rareCpLossBps = l.cpSoloLossBps = 1e6;
    };
    limits();
    const lag = [1000, 3000, 8000, 45_000][pick(4)]!,
      thin = rnd() < 0.5,
      levels = r.nado.levels.bind(r.nado),
      log: string[] = [],
      alive = new Set<string>(),
      entries: Hex[] = [],
      filled = new Map<string, bigint>(),
      lastFill = new Map<string, number>(),
      firedAt = new Map<string, number>();
    /** Cancelled, with the second it was acknowledged; edited, with the prices seen since. */
    const taken = new Map<string, number>(),
      edited = new Map<string, { lo: bigint; hi: bigint }>();
    let n = 0,
      moved = 0,
      trades = 0,
      zero = 0,
      zeroSec = 0,
      calm = false;
    const bad = (what: string, d: unknown): void => {
      const v = {
        seed,
        what,
        detail: `${long ? "long" : "short"}, ${warm ? "stream" : "no stream"}, archive ${lag / 1000} s late${dear ? ", real budgets" : ""}: ${JSON.stringify(d, (_, q) => (typeof q === "bigint" ? $(q) : q))} | ${log.slice(-18).join(" | ")}`,
      };
      out.violations.push(v);
      say(v);
    };
    const of = (os: OrderRowDb[]): bigint => os.reduce((q, o) => q + (filled.get(o.digest) ?? 0n), 0n),
      sum = (ts: TriggerRow[]): bigint => ts.reduce((q, t) => q + of(r.db.ordersOfTrigger(t.id)), 0n),
      sec = () => BigInt(Math.floor(r.service.now() / 1000));
    /** What it closed by the values it has now. */
    const since = (t: TriggerRow): bigint => of(r.db.ordersOfTrigger(t.id).slice(t.skip));
    const orders = (key: string): OrderRowDb[] => {
      const one = r.db.order(key);
      return one
        ? [one]
        : [
            ...new Map(
              [...r.db.ordersOfStanding(key), ...r.db.ordersOfTrigger(key)].map((o) => [o.digest, o]),
            ).values(),
          ];
    };
    /** What a stop may still close, by what has really traded. */
    const open = (t: TriggerRow): bigint => {
      if (t.isBuy === long || held() <= 0n) return 0n;
      const own = since(t),
        size = t.amountX18 ? t.amountX18 - own : null;
      if (!t.attachedTo)
        return t.shareBps
          ? 0n
          : size === null
            ? zero > (firedAt.get(t.id) ?? 0) && own > 0n
              ? 0n
              : held()
            : zero > (firedAt.get(t.id) ?? 0)
              ? 0n
              : min(size, held());
      // Once the position has been closed since the entry traded, nothing of the entry is left.
      const os = orders(t.attachedTo),
        e = of(os),
        rest =
          zero > Math.max(0, ...os.map((o) => lastFill.get(o.digest) ?? 0))
            ? 0n
            : e - sum(r.db.triggersOf(VAULT, t.attachedTo)),
        part = t.shareBps ? (e * BigInt(t.shareBps)) / 10_000n - own : size;
      return min(held(), part === null ? rest : min(rest, part));
    };
    const fill = r.nado.fill.bind(r.nado);
    r.nado.fill = (d, q, p, id) => {
      const was = r.nado.position,
        o = r.db.order(d);
      if (o?.reduceOnly) {
        if (was === 0n || was > 0n === q > 0n) return;
        if (ab(q) > ab(was)) q = -was;
      }
      trades++;
      filled.set(d, (filled.get(d) ?? 0n) + ab(q));
      lastFill.set(d, trades);
      fill(d, q, p, id);
      if (r.nado.position === 0n || (was !== 0n && was > 0n !== r.nado.position > 0n)) {
        zero = trades;
        zeroSec = n;
      }
      log.push(
        `${n} ${o?.triggerId ? `${o.reduceOnly ? "stop" : "stop entry"} ${o.triggerId.slice(2, 6)}` : `${o?.kind} ${d.slice(2, 6)}`} ${$(q)} -> ${$(r.nado.position)}`,
      );
      // One that rests may trade in the moment before the cancel reaches Nado; an acknowledged cancel of the
      // order itself comes after that.
      if (taken.has(d) || (o?.standingId && n > (taken.get(o.standingId) ?? Infinity)))
        bad("a cancelled order traded", d.slice(2, 6));
      // A price that moves between 979 and 1013 is worth 3.5%, and the profit on it another 1% of equity.
      if (small && !o?.reduceOnly && ab(r.nado.position) > ab(was) && ab(r.nado.position) > x(5.35))
        bad("beyond the limit of a small market", r.nado.position);
      if (!o?.triggerId) return;
      const at = taken.get(o.triggerId);
      if (at !== undefined && n > at) bad("a cancelled stop traded", [o.triggerId.slice(2, 6), at, n]);
      if (!o.reduceOnly) return;
      const t = r.db.trigger(o.triggerId)!;
      if (r.nado.position !== 0n && was > 0n !== r.nado.position > 0n) bad("a stop turned the position", q);
      if (t.amountX18 && since(t) > t.amountX18)
        bad("a stop closed more than its amount", [t.amountX18, since(t)]);
      if (t.attachedTo) {
        const e = of(orders(t.attachedTo)),
          all = sum(r.db.triggersOf(VAULT, t.attachedTo));
        if (all > e) bad("the stops of an entry closed more than it bought", [e, all]);
      } else if (
        !t.amountX18 &&
        !t.shareBps &&
        zero > (firedAt.get(t.id) ?? Infinity) &&
        zero < trades &&
        n > zeroSec + 8 &&
        since(t) > ab(q)
      )
        bad("a stop for the whole position closed what was bought after it had closed that", [zeroSec, n]);
    };
    const wire = (): void => {
      const tell = r.db.tellOrder;
      r.db.tellOrder = (v, d, st, f) => {
        if (f !== (filled.get(d) ?? 0n)) bad("told a wrong amount of an order", [st, f, filled.get(d) ?? 0n]);
        tell(v, d, st, f);
      };
      const place = r.service.place.bind(r.service);
      r.service.place = (async (...a: Parameters<typeof place>) => {
        const id = a[1].triggerId,
          t = id ? r.db.trigger(id)! : null,
          e = edited.get(id ?? "");
        out.orders++;
        if (t && e && !(t.above ? e.hi >= t.priceX18 : e.lo <= t.priceX18))
          bad("an edited stop fired before its new price", [id!.slice(2, 6), t.priceX18, e.lo, e.hi]);
        return place(...a);
      }) as typeof place;
    };
    wire();
    await r.tick();
    if (warm) r.warm!.watch(r.service.vault(VAULT), [2]);
    r.nado.archiveLagMs = lag;
    r.nado.realBook = thin;
    if (thin) r.nado.levels = (side, id) => levels(side, id).map(([p]) => [p, x(2).toString()]);
    // The book trades with one of our resting orders.
    const trade = (q: bigint): void => {
      if (calm) return;
      const live = r.nado.orders.filter((o) => Number(o.expiration) * 1000 > r.service.now()),
        b = live[pick(live.length)] as any;
      if (!b) return;
      const a = BigInt(b.unfilled_amount),
        take = rnd() < 0.5 || ab(a) < q ? ab(a) : q,
        left = ab(a) - take;
      if (left === 0n) r.nado.orders = r.nado.orders.filter((y) => y !== b);
      else b.unfilled_amount = (a > 0n ? left : -left).toString();
      r.nado.fill(b.digest, a > 0n ? take : -take, BigInt(b.price_x18));
    };
    /** Those the relay is busy with right now. */
    const atWork = (): TriggerRow[] =>
      [...(r.triggers as unknown as { shooting: Set<string> }).shooting].flatMap(
        (id) => r.db.trigger(id) ?? [],
      );
    const drop = (ts: TriggerRow[]): void => {
      const t = ts[pick(ts.length)];
      if (!t || !r.triggers.cancel(VAULT, [t.id], "cancelled by the trader").length) return;
      taken.set(t.id, n);
      out.cancels++;
      log.push(`${n} cancel ${t.id.slice(2, 6)}`);
    };
    const change = async (t: TriggerRow | undefined): Promise<void> => {
      if (!t?.reduceOnly) return;
      const { tp: _, trail, isBuy: _b, triggerAbove: _a, attachedTo: _t, ...m } = reduce(null),
        g = await r.signed("TriggerEdit", {
          id: t.id,
          ...m,
          triggerPriceX18: trail
            ? 0n
            : t.above === long
              ? P([1010, 1012, 1008][pick(3)]!)
              : P([985, 988, 980][pick(3)]!),
        } as never),
        e = await r.triggers.edit(g.message as never, g.signature);
      out.edits++;
      if (e.trailBps) edited.delete(e.id);
      else edited.set(e.id, { lo: r.nado.oracle, hi: r.nado.oracle });
      log.push(
        `${n} edit ${e.id.slice(2, 6)} ${e.trailBps ? "trail" : $(e.priceX18)} ${e.amountX18 ? $(e.amountX18) : e.shareBps ? "half" : "all"}${e.limitX18 ? " with a limit" : ""}`,
      );
    };
    // Whatever others do, they do while the relay waits for an answer: just before Nado reads the question,
    // or before the relay has the answer.
    const real = r.nado.fetch;
    let changing = false;
    const net = (): void => {
      (r.client as unknown as { fetchFn: typeof fetch }).fetchFn = async (u, i) => {
        const some = async (): Promise<void> => {
          if (rnd() < 0.05) trade(x(1 + pick(4)));
          if (calm) return;
          if (rnd() < 0.001) drop(r.db.liveTriggers(VAULT));
          if (changing) return;
          const busy = atWork();
          if (busy.length && rnd() < 0.02) drop(busy);
          if (busy.length && rnd() < 0.02) {
            changing = true;
            await change(busy.find((t) => t.status === "armed")).catch(() => undefined);
            changing = false;
          }
        };
        await some();
        const a = await real(u, i);
        await some();
        return a;
      };
    };
    net();
    const restart = async (): Promise<void> => {
      const now = r.service.now(),
        old = r,
        hook = r.nado.fill;
      r.warm?.stop();
      r.db.close();
      r.nado.sockets = [];
      r = rig({ warm, dbPath, nado: old.nado, chain: old.chain, trader: old.trader });
      r.nado.fill = hook;
      r.advance(now + 1000 * (1 + pick(8)) - r.service.now());
      limits();
      wire();
      net();
      out.restarts++;
      log.push(`${n} RESTART`);
      await r.tick();
      if (warm) r.warm!.watch(r.service.vault(VAULT), [2]);
    };
    let lastTrade = 0,
      count = 0;
    const check = (): void => {
      for (const [id, at] of taken) {
        const t = r.db.trigger(id),
          os = t ? r.db.ordersOfTrigger(id) : [r.db.order(id)!];
        if (t && t.status !== "cancelled") {
          bad("a cancelled stop came back", [id.slice(2, 6), t.status]);
          taken.delete(id);
          continue;
        }
        // One second for an order that was on its way, more when Nado does not answer.
        if (n > at + 10 && os.some((o) => r.nado.orders.some((y) => y.digest === o.digest))) {
          bad("the order of something cancelled still rests at Nado", id.slice(2, 6));
          taken.delete(id);
        }
      }
      for (const t of r.db.liveTriggers(VAULT)) {
        alive.add(t.id);
        if (t.status !== "working") firedAt.delete(t.id);
        else if (!firedAt.has(t.id)) firedAt.set(t.id, count);
      }
      for (const id of alive) {
        const t = r.db.trigger(id)!;
        if (t.status === "armed" || t.status === "working") continue;
        alive.delete(id);
        out.ended++;
        if (sum([t])) out.fired++;
        log.push(`${n} end ${id.slice(2, 6)} ${t.status} ${t.reason ?? ""}, closed ${$(sum([t]))}`);
        if (!t.reduceOnly) continue;
        // A trade in the very moment it ended is a new position.
        const left = open(t);
        if (left > CRUMB && t.status !== "expired" && !taken.has(id) && lastTrade < n - 1)
          bad("a stop ended with a part of its share open", [id.slice(2, 6), t.status, t.reason, left]);
      }
    };
    const reduce = (attached: Hex | null) => {
      const trail = rnd() < 0.15,
        tp = !trail && rnd() < 0.4,
        how = rnd(),
        limit = !trail && rnd() < 0.15;
      return {
        tp,
        trail,
        isBuy: !long,
        triggerPriceX18: trail ? 0n : P(tp ? 1010 : [985, 988, 980][pick(3)]!),
        triggerAbove: tp === long,
        trailBps: trail ? 60 : 0,
        trailX18: 0n,
        amountX18: how < 0.3 ? size() : 0n,
        shareBps: how > 0.85 ? 5000 : 0,
        limitPriceX18: limit ? P(tp ? 1009 : 983) : 0n,
        slippageBps: rnd() < 0.15 ? 1 : 30,
        attachedTo: attached ?? NOTHING,
        expiration: sec() + 80_000n,
      };
    };
    const size = (): bigint => (whole ? x(1 + pick(9)) : BigInt(101 + pick(9000)) * CRUMB),
      send = async (over: object): Promise<OrderRowDb | null> => {
        const a = await r.submit(over);
        return a.accepted ? a.order : null;
      };
    const price = (v: number): void => {
      r.nado.oracle = P(v);
      for (const e of edited.values()) {
        e.lo = min(e.lo, r.nado.oracle);
        if (r.nado.oracle > e.hi) e.hi = r.nado.oracle;
      }
      log.push(`${n} price ${$(r.nado.oracle)}`);
    };
    const act = async (): Promise<void> => {
      const k = pick(20);
      try {
        if (k < 2) {
          const o = await send({
            isBuy: long,
            amountX18: size(),
            orderType: 0,
            priceX18: P(990),
            expiration: sec() + (rnd() < 0.5 ? BigInt(8 + pick(40)) : rnd() < 0.2 ? 80_000n : 600n),
          });
          if (o) {
            entries.push(o.digest);
            out.entries++;
            log.push(
              `${n} rest ${o.digest.slice(2, 6)} ${$(o.amountX18)}, ${o.expiration - Number(sec())} s`,
            );
          }
        } else if (k === 2) {
          const o = await send({
            isBuy: long,
            amountX18: size(),
            priceX18: ((r.nado.oracle * (long ? 10_004n : 9996n)) / 10_000n / x(0.01)) * x(0.01),
          });
          if (o) {
            entries.push(o.digest);
            out.entries++;
          }
        } else if (k === 3)
          await send({
            isBuy: !long,
            amountX18: size(),
            orderType: 0,
            priceX18: P(1015),
            expiration: sec() + 600n,
          });
        else if (k === 4) {
          const limit = rnd() < 0.6,
            g = await r.signed("ConditionalIntent", {
              productId: 2,
              isBuy: long,
              reduceOnly: false,
              triggerPriceX18: P(1010),
              triggerAbove: long,
              trailBps: 0,
              trailX18: 0n,
              amountX18: size(),
              shareBps: 0,
              limitPriceX18: limit ? P(1010.5) : 0n,
              slippageBps: 30,
              attachedTo: NOTHING,
              expiration: sec() + (rnd() < 0.5 ? 1000n : 80_000n),
            }),
            t = await r.triggers.armConditional(g.message, g.signature);
          entries.push(t.id);
          out.entries++;
          log.push(`${n} stop entry ${t.id.slice(2, 6)} ${$(t.amountX18)}`);
        } else if (k < 10) {
          const to = k < 9 ? (rnd() < 0.7 ? entries.at(-1) : entries[pick(entries.length)]) : undefined,
            { tp, trail: _, ...m } = reduce(to ?? null),
            g = await r.signed("ConditionalIntent", { productId: 2, reduceOnly: true, ...m }),
            t = await r.triggers.armConditional(g.message, g.signature);
          log.push(
            `${n} arm ${t.id.slice(2, 6)} ${t.trailBps ? "trail" : tp ? "tp" : `sl ${$(t.priceX18)}`} ${t.amountX18 ? $(t.amountX18) : t.shareBps ? "half" : "all"}${t.limitX18 ? " with a limit" : ""} ${to ? `of ${to.slice(2, 6)}` : ""}`,
          );
        } else if (k < 12) trade(size());
        else if (k === 12) {
          const g = await r.signed("CloseIntent", {
            productId: 2,
            amountX18: rnd() < 0.3 ? 0n : size(),
            slippageBps: 10,
          });
          await r.service.submitClose(g.message, g.signature);
        } else if (k === 13) {
          // As the page does it; the answer says it is over.
          const ids = [...r.nado.orders.map((o) => o.digest), ...r.db.liveTriggers(VAULT).map((t) => t.id)],
            id = ids[pick(ids.length)] as Hex | undefined;
          if (!id) return;
          const m = {
              vault: VAULT,
              digests: [id],
              nonce: (1n << 50n) + BigInt(n * 1000 + pick(1000)),
              deadline: sec() + 30n,
            },
            done = await r.service.submitCancel(
              m,
              await r.trader.signTypedData(cancelIntentData(57073, r.cfg.factory, m)),
            );
          if (done.includes(id)) {
            taken.set(id, n);
            out.cancels++;
            log.push(`${n} cancel by hand ${id.slice(2, 6)}`);
          }
        } else if (k < 16) {
          const ts = r.db.liveTriggers(VAULT);
          await change(ts[pick(ts.length)]);
        } else if (n - moved > 4) {
          moved = n;
          price(oracle[pick(6)]!);
          r.nado.spreadBps = rnd() < 0.2 ? 4 : 1;
        }
      } catch {
        /* refused */
      }
    };
    const second = async (): Promise<void> => {
      n++;
      count = trades;
      r.advance(1000);
      (r.client.budget as unknown as { log: unknown[] }).log = [];
      r.service.cache.get(VAULT)!.checkedMs = r.service.now();
      if (bumpy && !calm && rnd() < 0.03)
        r.nado.next = (["lost", "processed_no_answer", "refuse"] as const)[pick(3)]!;
      if (warm) {
        r.warm!.tick();
        await turns();
        r.nado.tellBook();
        r.warm!.tick();
        await turns();
      }
      if (n % 5 === 0) await r.tick().catch(() => undefined);
      await r.triggers.tick();
      await turns();
      await r.triggers.idle();
      if (trades !== count) lastTrade = n;
      check();
    };
    // Towards the end the price goes where most stops are, while the book still trades.
    const last = 40 + pick(15);
    while (n < 60) {
      if (n < 55 && rnd() < 0.03) await restart();
      if (n === last) price(rnd() < 0.75 ? 984 : 1011);
      if (n < 50 && rnd() < 0.7) {
        const t = trades;
        await act();
        if (trades !== t) lastTrade = n;
      }
      await second();
    }
    // Calm: whatever has fired must now finish.
    calm = true;
    r.nado.next = "ok";
    r.nado.levels = levels;
    r.nado.spreadBps = 0;
    r.nado.archiveLagMs = 1000;
    for (let i = 0; i < 50; i++) await second();
    if (!dear)
      for (const t of r.db.liveTriggers(VAULT))
        if (
          t.reduceOnly &&
          !t.trailBps &&
          open(t) > CRUMB &&
          (t.above ? r.nado.oracle >= t.priceX18 : r.nado.oracle <= t.priceX18) &&
          !(t.limitX18 && (t.isBuy ? r.nado.oracle > t.limitX18 : r.nado.oracle < t.limitX18))
        )
          bad("a stop has not closed its share after a calm minute", [
            t.id.slice(2, 6),
            t.status,
            t.reason,
            open(t),
          ]);
    r.warm?.stop();
    r.db.close();
    for (const f of ["", "-wal", "-shm"]) rmSync(dbPath + f, { force: true });
  }
  rmSync(dir, { recursive: true, force: true });
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  setLogSink(() => undefined);
  const o = await fuzz(Number(process.argv[2] ?? 100), Number(process.argv[3] ?? 1), (v) =>
    console.log("VIOLATION", v.seed, v.what, v.detail.slice(0, 1500)),
  );
  console.log(JSON.stringify({ ...o, violations: o.violations.length }));
  process.exit(o.violations.length ? 1 : 0);
}
