/**
 * How much a market usually trades, from the volumes of whole days that Nado publishes, and which markets
 * count as large.
 *
 * The figure of the last 24 hours alone says little about a usual day. So a market has to show the volume on
 * 10 of the last 14 days before it counts as large, and with a margin above the line; ten rather than more,
 * so that stocks, which hardly trade at weekends, can get there. It stays large until the median of its last
 * seven days is below the line itself. Between the two nothing changes, so a market near the line does not go
 * to and fro.
 */
import type { Saved } from "./market.ts";
import { log } from "./log.ts";
import type { NadoClient } from "./nado/client.ts";
import { inLane } from "./nado/client.ts";
import { ONE } from "./units.ts";

export interface Line {
  volumeX18: bigint;
  marginBps: number;
}

/** Traded on one day (UTC) by product, USD. A product that was not listed yet is missing. */
export interface Day {
  day: number;
  volume: Record<string, number>;
}

interface State {
  line: string;
  large: number[];
  days: Day[];
}

export const LOOK_BACK = 14,
  ENOUGH = 10,
  USUAL = 7;

const DAY = 86_400,
  MOST = 30,
  /** Older than this many days it says nothing any more. */
  OLD = 3,
  AGAIN_MS = 600_000,
  RETRY_MS = 60_000;

/** The lower median of the last seven days that are known. Null without any. */
export function usual(days: readonly Day[], id: number): number | null {
  const v = days
    .slice(-USUAL)
    .flatMap((d) => d.volume[id] ?? [])
    .sort((a, b) => a - b);
  return v.length ? v[(v.length - 1) >> 1]! : null;
}

/** Which markets are large after the last of these days. */
export function largeAfter(
  days: readonly Day[],
  was: ReadonlySet<number>,
  line: number,
  marginBps: number,
): Set<number> {
  const out = new Set<number>(),
    last = days.slice(-LOOK_BACK),
    high = line * (1 + marginBps / 10_000);
  for (const id of Object.keys(last.at(-1)?.volume ?? {}).map(Number)) {
    if ((usual(days, id) ?? 0) < line) continue;
    if (was.has(id) || last.filter((d) => (d.volume[id] ?? 0) >= high).length >= ENOUGH) out.add(id);
  }
  return out;
}

/** Whole days out of Nado's running totals. A gap between two looks is spread over its days. */
export function wholeDays(totals: readonly { time: number; volume: ReadonlyMap<number, bigint> }[]): Day[] {
  const ends = totals.filter((t) => t.time % DAY >= DAY - 3600).sort((a, b) => a.time - b.time),
    out: Day[] = [];
  for (const [i, b] of ends.entries()) {
    const a = ends[i - 1],
      day = Math.floor(b.time / DAY),
      n = a ? day - Math.floor(a.time / DAY) : 0;
    if (!a || n < 1) continue;
    const volume: Record<string, number> = {};
    for (const [id, x] of b.volume) {
      const from = a.volume.get(id);
      if (from !== undefined && x >= from) volume[id] = Math.round(Number((x - from) / ONE) / n);
    }
    for (let d = day - n + 1; d <= day; d++) out.push({ day: d, volume });
  }
  return out;
}

export class Volumes {
  private state: State | null = null;
  private next = -Infinity;
  private busy: Promise<void> | null = null;
  private readonly nado: NadoClient;
  private readonly now: () => number;
  private readonly line: Line;
  private readonly saved: Saved | undefined;
  private readonly key: string;

  constructor(nado: NadoClient, now: () => number, line: Line, saved?: Saved) {
    this.nado = nado;
    this.now = now;
    this.line = line;
    this.saved = saved;
    this.key = `${line.volumeX18}:${line.marginBps}`;
    try {
      const s = JSON.parse(saved?.load() ?? "null") as State | null;
      if (s && s.line === this.key && s.days.length) this.state = s;
    } catch {
      /* read again from Nado */
    }
  }

  private today = (): number => Math.floor(this.now() / 1000 / DAY);

  private known = (): State | null =>
    this.state && this.today() - this.state.days.at(-1)!.day <= OLD ? this.state : null;

  /**
   * Brings the figures up to date behind the caller's back; only the very first time there is something to
   * wait for.
   */
  async refresh(ids: number[]): Promise<void> {
    if (
      !this.busy &&
      this.now() >= this.next &&
      ids.length &&
      (this.state?.days.at(-1)?.day ?? -1) < this.today() - 1
    )
      this.busy = inLane("keeper", () => this.load(ids))
        .then(
          () => {
            this.next = this.now() + AGAIN_MS;
          },
          (e: unknown) => {
            this.next = this.now() + RETRY_MS;
            log.warn("the daily volumes of the markets could not be read", {
              error: String(e).slice(0, 200),
            });
          },
        )
        .finally(() => {
          this.busy = null;
        });
    if (!this.known() && this.busy) await this.busy;
  }

  private async load(ids: number[]): Promise<void> {
    const last = this.state?.days.at(-1)?.day ?? -Infinity,
      behind = this.today() - last,
      fresh = behind + 1 > MOST,
      was = fresh ? null : this.state;
    const got = wholeDays(await this.nado.volumeTotals(ids, fresh ? MOST : behind + 1));
    let days = was?.days ?? [],
      large: ReadonlySet<number> = new Set(was?.large);
    for (const d of got)
      if (d.day < this.today() && d.day > (days.at(-1)?.day ?? -Infinity)) {
        days = [...days, d].slice(-LOOK_BACK);
        large = largeAfter(days, large, Number(this.line.volumeX18 / ONE), this.line.marginBps);
      }
    if (!days.length || days === was?.days) return;
    this.state = { line: this.key, large: [...large], days };
    this.saved?.save(JSON.stringify(this.state));
  }

  /** Not large unless it is known to be. */
  of(id: number): { small: boolean; volumeDayX18: bigint | null } {
    const s = this.known(),
      v = s && usual(s.days, id);
    return { small: !s?.large.includes(id), volumeDayX18: v === null ? null : BigInt(v) * ONE };
  }

  /** Until when this is known, unix seconds of the end of the last day. Null: not at all. */
  day = (): number | null => {
    const s = this.known();
    return s ? (s.days.at(-1)!.day + 1) * DAY : null;
  };
}
