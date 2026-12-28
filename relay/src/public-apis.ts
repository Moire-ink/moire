/**
 * The two public services besides Nado: X (does this tweet exist, who wrote it, what does it say) and Ethos
 * (reputation score). Both are other people's servers: the host is fixed here, redirects are refused, answers
 * are size-limited and treated as untrusted text.
 */
import { ApiError } from "./errors.ts";
import { errText } from "./log.ts";

const TIMEOUT_MS = 6000,
  MAX_BYTES = 128 * 1024;

const HANDLE = /^[A-Za-z0-9_]{1,15}$/;

/** "@Name" or "Name" as typed by a person; null when it cannot be an X handle. */
export const parseHandle = (v: unknown): string | null => {
  const h = typeof v === "string" ? v.trim().replace(/^@/, "") : "";
  return HANDLE.test(h) ? h : null;
};

/** Only the number survives: nothing else of what the caller typed is ever sent anywhere. */
export const parseTweetUrl = (v: unknown): string | null => {
  const m =
    typeof v === "string" && v.length <= 300
      ? /^https:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/(?:[A-Za-z0-9_]{1,15}|i\/web)\/status\/([1-9]\d{0,18})(?:[/?#]\S*)?$/.exec(
          v.trim(),
        )
      : null;
  return m ? m[1]! : null;
};

export const tweetUrl = (handle: string, id: string): string => `https://x.com/${handle}/status/${id}`;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/**
 * The words of the tweet: only the first paragraph, which holds its text. The author's display name follows
 * after it and could say anything.
 */
export function tweetText(html: string): string | null {
  const p = /^\s*<blockquote[^<>]*>\s*<p[^<>]*>([\s\S]*?)<\/p>/.exec(html);
  if (!p) return null;
  return p[1]!
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^<>]*>/g, "")
    .replace(
      /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,6}));/gi,
      (all, dec?: string, hex?: string, name?: string) => {
        if (name) return ENTITIES[name.toLowerCase()] ?? all;
        const n = dec ? Number(dec) : parseInt(hex!, 16);
        return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
      },
    );
}

/**
 * At most `max` calls a minute, whoever asks: we must not become somebody's way to flood these services, nor
 * get ourselves blocked.
 */
class PerMinute {
  private at: number[] = [];
  private readonly max: number;
  private readonly now: () => number;

  constructor(max: number, now: () => number) {
    this.max = max;
    this.now = now;
  }

  take(): boolean {
    const now = this.now();
    this.at = this.at.filter((t) => now - t < 60_000);
    if (this.at.length >= this.max) return false;
    this.at.push(now);
    return true;
  }
}

export interface Tweet {
  id: string;
  author: string;
  text: string;
}

export interface EthosUser {
  score: number | null;
  xId: string | null;
  avatarUrl: string | null;
}

export interface Picture {
  type: "image/jpeg" | "image/png";
  bytes: Uint8Array;
}

/**
 * Ethos tells us the address, so it is only followed when it is a profile picture on X's own image server.
 */
const AVATAR =
  /^https:\/\/pbs\.twimg\.com\/profile_images\/(\d{1,20})\/([\w-]{1,80}?)(?:_(?:normal|bigger|mini|x96|200x200|400x400))?\.(jpe?g|png)$/;

/** The same picture in a size that suits a page; null for any other address. */
export const avatarUrl = (v: unknown): string | null => {
  const m = typeof v === "string" ? AVATAR.exec(v) : null;
  return m ? `https://pbs.twimg.com/profile_images/${m[1]}/${m[2]}_200x200.${m[3]}` : null;
};

export type Fetch = typeof fetch;

export class PublicApis {
  private readonly fetchFn: Fetch;
  private readonly client: string;
  private readonly x: PerMinute;
  private readonly ethosCalls: PerMinute;
  private readonly pictures: PerMinute;

  constructor(o: { fetch?: Fetch; ethosClient: string; now?: () => number }) {
    const now = o.now ?? Date.now;
    this.x = new PerMinute(40, now);
    this.ethosCalls = new PerMinute(60, now);
    this.pictures = new PerMinute(30, now);
    this.fetchFn = o.fetch ?? fetch;
    this.client = o.ethosClient;
  }

  /**
   * null: X says there is no such public tweet (deleted, protected, suspended). Throws when X cannot be
   * asked.
   */
  async tweet(id: string): Promise<Tweet | null> {
    if (!/^[1-9]\d{0,18}$/.test(id)) throw new Error("not a tweet id");
    const down = (why: string) =>
      new ApiError(503, "X_UNAVAILABLE", `X cannot be asked right now (${why}); try again later`);
    if (!this.x.take()) throw down("too many checks at once");
    const r = await this.get(
      `https://publish.x.com/oembed?omit_script=1&dnt=1&url=${encodeURIComponent(`https://x.com/i/status/${id}`)}`,
      {},
    ).catch((e: unknown) => {
      throw down(errText(e).slice(0, 100));
    });
    if (r.status === 404 || r.status === 403 || r.status === 410) return null;
    if (r.status !== 200) throw down(`HTTP ${r.status}`);
    try {
      const o = JSON.parse(r.text) as Record<string, unknown>;
      const author = /^https:\/\/(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})$/.exec(String(o.author_url))?.[1],
        same = /\/status\/(\d+)$/.exec(String(o.url))?.[1] === id,
        text = typeof o.html === "string" ? tweetText(o.html) : null;
      if (author && same && text !== null) return { id, author, text };
    } catch {
      /* below */
    }
    throw down("unexpected answer");
  }

  /** null: Ethos does not know this account. Score null: not scored. Throws when Ethos cannot be asked. */
  async ethos(handle: string): Promise<EthosUser | null> {
    if (!HANDLE.test(handle)) throw new Error("not a handle");
    if (!this.ethosCalls.take()) throw new Error("Ethos: too many requests");
    const r = await this.get(`https://api.ethos.network/api/v2/user/by/x/${handle}`, {
      "x-ethos-client": this.client,
    });
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(r.text) as Record<string, unknown>;
    } catch {
      throw new Error(`Ethos HTTP ${r.status}`);
    }
    if (r.status === 404 && o.code === "NOT_FOUND") return null;
    if (
      r.status !== 200 ||
      typeof o.score !== "number" ||
      !Number.isFinite(o.score) ||
      o.score < 0 ||
      o.score > 2800
    )
      throw new Error(`Ethos: unexpected answer, HTTP ${r.status}`);
    // It answers for whom we asked, or not at all.
    if (typeof o.username !== "string" || o.username.toLowerCase() !== handle.toLowerCase())
      throw new Error("Ethos answered for another account");
    const xId = Array.isArray(o.userkeys)
      ? o.userkeys.map((k) => /^service:x\.com:(\d{1,20})$/.exec(String(k))?.[1]).find(Boolean)
      : undefined;
    // 0 is "not scored", the lowest real score is 1
    return {
      score: o.score === 0 ? null : Math.round(o.score),
      xId: xId ?? null,
      avatarUrl: avatarUrl(o.avatarUrl),
    };
  }

  /**
   * null: the picture is gone, or is not one. Throws when X's image server cannot be asked. The type comes
   * from the bytes, never from what the server claims.
   */
  async picture(url: string): Promise<Picture | null> {
    if (avatarUrl(url) !== url) throw new Error("not a profile picture");
    if (!this.pictures.take()) throw new Error("too many pictures at once");
    const r = await this.bytes(url, { accept: "image/jpeg,image/png" }),
      b = r.bytes;
    if (r.status === 404 || r.status === 403 || r.status === 410) return null;
    if (r.status !== 200) throw new Error(`picture: HTTP ${r.status}`);
    const type =
      b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff
        ? "image/jpeg"
        : b.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
          ? "image/png"
          : null;
    return type ? { type, bytes: b } : null;
  }

  private async get(url: string, headers: Record<string, string>): Promise<{ status: number; text: string }> {
    const r = await this.bytes(url, headers);
    return { status: r.status, text: r.bytes.toString("utf8") };
  }

  private async bytes(
    url: string,
    headers: Record<string, string>,
  ): Promise<{ status: number; bytes: Buffer }> {
    const res = await this.fetchFn(url, {
      redirect: "error",
      headers: { accept: "application/json", ...headers },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const parts: Uint8Array[] = [];
    let size = 0;
    if (res.body)
      for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
        size += c.length;
        if (size > MAX_BYTES) throw new Error("answer is too large");
        parts.push(c);
      }
    return { status: res.status, bytes: Buffer.concat(parts) };
  }
}

/** Ethos' documented names, lowest score of each. */
const LEVELS = [
  [2600, "renowned"],
  [2400, "revered"],
  [2200, "distinguished"],
  [2000, "exemplary"],
  [1800, "reputable"],
  [1600, "established"],
  [1400, "known"],
  [1200, "neutral"],
  [800, "questionable"],
  [0, "untrusted"],
] as const;

export const ethosLevel = (score: number): string => LEVELS.find(([from]) => score >= from)![1];
export const ETHOS_NEUTRAL = 1200;
