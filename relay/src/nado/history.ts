/**
 * What a wallet has done on Nado, from the archive's `portfolio_history`: daily points since the account
 * exists, deposits and withdrawals netted out.
 */

export interface Series {
  time: number[];
  value: number[];
  pnl: number[];
  perpPnl: number[];
  volume: number[];
}

export interface Account {
  name: string;
  series: Series;
}

/** Figures in USDT0. All cross-margin accounts of the wallet together, each with its isolated positions. */
export interface TradingHistory {
  hasAccount: boolean;
  /** More accounts than we look at: the sums would be incomplete, so there are none. */
  tooManyAccounts: boolean;
  accounts: number;
  firstTradeAt: number | null;
  lastTradeAt: number | null;
  /** Days with at least one trade. */
  activeDays: number | null;
  pnl: number | null;
  perpPnl: number | null;
  volume: number | null;
  accountValue: number | null;
  /**
   * Largest fall from a peak, bps, from daily points: what happened within a day is not in it, so the real
   * one is at least this.
   */
  maxDrawdownBps: number | null;
  /** Time of the newest point. */
  asOf: number | null;
  /**
   * [time, all-time PnL], from just before the first trade to the newest point, which equals `pnl`. Absent in
   * what older versions stored.
   */
  history?: [number, number][];
}

/** Points kept for a chart. */
const MOST_POINTS = 120;

export const NO_ACCOUNT: TradingHistory = {
  hasAccount: false,
  tooManyAccounts: false,
  accounts: 0,
  firstTradeAt: null,
  lastTradeAt: null,
  activeDays: null,
  pnl: null,
  perpPnl: null,
  volume: null,
  accountValue: null,
  maxDrawdownBps: null,
  asOf: null,
  history: [],
};

export function parseHistory(raw: unknown): Series {
  const scope = (name: string): Record<string, [number, number][]> => {
    const o = (raw as Record<string, unknown> | null)?.[name] as Record<string, unknown> | undefined;
    if (typeof o !== "object" || o === null) throw new Error(`Nado: no ${name} history`);
    return Object.fromEntries(
      ["accountValueHistory", "pnlHistory", "volumeHistory"].map((k) => {
        const list = o[k];
        if (!Array.isArray(list)) throw new Error(`Nado: expected array at ${name}.${k}`);
        return [
          k,
          list.map((p): [number, number] => {
            const t = Number(p?.[0]),
              v = typeof p?.[1] === "string" && /^-?\d+(\.\d+)?(e-?\d+)?$/i.test(p[1]) ? Number(p[1]) : NaN;
            if (!Number.isSafeInteger(t) || !Number.isFinite(v))
              throw new Error(`Nado: bad point in ${name}.${k}`);
            return [t, v];
          }),
        ];
      }),
    );
  };
  const s = scope("spot"),
    p = scope("perp"),
    time = p.pnlHistory!.map(([t]) => t),
    out: Series = { time, value: [], pnl: [], perpPnl: [], volume: [] };
  for (const list of [...Object.values(s), ...Object.values(p)])
    if (list.length !== time.length || list.some(([t], i) => t !== time[i]))
      throw new Error("Nado: history series are not aligned");
  time.forEach((t, i) => {
    if (i && t <= time[i - 1]!) throw new Error("Nado: history is not in order");
    out.value.push(s.accountValueHistory![i]![1] + p.accountValueHistory![i]![1]);
    out.pnl.push(s.pnlHistory![i]![1] + p.pnlHistory![i]![1]);
    out.perpPnl.push(p.pnlHistory![i]![1]);
    out.volume.push(s.volumeHistory![i]![1] + p.volumeHistory![i]![1]);
  });
  return out;
}

/** Days (unix seconds of their midnight) with trades, from `portfolio_calendar`. */
export function parseCalendar(raw: unknown): number[] {
  const days = new Set<number>();
  for (const scope of ["spot", "perp"]) {
    const list = (raw as Record<string, unknown> | null)?.[scope];
    if (!Array.isArray(list)) throw new Error(`Nado: no ${scope} calendar`);
    for (const d of list) {
      const date = Number(d?.date),
        n = Number(d?.trade_count ?? NaN);
      if (!Number.isSafeInteger(date) || !Number.isInteger(n) || n < 0)
        throw new Error("Nado: bad day in the calendar");
      if (n > 0) days.add(date);
    }
  }
  return [...days];
}

/**
 * Older points are up to a week apart. Several days of trading would then count as one, and the first trade
 * look younger than it was.
 */
export const hasGaps = (s: Series): boolean =>
  s.time.some((t, i) => i > 0 && t - s.time[i - 1]! > 90_000 && s.volume[i]! > s.volume[i - 1]!);

/** Several accounts as one: the last known figure of each at every point in time. */
function together(all: Series[]): Series {
  if (all.length === 1) return all[0]!;
  const time = [...new Set(all.flatMap((s) => s.time))].sort((a, b) => a - b),
    out: Series = { time, value: [], pnl: [], perpPnl: [], volume: [] },
    at = all.map(() => -1);
  for (const t of time) {
    all.forEach((s, k) => {
      while (at[k]! + 1 < s.time.length && s.time[at[k]! + 1]! <= t) at[k]!++;
    });
    for (const f of ["value", "pnl", "perpPnl", "volume"] as const)
      out[f].push(all.reduce((x, s, k) => x + (at[k]! >= 0 ? s[f][at[k]!]! : 0), 0));
  }
  return out;
}

/**
 * At most `MOST_POINTS`: evenly spread, always with the first, the last, the highest and the lowest, so that
 * thinning hides no fall.
 */
function curve(s: Series): [number, number][] {
  const from = s.volume.findIndex((v) => v > 0),
    last = s.time.length - 1;
  if (from < 0) return [];
  const start = Math.max(0, from - 1),
    n = last - start,
    keep = new Set<number>(),
    room = MOST_POINTS - 2;
  if (n < MOST_POINTS) for (let i = start; i <= last; i++) keep.add(i);
  else {
    for (let k = 0; k < room; k++) keep.add(start + Math.round((n * k) / (room - 1)));
    let hi = start,
      lo = start;
    for (let i = start; i <= last; i++) {
      if (s.pnl[i]! > s.pnl[hi]!) hi = i;
      if (s.pnl[i]! < s.pnl[lo]!) lo = i;
    }
    keep.add(hi).add(lo);
  }
  return [...keep].sort((a, b) => a - b).map((i) => [s.time[i]!, s.pnl[i]!]);
}

/** `tradeDays`: days with trades from the calendar, for accounts whose points have gaps. */
export function summarise(accounts: Account[], tradeDays: Iterable<number> = []): TradingHistory {
  const withData = accounts.filter((a) => a.series.time.length);
  if (!withData.length) return { ...NO_ACCOUNT, hasAccount: accounts.length > 0, accounts: accounts.length };
  const s = together(withData.map((a) => a.series)),
    last = s.time.length - 1;
  let first: number | null = null,
    lastTrade: number | null = null,
    days = 0,
    index = 1,
    peak = 1,
    worst = 0;
  if (s.volume[0]! > 0) {
    first = lastTrade = s.time[0]!;
    days = 1;
  }
  for (let i = 1; i <= last; i++) {
    // the later end of the interval: never older than it was
    if (s.volume[i]! > s.volume[i - 1]!) {
      first ??= s.time[i]!;
      lastTrade = s.time[i]!;
      days++;
    }
    // Return on what was in the account: what it held before, or, after a deposit, what the result was earned
    // with.
    const gain = s.pnl[i]! - s.pnl[i - 1]!,
      base = Math.max(s.value[i - 1]!, s.value[i]! - gain);
    if (gain !== 0) index *= base > 0 ? Math.max(0, 1 + gain / base) : gain < 0 ? 0 : 1;
    peak = Math.max(peak, index);
    worst = Math.max(worst, 1 - index / peak);
  }
  const known = [...new Set(tradeDays)].sort((a, b) => a - b);
  days = Math.max(days, known.length);
  if (known.length && first !== null) first = Math.min(first, known[0]! + 86_400);
  return {
    hasAccount: true,
    tooManyAccounts: false,
    accounts: accounts.length,
    firstTradeAt: first,
    lastTradeAt: lastTrade,
    activeDays: days,
    pnl: s.pnl[last]!,
    perpPnl: s.perpPnl[last]!,
    volume: s.volume[last]!,
    accountValue: s.value[last]!,
    maxDrawdownBps: first === null ? null : Math.round(worst * 10_000),
    asOf: s.time[last]!,
    history: curve(s),
  };
}
