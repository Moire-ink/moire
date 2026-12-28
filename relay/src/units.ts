/** Fixed-point helpers. Money, prices and sizes are bigint scaled by 1e18 everywhere in the relay. */
export const ONE = 10n ** 18n;
/** USDT0 has 6 decimals on chain; Nado reports 18. */
export const USDT_TO_X18 = 10n ** 12n;

export const abs = (a: bigint): bigint => (a < 0n ? -a : a);
export const min = (a: bigint, ...r: bigint[]): bigint => r.reduce((m, x) => (x < m ? x : m), a);
export const max = (a: bigint, ...r: bigint[]): bigint => r.reduce((m, x) => (x > m ? x : m), a);
export const pos = (a: bigint): bigint => (a > 0n ? a : 0n);
export const mul = (a: bigint, b: bigint): bigint => (a * b) / ONE;
export const div = (a: bigint, b: bigint): bigint => (a * ONE) / b;
export const applyBps = (a: bigint, bps: number): bigint => (a * BigInt(Math.round(bps * 100))) / 1_000_000n;

/** a / b in basis points (rounded down); Infinity when b is not positive and a is. */
export const ratioBps = (a: bigint, b: bigint): number => {
  if (b <= 0n) return a > 0n ? Infinity : 0;
  return Number((a * 1_000_000n) / b) / 100;
};

export const usd = (n: number): bigint => BigInt(Math.round(n * 1e6)) * 10n ** 12n;
/** For log lines and API messages only, never for decisions. */
export const show = (x: bigint, digits = 2): string => (Number(x) / 1e18).toFixed(digits);
export const roundDown = (a: bigint, step: bigint): bigint => (step > 0n ? a - (a % step) : a);

export const roundUp = (a: bigint, step: bigint): bigint =>
  step > 0n && a % step !== 0n ? a - (a % step) + step : a;

/** Exact decimal conversion of a JS number coming from an API (rates, volumes). */
export const fromNumber = (n: number): bigint => {
  if (!Number.isFinite(n) || Math.abs(n) >= 1e21) throw new Error("not a usable number");
  const [i = "0", f = ""] = n.toFixed(12).split(".");
  const neg = i.startsWith("-");
  const v = BigInt(i.replace("-", "")) * ONE + BigInt(f.padEnd(18, "0"));
  return neg ? -v : v;
};
