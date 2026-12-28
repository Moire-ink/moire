/**
 * The live view of a vault for its trader's screen: every change once, numbered, so that a screen that lost
 * its connection can go on where it was.
 */
import { randomBytes } from "node:crypto";
import type { Address } from "viem";
import type { VaultRow } from "./db.ts";
import { ApiError } from "./errors.ts";
import { errText, log } from "./log.ts";
import { inLane } from "./nado/client.ts";
import type { StreamEvent } from "./nado/stream.ts";
import type { Context, Service } from "./service.ts";
import type { Access } from "./sessions.ts";
import { accountView, allowance } from "./terminal.ts";
import { fillView, orderView, positionsView, shownOpen, standingView, triggerView } from "./views.ts";

export const json = (v: unknown): string =>
  JSON.stringify(v, (_, x: unknown) => (typeof x === "bigint" ? x.toString() : x));

const KEEP = 500,
  BEAT_MS = 10_000,
  ALLOWANCE_MS = 2000,
  LINGER_MS = 900_000,
  OLD_MS = 6000;

const PER_VAULT = 3,
  PER_VISITOR = 10,
  IN_ALL = 500;

export const SLIPPAGE_BPS = 10;

interface Item {
  seq: number;
  type: string;
  data: string;
  productId?: number;
}

/** One open screen. */
interface Screen {
  access: Access;
  ip: string;
  products: number[];
  write: (text: string) => void;
  end: () => void;
  release: () => void;
  beatMs: number;
}

interface Channel {
  row: VaultRow;
  seq: number;
  items: Item[];
  screens: Set<Screen>;
  last: Map<string, string>;
  fills: Set<string>;
  pending: Set<string>;
  ctx: Context | null;
  allowances: Map<number, unknown>;
  allowanceMs: number;
  busy: boolean;
  emptyMs: number;
}

export class Feed {
  private readonly s: Service;
  /** Numbers start again with every start of the relay; this tells them apart. */
  private readonly boot = randomBytes(4).toString("hex");
  private readonly channels = new Map<string, Channel>();
  private timer: NodeJS.Timeout | null = null;

  constructor(s: Service) {
    this.s = s;
    s.db.changed = (what, vault, key) => {
      const c = this.channels.get(vault);
      if (!c) return;
      // after the transaction, whatever became of it
      if (!c.pending.size) queueMicrotask(() => this.flush(c));
      c.pending.add(`${what} ${key}`);
    };
    if (s.live) s.live.onFill = (vault, e) => this.fill(vault, e);
  }

  start(): void {
    this.timer = setInterval(() => this.tick(), 500);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    for (const c of this.channels.values()) for (const x of [...c.screens]) this.close(c, x);
  }

  // ------------------------------------------------------------------ screens

  /** Opens a screen. `after`: the id of the last event it has seen. */
  async open(
    row: VaultRow,
    access: Access,
    ip: string,
    products: number[],
    after: string | null,
    out: { write: (t: string) => void; end: () => void },
  ): Promise<() => void> {
    const all = [...this.channels.values()].flatMap((c) => [...c.screens]);
    if (
      (this.channels.get(row.address)?.screens.size ?? 0) >= PER_VAULT ||
      all.filter((x) => x.ip === ip).length >= PER_VISITOR ||
      all.length >= IN_ALL
    )
      throw new ApiError(429, "TOO_MANY_STREAMS", "Too many open streams; close another one first");
    let c = this.channels.get(row.address);
    if (!c)
      this.channels.set(
        row.address,
        (c = {
          row,
          seq: 0,
          items: [],
          screens: new Set(),
          last: new Map(),
          fills: new Set(),
          pending: new Set(),
          ctx: null,
          allowances: new Map(),
          allowanceMs: 0,
          busy: false,
          emptyMs: this.s.now(),
        }),
      );
    const x: Screen = {
      access,
      ip,
      products,
      ...out,
      release: this.s.live?.watch(row, products) ?? (() => undefined),
      beatMs: this.s.now(),
    };
    const [boot, n] = (after ?? "").split("-"),
      seen = boot === this.boot && /^\d{1,15}$/.test(n ?? "") ? Number(n) : null;
    // Everything from here to the first look is one step: no event can fall between the snapshot and the ones
    // that follow it.
    if (seen !== null && seen <= c.seq && (c.items[0]?.seq ?? c.seq + 1) <= seen + 1) {
      x.write(": resumed\n\n");
      for (const i of c.items) if (i.seq > seen) this.send(x, i);
    } else x.write(this.frame({ seq: c.seq, type: "snapshot", data: json(this.snapshot(c, products)) }));
    c.screens.add(x);
    void this.refresh(c);
    return () => this.close(c, x);
  }

  private close(c: Channel, x: Screen): void {
    if (!c.screens.delete(x)) return;
    x.release();
    if (!c.screens.size) c.emptyMs = this.s.now();
    x.end();
  }

  private frame = (i: Item): string => `id: ${this.boot}-${i.seq}\nevent: ${i.type}\ndata: ${i.data}\n\n`;

  private send(x: Screen, i: Item): void {
    if (i.productId === undefined || x.products.includes(i.productId)) x.write(this.frame(i));
  }

  private emit(c: Channel, type: string, data: unknown, productId?: number): void {
    const i: Item = { seq: ++c.seq, type, data: json(data), ...(productId !== undefined && { productId }) };
    c.items.push(i);
    if (c.items.length > KEEP) c.items.shift();
    for (const x of c.screens) this.send(x, i);
  }

  /** Only when it differs from the last time. */
  private change(
    c: Channel,
    key: string,
    type: string,
    data: unknown,
    same: unknown = data,
    productId?: number,
  ): void {
    const t = json(same);
    if (c.last.get(key) === t) return;
    if (c.last.size > 5000) c.last.clear();
    c.last.set(key, t);
    this.emit(c, type, data, productId);
  }

  private symbol = (id: number): string | null => this.s.market.symbol(id);

  private trigger = (id: string): unknown => {
    const t = this.s.db.trigger(id);
    return (
      t &&
      triggerView(
        t,
        this.symbol(t.productId),
        this.s.db.ordersOfTrigger(t.id).map((o) => o.digest),
      )
    );
  };

  private standing = (id: string): unknown => {
    const t = this.s.db.standing(id);
    return t && standingView(t, this.symbol(t.productId), this.s.standing?.filledOf(id) ?? 0n);
  };

  private snapshot(c: Channel, products: number[]): unknown {
    const { db } = this.s,
      v = c.row,
      ctx = c.ctx && this.s.now() - c.ctx.account.timeMs < 60_000 ? this.s.withLocal(v.address, c.ctx) : null;
    return {
      timeMs: this.s.now(),
      ...(ctx ? this.s.mode(ctx) : { mode: null, reasons: [] }),
      account: ctx && accountView(ctx, this.s.cfg.limits),
      positions: ctx && positionsView(this.s, v.address, ctx).positions,
      orders: shownOpen(db.liveOrders(v.address)).map((o) =>
        orderView(o, this.symbol(o.productId), v.trader),
      ),
      triggers: db.liveTriggers(v.address).map((t) => this.trigger(t.id)),
      standing: db.liveStanding(v.address).map((t) => this.standing(t.id)),
      sessions: this.s.sessions?.list(v.address).filter((x) => x.active) ?? [],
      allowance: products.flatMap((p) => c.allowances.get(p) ?? []),
    };
  }

  // ------------------------------------------------------------------ what happens

  private flush(c: Channel): void {
    const list = [...c.pending];
    c.pending.clear();
    const { db } = this.s,
      v = c.row;
    try {
      for (const item of list) {
        const [what, key] = item.split(" ") as [string, string];
        if (what === "order") {
          const o = db.order(key);
          if (o) this.change(c, item, "order", orderView(o, this.symbol(o.productId), v.trader));
          if (o?.triggerId) this.change(c, `trigger ${o.triggerId}`, "trigger", this.trigger(o.triggerId));
          if (o?.standingId)
            this.change(c, `standing ${o.standingId}`, "standing", this.standing(o.standingId));
        } else if (what === "trigger") {
          const t = this.trigger(key);
          if (t) this.change(c, item, "trigger", t);
        } else if (what === "standing") {
          const t = this.standing(key);
          if (t) this.change(c, item, "standing", t);
        } else if (what === "session") {
          const x = db.session(v.address, key);
          if (x) {
            const y = this.s.sessions!.view(x);
            this.change(c, item, "session", y, [y.active, y.endedReason]);
          }
          this.expel(c);
        } else if (what === "refusal") {
          const r = db.rejections(v.address, 1, key)[0];
          if (r)
            this.emit(c, "refusal", {
              intentHash: r.intentHash,
              kind: r.kind,
              productId: r.productId,
              isBuy: r.isBuy,
              violations: r.violations,
              timeMs: r.ms,
            });
        } else if (what === "fill") {
          const [idx, digest] = key.split(":") as [string, string],
            f = db.fill(v.address, Number(idx), digest);
          if (f && this.first(c, key)) this.emit(c, "fill", fillView(f));
        }
      }
    } catch (e) {
      log.error("a change could not be shown", { vault: v.address, error: errText(e) });
    }
  }

  /** Nado's stream tells of a trade long before its archive does; the same trade is shown once. */
  private first(c: Channel, key: string): boolean {
    if (c.fills.has(key)) return false;
    if (c.fills.size > 2000) c.fills.clear();
    c.fills.add(key);
    return true;
  }

  private fill(vault: string, e: StreamEvent): void {
    const c = this.channels.get(vault),
      digest = String(e.order_digest).toLowerCase(),
      idx = Number(e.submission_idx);
    if (!c || !this.first(c, `${idx}:${digest}`)) return;
    this.emit(c, "fill", {
      idx,
      digest,
      productId: Number(e.product_id),
      isBuy: e.is_bid === true,
      sizeX18: String(e.filled_qty),
      priceX18: String(e.price),
      feeX18: String(e.fee),
      isTaker: e.is_taker === true,
      timeMs: Number(BigInt(e.timestamp as string) / 1_000_000n),
    });
  }

  private expel(c: Channel): void {
    for (const x of [...c.screens])
      if (!this.s.sessions?.valid(x.access)) {
        x.write('event: end\ndata: {"reason":"access ended"}\n\n');
        this.close(c, x);
      }
  }

  /** Public for tests. */
  tick(): void {
    const now = this.s.now();
    for (const [a, c] of this.channels) {
      if (!c.screens.size) {
        if (now - c.emptyMs > LINGER_MS) this.channels.delete(a);
        continue;
      }
      this.expel(c);
      for (const x of c.screens)
        if (now - x.beatMs >= BEAT_MS) {
          x.beatMs = now;
          x.write(`: ${now}\n\n`);
        }
      void this.refresh(c);
    }
  }

  /**
   * The account as it is kept warm. Reads for itself only when that fails for some seconds, and then only
   * what the quota allows.
   */
  async refresh(c: Channel): Promise<void> {
    if (c.busy) return;
    c.busy = true;
    try {
      const products = [...new Set([...c.screens].flatMap((x) => x.products))],
        v = c.row,
        { s } = this,
        old = !c.ctx || s.now() - c.ctx.account.timeMs > OLD_MS;
      const ctx = await inLane(
        "warm",
        async () =>
          (await s.warmContext(v, products)) ??
          (old && s.nado.budget.warm(10) ? await s.context(v, products) : null),
      );
      if (!ctx) return;
      c.ctx = ctx;
      const { updatedAt, ...account } = accountView(ctx, s.cfg.limits),
        p = positionsView(s, v.address, ctx),
        mode = s.mode(ctx);
      this.change(c, "mode", "mode", mode, [mode.mode, mode.reasons.map((r) => r.code)]);
      this.change(c, "account", "account", { ...account, updatedAt }, account);
      this.change(c, "positions", "positions", p, p.positions);
      if (s.now() - c.allowanceMs < ALLOWANCE_MS) return;
      c.allowanceMs = s.now();
      for (const id of products) {
        const book =
            s.live?.book(id) ??
            (s.nado.budget.warm(1) ? await inLane("warm", () => s.market.book(id)).catch(() => null) : null),
          a = book && allowance(ctx, book, id, SLIPPAGE_BPS, s.cfg.limits);
        if (a) {
          c.allowances.set(id, a);
          this.change(c, `allowance ${id}`, "allowance", a, a, id);
        }
      }
    } catch (e) {
      log.warn("a trader's screen could not be refreshed", {
        vault: c.row.address,
        error: errText(e).slice(0, 200),
      });
    } finally {
      c.busy = false;
    }
  }

  /** For tests. */
  channel = (vault: Address): Channel | undefined => this.channels.get(vault);
}
