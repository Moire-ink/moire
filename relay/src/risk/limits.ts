import { usd } from "../units.ts";

/**
 * Platform-wide limits. All size limits scale with live equity, book depth or open interest, never with vault
 * level.
 */
export interface Limits {
  // --- price ---
  /** IOC/FOK: worst limit price, bps beyond the reference (the less favourable of oracle and mid). */
  takerBandBps: number;
  /**
   * Anything that can rest on the book. Tighter: a resting order at a bad price is a free option for others.
   */
  makerBandBps: number;
  /**
   * A resting order loses to whoever sees a price move first, so its reservation includes a move of this
   * size: the largest recent move between two looks at the market, kept within these bounds.
   */
  restAllowanceMinBps: number;
  restAllowanceMaxBps: number;
  /**
   * Cap on the total worth of resting orders, x100 of equity. 0 = off: each order already reserves its worst
   * cost from the budgets.
   */
  maxRestingX100: number;
  /** Expected average fill against the visible book. */
  maxSlippageBps: number;
  /** Book mid and oracle further apart than this: no new exposure. */
  maxDislocationBps: number;
  maxSpreadBps: number;
  // --- market quality ---
  minVolume24hX18: bigint;
  /** One side. */
  minOpenInterestX18: bigint;
  /** Each side, within takerBandBps. */
  minDepthX18: bigint;
  /**
   * 1: markets below the three figures above are not refused but get the smaller sizes, tighter prices and
   * loss budgets below. 0 = refused.
   */
  thinMarkets: number;
  /** Even then these must be there, or the position could not be closed again. */
  thinMinVolume24hX18: bigint;
  thinMinOpenInterestX18: bigint;
  thinMinDepthX18: bigint;
  thinMaxSpreadBps: number;
  /** Position and orders in one thin market, bps of equity; and in all of them together. */
  thinPositionBps: number;
  thinTotalBps: number;
  /** And at most this share of the depth near the price, of a day's volume and of open interest. */
  thinDepthShareBps: number;
  thinVolumeShareBps: number;
  thinOiShareBps: number;
  thinTakerBandBps: number;
  thinMakerBandBps: number;
  /** Lost in thin markets, bps of equity, open positions included: beyond it no new ones there. */
  thinLoss24hBps: number;
  thinLoss7dBps: number;
  thinLoss30dBps: number;
  /** The counterparty detector looks at thin markets separately, with its thresholds divided by this. */
  thinDetectorFactor: number;
  /**
   * A market that trades less than this on a usual day is small, see volumes.ts: position, resting orders and
   * armed stop entries together are worth at most `smallPositionBps` of equity there. 0 = no such limit. To
   * count as large a market needs the margin on top.
   */
  smallVolumeX18: bigint;
  smallVolumeMarginBps: number;
  smallPositionBps: number;
  // --- size ---
  orderDepthShareBps: number;
  positionDepthShareBps: number;
  positionOiShareBps: number;
  /** On top of the vault's own on-chain maximum. null = none (default). */
  platformMaxLeverageX100: number | null;
  /** Maintenance margin after the trade / equity. Keeps the vault far from liquidation. */
  maxMarginUsageBps: number;
  // --- value leakage budgets, bps of equity, price cost only, without fees ---
  costBudget24hBps: number;
  costBudget7dBps: number;
  costBudget30dBps: number;
  /** Extra room, as a share of the budgets, that only reduce-only orders may use. */
  reduceBudgetExtraBps: number;
  /** Traded volume per 24h, x100 of equity. null = none (default). High fees raise an alert either way. */
  turnover24hX100: number | null;
  /** Funding the product's position would pay per day, bps of equity. */
  maxFundingCostDayBps: number;
  /**
   * The relay itself closes a position that has paid this much funding within 24h, bps of equity. 0 = off.
   */
  fundingCloseDayBps: number;
  /** Reduce-only after losing this much within 24h. null = none (default). */
  maxDailyLossBps: number | null;
  // --- rate ---
  ordersPerMinute: number;
  ordersPerDay: number;
  maxOpenOrders: number;
  /**
   * Markets in which a vault may have a position at the same time, those counted where an order or a stop
   * entry could still open one. Every position makes `settle()` dearer, and the contract has no bound for it.
   */
  maxOpenMarkets: number;
  // --- time ---
  maxIntentAgeSec: number;
  maxOrderTtlSec: number;
  /**
   * How long a trader's limit order may stand. At Nado it never has more than `maxOrderTtlSec`; the relay
   * renews it, see standing.ts.
   */
  maxStandingSec: number;
  minOrderTtlSec: number;
  maxOracleAgeMs: number;
  maxBookAgeMs: number;
  maxAccountAgeMs: number;
  extraClosedDays: string[];
  // --- counterparty detector ---
  cpMinFills: number;
  cpLossBps: number;
  cpLossShareBps: number;
  cpExcessFactor: number;
  rareCpMarketShareBps: number;
  rareCpLossBps: number;
  /** The same for a single account, however few fills it took. */
  cpSoloLossBps: number;
  // --- relay-driven reductions ---
  /**
   * Where forced reductions start, how far they may widen, and the band used once the cost cap is spent or
   * the price is in doubt.
   */
  unwindBandBps: number;
  unwindMaxBandBps: number;
  unwindTightBandBps: number;
  /**
   * One step wider needs both: this many slices sent and not filled, and this much time since the last step.
   */
  unwindMissesPerStep: number;
  unwindWidenEverySec: number;
  /** Pause between two slices in one market, for the book to refill. Not observed in an emergency. */
  unwindSliceGapSec: number;
  /**
   * What forced reductions of one vault may cost, bps of equity. Beyond it they go on at the tight band only,
   * see `tightBand` in unwind.ts.
   */
  unwindCostCap24hBps: number;
  unwindCostCap7dBps: number;
  unwindCostCap30dBps: number;
  /** Extra cost one admin action `widen_unwind_vault` allows during the following hour. */
  unwindAdminExtraBps: number;
  unwindDepthShareBps: number;
  deleverageAtMarginUsageBps: number;
  /**
   * Close to liquidation: no cost cap and no waiting, but never a worse price than liquidation itself would
   * give.
   */
  emergencyMarginUsageBps: number;
}

export const DEFAULT_LIMITS: Limits = {
  takerBandBps: 30,
  makerBandBps: 10,
  maxSlippageBps: 15,
  maxDislocationBps: 40,
  maxSpreadBps: 15,
  restAllowanceMinBps: 10,
  restAllowanceMaxBps: 50,
  maxRestingX100: 0,
  minVolume24hX18: usd(100_000),
  minOpenInterestX18: usd(100_000),
  minDepthX18: usd(50_000),
  thinMarkets: 1,
  thinMinVolume24hX18: usd(2000),
  thinMinOpenInterestX18: usd(2000),
  thinMinDepthX18: usd(1000),
  thinMaxSpreadBps: 40,
  thinPositionBps: 100,
  thinTotalBps: 300,
  thinDepthShareBps: 1000,
  thinVolumeShareBps: 500,
  thinOiShareBps: 500,
  thinTakerBandBps: 15,
  thinMakerBandBps: 5,
  thinLoss24hBps: 50,
  thinLoss7dBps: 100,
  thinLoss30dBps: 200,
  thinDetectorFactor: 3,
  smallVolumeX18: usd(2_000_000),
  smallVolumeMarginBps: 2000,
  smallPositionBps: 2500,
  orderDepthShareBps: 2500,
  positionDepthShareBps: 10_000,
  positionOiShareBps: 2000,
  platformMaxLeverageX100: null,
  maxMarginUsageBps: 4000,
  costBudget24hBps: 100,
  costBudget7dBps: 300,
  costBudget30dBps: 600,
  reduceBudgetExtraBps: 5000,
  turnover24hX100: null,
  maxFundingCostDayBps: 50,
  fundingCloseDayBps: 0,
  maxDailyLossBps: null,
  ordersPerMinute: 20,
  ordersPerDay: 500,
  maxOpenOrders: 20,
  maxOpenMarkets: 50,
  maxIntentAgeSec: 60,
  maxOrderTtlSec: 3600,
  maxStandingSec: 30 * 86_400,
  minOrderTtlSec: 5,
  maxOracleAgeMs: 60_000,
  maxBookAgeMs: 10_000,
  maxAccountAgeMs: 10_000,
  extraClosedDays: [],
  cpMinFills: 4,
  cpLossBps: 25,
  cpLossShareBps: 5000,
  cpExcessFactor: 3,
  rareCpMarketShareBps: 100,
  rareCpLossBps: 40,
  cpSoloLossBps: 50,
  unwindBandBps: 30,
  unwindMaxBandBps: 150,
  unwindTightBandBps: 10,
  unwindDepthShareBps: 3000,
  deleverageAtMarginUsageBps: 6000,
  emergencyMarginUsageBps: 8000,
  unwindMissesPerStep: 3,
  unwindWidenEverySec: 180,
  unwindSliceGapSec: 15,
  unwindCostCap24hBps: 100,
  unwindCostCap7dBps: 200,
  unwindCostCap30dBps: 300,
  unwindAdminExtraBps: 300,
};

/** The vault's own limit, tightened by the platform's if one is set. */
export const leverageLimit = (vaultMaxX100: number, l: Limits): number =>
  Math.min(vaultMaxX100, l.platformMaxLeverageX100 ?? Infinity);

/**
 * Operator overrides from RISK_LIMITS_JSON. Unknown or mistyped fields abort startup instead of being
 * ignored.
 */
export function parseLimits(json: string | undefined): Limits {
  const out: Limits = { ...DEFAULT_LIMITS };
  if (!json) return out;
  const raw = JSON.parse(json) as Record<string, unknown>;
  for (const [k, v] of Object.entries(raw)) {
    if (!Object.hasOwn(DEFAULT_LIMITS, k)) throw new Error(`RISK_LIMITS_JSON: unknown field ${k}`);
    const cur = DEFAULT_LIMITS[k as keyof Limits];
    let next: unknown;
    if (cur === null) {
      // an optional limit: null or a positive number
      if (v !== null && (typeof v !== "number" || !Number.isFinite(v) || v <= 0))
        throw new Error(`RISK_LIMITS_JSON: ${k} must be null or a positive number`);
      (out as unknown as Record<string, unknown>)[k] = v;
      continue;
    }
    if (typeof cur === "bigint") {
      if (typeof v !== "string" || !/^\d+$/.test(v))
        throw new Error(`RISK_LIMITS_JSON: ${k} must be an integer string (x18)`);
      next = BigInt(v);
    } else if (Array.isArray(cur)) {
      if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && /^\d{4}-\d\d-\d\d$/.test(x)))
        throw new Error(`RISK_LIMITS_JSON: ${k} must be a list of YYYY-MM-DD`);
      next = v;
    } else {
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0)
        throw new Error(`RISK_LIMITS_JSON: ${k} must be a non-negative number`);
      next = v;
    }
    (out as unknown as Record<string, unknown>)[k] = next;
  }
  return out;
}
