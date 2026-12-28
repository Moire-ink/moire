/**
 * Counterparty detector: the second line behind the cost budgets. The budgets bound what bad prices may cost
 * a vault; the detector looks at who was on the other side. Nado's public match history names both sides of
 * every fill.
 */
import { applyBps, max, min, pos, show } from "../units.ts";
import type { Limits } from "./limits.ts";

export interface Fill {
  productId: number;
  /** Wallet that owns the other side's subaccount, lowercase; null if history did not show it. */
  counterparty: string | null;
  notionalX18: bigint;
  /** Vault's loss against the reference price of the fill, fees excluded. Negative = vault did better. */
  costX18: bigint;
  /** What the vault was worth just before; missing: as much as now. */
  equityX18?: bigint;
}

export interface MarketShare {
  /** Share of recent market volume by wallet, bps, per product. */
  shareBps(productId: number, wallet: string): number | null;
}

export interface Finding {
  severity: "halt" | "alert";
  code: "COUNTERPARTY";
  message: string;
  wallets: string[];
}

/**
 * Accounts that have taken this much from the vault, whatever their share of the market. That alone proves
 * nothing, because busy market makers are on the other side of most trades; the operator is told and can
 * look.
 */
export function largeTakers(
  fills: Fill[],
  equityX18: bigint,
  l: Limits,
): { wallet: string; costX18: bigint }[] {
  const by = new Map<string, bigint>();
  for (const f of fills)
    if (f.counterparty) by.set(f.counterparty, (by.get(f.counterparty) ?? 0n) + f.costX18);
  return [...by]
    .filter(([, c]) => c > 0n && c >= applyBps(equityX18, l.cpSoloLossBps))
    .map(([wallet, costX18]) => ({ wallet, costX18 }));
}

/**
 * The losses are measured against what the vault was worth when they were made, or is worth now if that is
 * more: an ordinary cost must not turn into a crime because the investors have left since. Not against the
 * highest equity of the week: money that was in the vault only for a while counts for the losses made while
 * it was there, and for nothing that comes after.
 * What an account gave back is measured against the most the vault was worth at any of these trades, so that
 * giving back while the vault is small does not wipe out what was taken while it was large.
 */
export function analyseCounterparties(
  fills: Fill[],
  equityX18: bigint,
  linked: ReadonlySet<string>,
  market: MarketShare,
  l: Limits,
): Finding[] {
  const out: Finding[] = [];
  const by = new Map<
      string,
      {
        n: number;
        cost: bigint;
        /** The cost at today's equity. */
        due: bigint;
        vol: bigint;
        expected: bigint;
      }
    >(),
    most = fills.reduce((m, f) => max(m, f.equityX18 ?? 0n), equityX18);
  let totalCost = 0n,
    unnamedCost = 0n;
  for (const f of fills) {
    totalCost += pos(f.costX18);
    if (!f.counterparty) {
      unnamedCost += pos(f.costX18);
      continue;
    }
    const e = by.get(f.counterparty) ?? { n: 0, cost: 0n, due: 0n, vol: 0n, expected: 0n };
    e.n++;
    e.cost += f.costX18; // net: an account that also gives value back is not extracting it
    const then = f.costX18 > 0n ? max(f.equityX18 ?? 0n, equityX18) : most;
    e.due += then > 0n ? (f.costX18 * pos(equityX18)) / then : f.costX18;
    e.vol += f.notionalX18;
    by.set(f.counterparty, e);
    // Volume this wallet would get if the vault met it as often as everyone else does. Unknown = none.
  }
  for (const f of fills)
    for (const [w, e] of by) e.expected += applyBps(f.notionalX18, market.shareBps(f.productId, w) ?? 0);

  // Two honest orders can meet by accident in a busy market, so a halt needs lost value or real volume;
  // anything less is an alert.
  for (const [w, e] of by)
    if (linked.has(w)) {
      const serious = e.cost > 0n || e.vol > applyBps(equityX18, 500);
      out.push({
        severity: serious ? "halt" : "alert",
        code: "COUNTERPARTY",
        wallets: [w],
        message: "The vault traded with an account linked to its own trader",
      });
    }

  const rare: string[] = [];
  let rareCost = 0n,
    rareDue = 0n;
  for (const [w, e] of by) {
    if (linked.has(w)) continue;
    const excess = e.vol > e.expected * BigInt(Math.round(l.cpExcessFactor));
    if (
      e.n >= l.cpMinFills &&
      min(e.cost, e.due) >= applyBps(equityX18, l.cpLossBps) &&
      e.cost * 10_000n >= totalCost * BigInt(l.cpLossShareBps) &&
      excess
    )
      out.push({
        severity: "halt",
        code: "COUNTERPARTY",
        wallets: [w],
        message: `One account took $${show(e.cost)} from the vault over ${e.n} fills, far more than its share of the market explains`,
      });
    if (e.cost > 0n && e.expected * 10_000n < e.vol * BigInt(l.rareCpMarketShareBps)) {
      rare.push(w);
      rareCost += e.cost;
      rareDue += pos(min(e.cost, e.due));
    }
  }
  // All wallets that hardly trade elsewhere are added up here, so it makes no difference over how many of
  // them the loss was spread. For a single one the amount alone decides, however few its fills; its threshold
  // is higher, as a single match can be bad luck.
  if (
    rare.length > 0 &&
    rareDue >= applyBps(equityX18, rare.length === 1 ? l.cpSoloLossBps : l.rareCpLossBps) &&
    rareCost * 10_000n >= totalCost * BigInt(l.cpLossShareBps)
  )
    out.push({
      severity: "halt",
      code: "COUNTERPARTY",
      wallets: rare,
      message: `${rare.length === 1 ? "One account that hardly trades" : `${rare.length} accounts that hardly trade`} elsewhere took $${show(rareCost)} from the vault`,
    });
  if (unnamedCost >= applyBps(equityX18, l.rareCpLossBps))
    out.push({
      severity: "alert",
      code: "COUNTERPARTY",
      wallets: [],
      message: `$${show(unnamedCost)} was lost to accounts that Nado's history does not name`,
    });
  return out;
}
