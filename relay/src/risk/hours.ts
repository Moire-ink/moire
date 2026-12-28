/**
 * Trading sessions for markets whose oracle depends on a real-world venue.
 *
 * Nado itself reports `market_hours: null` for almost all of these since they trade 24/7 there, so the
 * exchange does NOT tell us when the underlying is closed. Outside the session the oracle becomes a median of
 * other crypto venues, which is thinner. The relay therefore keeps its own calendar and only
 * lets vaults reduce positions outside it.
 */
export type AssetClass = "crypto" | "us_equity" | "commodity" | "fx" | "unsupported";

const US_EQUITIES =
  "QQQ SPY AAPL AMZN GOOGL META MSFT NVDA TSLA AMD AVGO DELL INTC MRVL MU SNDK SPCX BBX MSTR CRCL NBIS HIMS LLY ORCL SKHY SOXL".split(
    " ",
  );

const COMMODITIES = ["XAG", "WTI"];
const FX = ["EURUSD", "GBPUSD", "USDJPY"];

/**
 * What a market is about, for grouping on a page. Decides nothing: rules and trading hours follow
 * `AssetClass` alone.
 */
export type Category = "crypto" | "equity" | "commodity" | "fx";

/**
 * Where it differs from the class the rules use, or that is `unsupported`. Checked against the asset types of
 * Pyth's price feeds; ANTHROPIC has none there and stands for the value of the company. XAUT is a token on
 * gold: it trades around the clock, so its rules stay those of crypto.
 */
const CATEGORIES: Readonly<Record<string, Category>> = {
  XAUT: "commodity",
  ANTHROPIC: "equity",
  ZHIPU: "equity",
  PENG: "equity",
  PONS: "crypto",
  CASHCAT: "crypto",
  ANSEM: "crypto",
};

/** Null when nobody has looked at it. */
export function categoryOf(symbol: string, cls: AssetClass): Category | null {
  return (
    CATEGORIES[symbol.replace(/-PERP$/, "")] ??
    (cls === "us_equity" ? "equity" : cls === "unsupported" ? null : cls)
  );
}

export interface FeedInfo {
  primary: string;
  weekend?: string | undefined;
}

/** Unknown real-world feeds are unsupported on purpose: a new listing must be classified by a human first. */
export function classify(symbol: string, feed: FeedInfo | null): AssetClass {
  const base = symbol.replace(/-PERP$/, "");
  // priced off Nado's own book: self-referential
  if (feed?.weekend && /internal|ema|nado/i.test(feed.weekend)) return "unsupported";
  if (US_EQUITIES.includes(base)) return "us_equity";
  if (COMMODITIES.includes(base)) return "commodity";
  if (FX.includes(base)) return "fx";
  if (feed?.primary === "stork" && !feed.weekend) return "crypto";
  return "unsupported";
}

interface NyTime {
  y: number;
  m: number;
  d: number;
  dow: number;
  minutes: number;
}

const nyFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hourCycle: "h23",
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
});

export function newYork(ms: number): NyTime {
  const p: Record<string, number> = {};
  for (const part of nyFormat.formatToParts(ms))
    if (part.type !== "literal") p[part.type] = Number(part.value);
  const { year: y = 0, month: m = 0, day: d = 0, hour = 0, minute = 0 } = p;
  return { y, m, d, dow: new Date(Date.UTC(y, m - 1, d)).getUTCDay(), minutes: hour * 60 + minute };
}

const key = (m: number, d: number) => m * 100 + d;
const dow = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d)).getUTCDay();

const nth = (y: number, m: number, weekday: number, n: number) =>
  1 + ((weekday - dow(y, m, 1) + 7) % 7) + (n - 1) * 7;

const last = (y: number, m: number, weekday: number) => {
  const end = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return end - ((dow(y, m, end) - weekday + 7) % 7);
};

function goodFriday(y: number): number {
  const a = y % 19,
    b = Math.floor(y / 100),
    c = y % 100,
    d = Math.floor(b / 4),
    e = b % 4;
  const g = Math.floor((8 * b + 13) / 25),
    h = (19 * a + b - d - g + 15) % 30,
    i = Math.floor(c / 4),
    k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7,
    m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31),
    day = ((h + l - 7 * m + 114) % 31) + 1;
  const fri = new Date(Date.UTC(y, month - 1, day - 2));
  return key(fri.getUTCMonth() + 1, fri.getUTCDate());
}

/**
 * Scheduled NYSE full closures. Unscheduled ones (e.g. a day of mourning) must go through `extraClosedDays`.
 */
export function nyseHolidays(y: number): Set<number> {
  const out = new Set<number>([
    key(1, nth(y, 1, 1, 3)),
    key(2, nth(y, 2, 1, 3)),
    goodFriday(y),
    key(5, last(y, 5, 1)),
    key(9, nth(y, 9, 1, 1)),
    key(11, nth(y, 11, 4, 4)),
  ]);
  for (const [m, d] of [
    [1, 1],
    [6, 19],
    [7, 4],
    [12, 25],
  ] as const) {
    const w = dow(y, m, d);
    // A Saturday 1 January is not moved to 31 December.
    if (w === 6) {
      if (m !== 1) out.add(key(m, d - 1));
    } else if (w === 0) out.add(key(m, d + 1));
    else out.add(key(m, d));
  }
  return out;
}

export function nyseEarlyClose(y: number, m: number, d: number): boolean {
  const k = key(m, d);
  return k === key(11, nth(y, 11, 4, 4) + 1) || k === key(12, 24) || k === key(7, 3);
}

/** Buffer around open and close, when the feed switches source and prices jump. */
const EDGE = 15;

export function sessionOpen(
  cls: AssetClass,
  nowMs: number,
  extraClosedDays: readonly string[] = [],
): boolean {
  if (cls === "crypto") return true;
  if (cls === "unsupported") return false;
  const t = newYork(nowMs);
  const iso = `${t.y}-${String(t.m).padStart(2, "0")}-${String(t.d).padStart(2, "0")}`;
  if (nyseHolidays(t.y).has(key(t.m, t.d)) || extraClosedDays.includes(iso)) return false;
  if (cls === "us_equity") {
    if (t.dow === 0 || t.dow === 6) return false;
    const close = nyseEarlyClose(t.y, t.m, t.d) ? 13 * 60 : 16 * 60;
    return t.minutes >= 9 * 60 + 30 + EDGE && t.minutes < close - EDGE;
  }
  // CME-style week: Sunday 18:00 to Friday 17:00 New York, with a daily 17:00-18:00 break.
  const breakStart = 17 * 60 - EDGE,
    breakEnd = 18 * 60 + EDGE;
  if (t.dow === 6) return false;
  if (t.dow === 0) return t.minutes >= breakEnd;
  if (t.dow === 5) return t.minutes < breakStart;
  return t.minutes < breakStart || t.minutes >= breakEnd;
}
