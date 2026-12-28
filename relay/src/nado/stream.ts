/**
 * Nado's public event stream: one connection for the whole relay. Events only make answers faster or void
 * what we remember; no right and no budget ever rests on one.
 */
import { errText, log } from "../log.ts";
import type { Book, Level } from "../risk/types.ts";

export interface Wanted {
  type: "book_depth" | "fill" | "position_change";
  product_id: number | null;
  subaccount?: string;
}

export type StreamEvent = Record<string, unknown> & { type: string };

/** The part of a browser WebSocket that is used, so that tests can bring their own. */
export interface Socket {
  readyState: number;
  send(t: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
}

export type OpenSocket = (url: string) => Socket;

const PING_MS = 2000,
  SILENT_MS = 10_000,
  MAX_WAIT_MS = 30_000;

export class NadoStream {
  private socket: Socket | null = null;
  private readonly wanted = new Map<string, Wanted>();
  private readonly ids = new Map<number, string>();
  /** When Nado confirmed each subscription of this connection. */
  private readonly confirmed = new Map<string, number>();
  private id = 0;
  private heardMs = 0;
  private pingedMs = 0;
  private retryAt = 0;
  private wait = 1000;
  /** Everything that had happened by this moment has been delivered to us. */
  private provenMs = -Infinity;
  private readonly url: string;
  private readonly open: OpenSocket;
  private readonly now: () => number;
  onEvent: (e: StreamEvent) => void = () => undefined;
  /** Subscriptions are gone; whatever was built on them is worthless. */
  onDrop: () => void = () => undefined;

  constructor(
    url: string,
    now: () => number,
    open: OpenSocket = (u) => new WebSocket(u) as unknown as Socket,
  ) {
    this.url = url;
    this.now = now;
    this.open = open;
  }

  /** `key` names the subscription; null ends it. */
  want(key: string, w: Wanted | null): void {
    if (w ? this.wanted.has(key) : !this.wanted.has(key)) return;
    const old = this.wanted.get(key);
    w ? this.wanted.set(key, w) : this.wanted.delete(key);
    this.confirmed.delete(key);
    if (this.socket?.readyState === 1) this.ask(key, w ? "subscribe" : "unsubscribe", (w ?? old)!);
  }

  private ask(key: string, method: string, stream: Wanted): void {
    this.ids.set(++this.id, method === "subscribe" ? key : "");
    this.socket!.send(JSON.stringify({ method, stream, id: this.id }));
  }

  /**
   * Since when this subscription has been delivering without a break, if the connection was alive within the
   * last `withinMs`; else null.
   */
  since(key: string, withinMs: number): number | null {
    return this.now() - this.provenMs <= withinMs ? (this.confirmed.get(key) ?? null) : null;
  }

  /** Call often. Connects when something is wanted, and proves the connection alive. */
  tick(): void {
    const now = this.now();
    if (!this.socket) {
      if (this.wanted.size && now >= this.retryAt) this.connect();
      return;
    }
    if (now - this.heardMs > SILENT_MS) {
      log.warn("Nado's stream went silent; reconnecting");
      return this.drop();
    }
    if (this.socket.readyState !== 1 || now - this.pingedMs < PING_MS) return;
    this.pingedMs = now;
    this.ids.set(++this.id, "");
    this.socket.send(JSON.stringify({ method: "ping", client_time: String(now), id: this.id }));
  }

  private connect(): void {
    const now = this.now();
    this.heardMs = now;
    this.retryAt = now + this.wait;
    this.wait = Math.min(this.wait * 2, MAX_WAIT_MS);
    let s: Socket;
    try {
      s = this.open(this.url);
    } catch (e) {
      log.warn("Nado's stream cannot be opened", { error: errText(e) });
      return;
    }
    this.socket = s;
    s.onopen = () => {
      if (this.socket === s) {
        this.heardMs = this.now();
        for (const [k, w] of this.wanted) this.ask(k, "subscribe", w);
      }
    };
    s.onmessage = (e) => {
      if (this.socket === s) this.receive(e.data);
    };
    s.onclose = () => {
      if (this.socket === s) this.drop();
    };
    s.onerror = () => undefined; // a close follows
  }

  private drop(): void {
    const s = this.socket;
    this.socket = null;
    this.confirmed.clear();
    this.ids.clear();
    this.provenMs = -Infinity;
    try {
      s?.close();
    } catch {
      /* it is gone anyway */
    }
    this.onDrop();
  }

  close(): void {
    this.wanted.clear();
    if (this.socket) this.drop();
  }

  private receive(data: unknown): void {
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(String(data)) as Record<string, unknown>;
    } catch {
      return;
    }
    this.heardMs = this.now();
    if (typeof m.type === "string") {
      try {
        this.onEvent(m as StreamEvent);
      } catch (e) {
        log.warn("an event of Nado's stream could not be used", { type: m.type, error: errText(e) });
      }
      return;
    }
    if (typeof m.id !== "number") return;
    const key = this.ids.get(m.id),
      r = m.result as { method?: string; client_time?: unknown } | null | undefined;
    this.ids.delete(m.id);
    // Events come in order, so all that happened before we asked is here by now.
    if (r?.method === "pong") {
      const t = Number(r.client_time);
      if (t <= this.now()) this.provenMs = Math.max(this.provenMs, t);
      this.wait = 1000;
      return;
    }
    if (key && this.wanted.has(key))
      m.error
        ? log.warn("Nado refused a subscription", { key, error: String(m.error).slice(0, 200) })
        : this.confirmed.set(key, this.now());
  }
}

const levels = (v: unknown): [bigint, bigint][] =>
  (v as [string, string][]).map(([p, q]) => [BigInt(p), BigInt(q)]);

interface Diff {
  last: bigint;
  max: bigint;
  bids: [bigint, bigint][];
  asks: [bigint, bigint][];
}

/** As many levels as a direct read gives. */
const DEPTH = 100,
  KEEP = 200;

/**
 * An order book kept up to date by changes. Each names the one before it, so a lost one is noticed; then the
 * book is void until read again.
 */
export class StreamedBook {
  private bids = new Map<bigint, bigint>();
  private asks = new Map<bigint, bigint>();
  private at: bigint | null = null;
  private recent: Diff[] = [];
  private made: Book | null = null;
  /** Asked for the book, not answered yet. */
  loading = false;
  loadedMs = -Infinity;

  apply(e: StreamEvent): void {
    const d: Diff = {
        last: BigInt(e.last_max_timestamp as string),
        max: BigInt(e.max_timestamp as string),
        bids: levels(e.bids),
        asks: levels(e.asks),
      },
      before = this.recent.at(-1);
    if (before && before.max !== d.last) {
      this.reset();
    }
    this.recent.push(d);
    if (this.recent.length > 400) this.recent.shift();
    if (this.at !== null) this.merge(d);
  }

  private merge(d: Diff): void {
    for (const [side, list] of [
      [this.bids, d.bids],
      [this.asks, d.asks],
    ] as const)
      for (const [p, q] of list) q > 0n ? side.set(p, q) : side.delete(p);
    this.at = d.max;
    this.made = null;
  }

  reset(): void {
    this.at = null;
    this.recent = [];
    this.made = null;
    this.loadedMs = -Infinity;
  }

  /** A directly read book plus the changes since. False: the changes we have do not reach back to it. */
  load(book: Book, ns: bigint, nowMs: number): boolean {
    const later = this.recent.filter((d) => d.max > ns),
      first = later[0] ?? null;
    if (first && first.last > ns && first === this.recent[0]) return false;
    this.bids = new Map(book.bids as [bigint, bigint][]);
    this.asks = new Map(book.asks as [bigint, bigint][]);
    this.at = ns;
    this.made = null;
    this.loadedMs = nowMs;
    for (const d of later) this.merge(d);
    return true;
  }

  get(): Book | null {
    if (this.at === null) return null;
    if (!this.made) {
      const sort = (m: Map<bigint, bigint>, dir: 1 | -1): Level[] => {
        const l = [...m].sort((a, b) => (a[0] < b[0] ? -dir : dir));
        for (const [p] of l.splice(KEEP)) m.delete(p);
        return l.slice(0, DEPTH);
      };
      this.made = {
        bids: sort(this.bids, -1),
        asks: sort(this.asks, 1),
        timeMs: Number(this.at / 1_000_000n),
      };
      const b = this.made.bids[0],
        a = this.made.asks[0];
      // cannot be: something was missed
      if (b && a && b[0] >= a[0]) {
        this.reset();
        return null;
      }
    }
    return this.made;
  }
}
