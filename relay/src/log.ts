/**
 * JSON lines to stdout. Anything that looks like a secret is masked even if a caller passes it by mistake.
 */
const SECRET_KEY = /secret|private|passw|token|master|authorization|signature|^key$|mnemonic/i;
const secrets = new Set<string>();

/** Register an exact string that must never appear in output. */
export const neverLog = (s: string | undefined): void => {
  if (s && s.length >= 8) {
    secrets.add(s);
    secrets.add(s.replace(/^0x/, ""));
  }
};

export function redact(v: unknown, depth = 0): unknown {
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "string") {
    let s = v;
    for (const x of secrets) s = s.split(x).join("[redacted]");
    return s.length > 2000 ? `${s.slice(0, 2000)}…` : s;
  }
  if (v instanceof Error) return redact(v.message, depth);
  if (typeof v !== "object" || v === null) return v;
  if (depth > 6) return "[deep]";
  if (Array.isArray(v)) return v.slice(0, 100).map((x) => redact(x, depth + 1));
  return Object.fromEntries(
    Object.entries(v).map(([k, x]) => [k, SECRET_KEY.test(k) ? "[redacted]" : redact(x, depth + 1)]),
  );
}

type Level = "info" | "warn" | "error";

let sink = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

export const setLogSink = (f: (line: string) => void): void => {
  sink = f;
};

const emit = (level: Level, msg: string, data?: Record<string, unknown>) =>
  sink(
    JSON.stringify({
      t: new Date().toISOString(),
      level,
      msg: redact(msg),
      ...(data ? (redact(data) as object) : {}),
    }),
  );

export const log = {
  info: (m: string, d?: Record<string, unknown>) => emit("info", m, d),
  warn: (m: string, d?: Record<string, unknown>) => emit("warn", m, d),
  error: (m: string, d?: Record<string, unknown>) => emit("error", m, d),
};

export const errText = (e: unknown): string =>
  String(
    redact(
      e instanceof Error
        ? "shortMessage" in e && typeof e.shortMessage === "string"
          ? e.shortMessage
          : e.message
        : String(e),
    ),
  );
