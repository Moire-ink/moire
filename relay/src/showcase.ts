/**
 * The public showcase: paid boosts, and without any the vaults with the best record. Reads only; nothing here
 * reaches trading, risk or eligibility.
 */
import type { Address } from "viem";
import type { VaultRow } from "./db.ts";
import type { Service } from "./service.ts";
import { USDT_TO_X18 } from "./units.ts";

export interface Boost {
  power: number;
  startedAt: number;
  endsAt: number;
}

/** What a vault must have to be ranked, and how. Served with the list, so everybody can check it. */
export const FORMULA = {
  score:
    "ln(1 + return per 30 days) / max(-ln(1 - largest drawdown), drawdownFloorBps / 10000), from the share price",
  windowDays: 90,
  minHistoryDays: 30,
  minObservedDaysPercent: 80,
  minTradingDays: 10,
  minAverageEquityUsdt0: 1000,
  drawdownFloorBps: 500,
  maxVaults: 5,
} as const;

export interface Record_ {
  historyDays: number;
  returnBps: number;
  return30dBps: number;
  maxDrawdownBps: number;
  tradingDays: number;
  averageEquityX18: string;
  score: number;
}

const REFRESH_MS = 600_000;

export class Showcase {
  private readonly s: Service;
  private readonly kept = new Map<string, { at: number; r: Record_ | null }>();
  private running: Promise<unknown> | null = null;

  constructor(s: Service) {
    this.s = s;
  }

  /** Boosts of the vaults that `ok` lets through, strongest first, at this very second. */
  boosted(
    ok: (v: VaultRow) => boolean,
  ): { vault: VaultRow; power: number; endsAt: number; boosts: Boost[] }[] {
    const cfg = this.s.cfg.boosts,
      by = new Map<string, Boost[]>();
    if (!cfg) return [];
    for (const { vault, ...b } of this.s.db.boostsAt(cfg.address, Math.floor(this.s.now() / 1000))) {
      const l = by.get(vault);
      l ? l.push(b) : by.set(vault, [b]);
    }
    return [...by]
      .flatMap(([a, boosts]) => {
        const vault = this.s.db.vault(a);
        return vault && ok(vault)
          ? [
              {
                vault,
                power: boosts.reduce((t, b) => t + b.power, 0),
                endsAt: boosts.reduce((t, b) => Math.max(t, b.endsAt), 0),
                boosts,
              },
            ]
          : [];
      })
      .sort(
        (a, b) =>
          b.power - a.power ||
          a.boosts[0]!.startedAt - b.boosts[0]!.startedAt ||
          (a.vault.address < b.vault.address ? -1 : 1),
      );
  }

  /** Only vaults with a real record. Fewer than five, or none, is a normal answer. */
  async top(ok: (v: VaultRow) => boolean): Promise<{ vault: VaultRow; record: Record_ }[]> {
    const old = this.s.now() / 1000 - FORMULA.minHistoryDays * 86_400,
      able = (): VaultRow[] => this.s.db.vaults().filter((v) => v.createdAt <= old && ok(v));
    // One vault at a time with a pause between them: the database is read in this very thread, and orders
    // come first.
    await (this.running ??= (async () => {
      for (const v of able())
        if (this.s.now() - (this.kept.get(v.address)?.at ?? -Infinity) >= REFRESH_MS) {
          this.kept.set(v.address, { at: this.s.now(), r: this.record(v.address) });
          await new Promise((r) => setImmediate(r));
        }
    })().finally(() => {
      this.running = null;
    }));
    return able()
      .flatMap((vault) => {
        const record = this.kept.get(vault.address)?.r;
        return record ? [{ vault, record }] : [];
      })
      .sort(
        (a, b) =>
          b.record.score - a.record.score ||
          b.record.historyDays - a.record.historyDays ||
          (a.vault.address < b.vault.address ? -1 : 1),
      )
      .slice(0, FORMULA.maxVaults);
  }

  /**
   * Return and drawdown both grow with leverage, so their ratio does not reward it. In logarithms, because a
   * large gain compounds and a large fall cannot pass 100%, which would favour leverage a little otherwise.
   * The floor keeps a vault that hardly trades from an endless score. The share price is net of the
   * performance fee, also of what the next settlement will charge, and taken as observed every minute, so a
   * fall between two settlements counts.
   */
  record(vault: Address): Record_ | null {
    const F = FORMULA,
      now = Math.floor(this.s.now() / 1000),
      from = now - F.windowDays * 86_400,
      h = this.s.db.performance(vault, from),
      snap = this.s.cache.get(vault)?.snapshot;
    if (!h || !snap || h.first <= 0 || now - h.lastTime > 3600) return null;
    const days = (h.lastTime - h.firstTime) / 86_400,
      size = F.minAverageEquityUsdt0;
    if (
      days < F.minHistoryDays ||
      h.observedDays * 100 < days * F.minObservedDaysPercent ||
      h.averageEquity < size * 1e18 ||
      snap.nav * USDT_TO_X18 < BigInt(size) * 10n ** 18n
    )
      return null;
    const tradingDays = this.s.db.tradingDays(vault, from);
    if (tradingDays < F.minTradingDays) return null;
    let peak = h.first,
      worst = 0;
    // Highest before lowest within an hour, which can only overstate the fall.
    for (const x of h.hours) {
      peak = Math.max(peak, x.hi);
      worst = Math.max(worst, 1 - x.lo / peak);
    }
    const gain = h.last / h.first,
      monthly = gain ** (30 / days) - 1;
    if (!(gain > 1) || !Number.isFinite(monthly)) return null;
    const bps = (x: number): number => Math.round(x * 10_000);
    return {
      historyDays: Math.floor(days),
      returnBps: bps(gain - 1),
      return30dBps: bps(monthly),
      maxDrawdownBps: bps(worst),
      tradingDays,
      averageEquityX18: BigInt(Math.round(h.averageEquity)).toString(),
      score:
        Math.round(
          (Math.log1p(monthly) / Math.max(-Math.log1p(-worst), F.drawdownFloorBps / 10_000)) * 1000,
        ) / 1000,
    };
  }
}
