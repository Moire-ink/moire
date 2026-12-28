/**
 * Who may open a vault, and what the public can see about them.
 *
 * Only new vaults depend on this. A tweet that disappears, a falling score or a refusal never touches a vault
 * that exists: its depositors must be able to leave in good order.
 */
import { createHash } from "node:crypto";
import type { Address, Hex } from "viem";
import type { Config } from "./config.ts";
import type { Db, XLinkRow } from "./db.ts";
import { ApiError } from "./errors.ts";
import type { KeyRing } from "./keys.ts";
import { errText, log } from "./log.ts";
import { traderAdminHash, xLinkHash, type TraderAdminAction, type XLink } from "./messages.ts";
import { inLane, type NadoClient } from "./nado/client.ts";
import type { TradingHistory } from "./nado/history.ts";
import {
  avatarUrl,
  ETHOS_NEUTRAL,
  ethosLevel,
  tweetUrl,
  type PublicApis,
  type Tweet,
} from "./public-apis.ts";
import type { Service } from "./service.ts";

/**
 * What a wallet needs before it may open a vault. 0 switches a rule off; a verified X account is always
 * needed.
 */
export interface TraderRules {
  minDaysSinceFirstTrade: number;
  minPnlUsdt0: number;
  minVolumeUsdt0: number;
  minActiveDays: number;
  minEthosScore: number;
}

export const DEFAULT_RULES: TraderRules = {
  minDaysSinceFirstTrade: 60,
  minPnlUsdt0: 500,
  minVolumeUsdt0: 100_000,
  minActiveDays: 15,
  minEthosScore: ETHOS_NEUTRAL,
};

/** Unknown or mistyped fields are an error, never ignored. */
export function parseRules(json: string | undefined, base: TraderRules = DEFAULT_RULES): TraderRules {
  if (!json) return { ...base };
  const raw = JSON.parse(json) as unknown;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new Error("trader rules must be an object");
  for (const [k, v] of Object.entries(raw)) {
    if (!Object.hasOwn(DEFAULT_RULES, k)) throw new Error(`trader rules: unknown field ${k}`);
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0)
      throw new Error(`trader rules: ${k} must be a non-negative number`);
  }
  return { ...base, ...(raw as Partial<TraderRules>) };
}

export type RuleStatus = "pass" | "fail" | "unknown";

export interface RuleResult {
  id:
    | "not_refused"
    | "x_verified"
    | "days_since_first_trade"
    | "pnl"
    | "volume"
    | "active_days"
    | "ethos_score";
  threshold: number | null;
  value: number | null;
  status: RuleStatus;
  /** Not met, but the owner has approved this wallet by hand. */
  waived: boolean;
  message: string;
}

export type Origin = "rules" | "manual" | "dev_bypass";

export interface Eligibility {
  trader: Address;
  /** null: something could not be checked; ask again. */
  eligible: boolean | null;
  origin: Origin;
  rules: RuleResult[];
}

/**
 * Runs `f`, which asks somebody else's server, if the caller may cause that. `nado`: it spends Nado's quota.
 * Throws at once if not.
 */
export type Guard = <T>(nado: boolean, f: () => Promise<T>) => Promise<T>;

export const CHALLENGE_SEC = 1800;

/** How old an answer may be when an approval depends on it, and when it is only shown. */
const FRESH_MS = 3_600_000,
  ETHOS_FRESH_MS = 6 * 3_600_000,
  SHOWN_MS = 6 * 3_600_000,
  DAY_MS = 86_400_000;

/** A failed source is not asked again at once. */
const RETRY_MS = 15_000;
/** A tweet counts as gone after this many looks that did not find it, so a hiccup at X brands nobody. */
const MISSES = 2;
/** The second look may come this soon. */
const MISSED_MS = 300_000;
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

/** Follows from the signed message, so it cannot be used for another wallet or handle. */
export function tweetCode(hash: Hex): string {
  const h = createHash("sha256").update(hash).digest();
  return `moire-${Array.from(h.subarray(0, 12), (b) => ALPHABET[b % ALPHABET.length]).join("")}`;
}

export class Traders {
  private readonly running = new Map<string, Promise<unknown>>();
  private readonly failed = new Map<string, { at: number; e: unknown }>();
  /**
   * Links whose check failed, and until when they wait: a few that never work must not keep the others from
   * their turn.
   */
  private readonly later = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private busy: Promise<void> | null = null;
  private readonly cfg: Config;
  private readonly db: Db;
  private readonly keys: KeyRing;
  private readonly nado: NadoClient;
  private readonly apis: PublicApis;
  private readonly s: Service;

  constructor(s: Service, apis: PublicApis) {
    this.s = s;
    this.cfg = s.cfg;
    this.db = s.db;
    this.keys = s.keys;
    this.nado = s.nado;
    this.apis = apis;
    s.gate = this;
  }

  private now = (): number => this.s.now();

  // ------------------------------------------------------------------ X account

  /** Nothing is stored: the nonce proves later that this relay issued the challenge, and when it ends. */
  challenge(
    trader: Address,
    handle: string,
  ): { message: XLink; code: string; tweetText: string; intentUrl: string } {
    const expiry = BigInt(Math.floor(this.now() / 1000) + CHALLENGE_SEC),
      message: XLink = { trader, handle, nonce: this.nonceFor(trader, handle, expiry), expiry };
    const code = tweetCode(xLinkHash(this.cfg.chainId, this.cfg.factory, message)),
      text = `I am linking my wallet ${trader} to my moire trader profile. Code: ${code}`;
    return {
      message,
      code,
      tweetText: text,
      intentUrl: `https://x.com/intent/post?text=${encodeURIComponent(text)}`,
    };
  }

  private nonceFor = (trader: Address, handle: string, expiry: bigint): bigint =>
    this.keys.tag(`x-link:${this.cfg.chainId}:${this.cfg.factory}:${trader}:${handle}:${expiry}`);

  async linkX(m: XLink, signature: Hex, tweetId: string, guard: Guard): Promise<XLinkRow> {
    const now = BigInt(Math.floor(this.now() / 1000)),
      { trader } = m,
      hash = xLinkHash(this.cfg.chainId, this.cfg.factory, m);
    if (m.nonce !== this.nonceFor(trader, m.handle, m.expiry))
      throw new ApiError(
        400,
        "BAD_CHALLENGE",
        "This challenge was not issued by this relay; ask for a new one",
      );
    if (m.expiry < now)
      throw new ApiError(400, "CHALLENGE_EXPIRED", "The challenge has expired; ask for a new one");
    if (this.db.vault(trader)) throw new ApiError(400, "BAD_INTENT", "This address is a vault, not a trader");
    await this.s.checkSigner(trader, hash, signature);
    const handle = m.handle.toLowerCase();
    let mine = this.db.xLink(trader);
    if (mine && mine.handle.toLowerCase() !== handle && this.hasVaults(trader))
      mine = await this.recheck(mine, guard); // perhaps only its name has changed
    // Depositors came for the name they saw. A renamed account is followed by itself; another account needs
    // the owner's consent.
    if (mine && mine.handle.toLowerCase() !== handle && this.hasVaults(trader))
      throw new ApiError(
        409,
        "X_LINKED_TO_VAULT",
        `Your vaults are public under @${mine.handle}; ask the platform to change it`,
      );
    const tweet = await guard(false, () => this.apis.tweet(tweetId));
    if (!tweet) throw new ApiError(422, "X_TWEET_NOT_FOUND", "X does not show this tweet; it must be public");
    if (tweet.author.toLowerCase() !== handle)
      throw new ApiError(422, "X_WRONG_AUTHOR", `The tweet is by @${tweet.author}, not @${m.handle}`);
    // The wallet stands in the tweet in full, so nobody can be talked into posting a harmless looking code
    // for somebody else.
    const words = tweet.text
      .toLowerCase()
      .split(/[^a-z0-9-]+/)
      .map((w) => w.replace(/^-+|-+$/g, ""));
    if (!words.includes(tweetCode(hash)) || !words.includes(trader))
      throw new ApiError(
        422,
        "X_CODE_NOT_FOUND",
        "The tweet must contain your full wallet address and the code",
      );
    await this.freeHandle(handle, trader, guard);
    const known = await this.ethos(tweet.author, guard, ETHOS_FRESH_MS).catch(() => null),
      xId = known?.xId ?? null;
    if (xId) for (const o of this.db.xLinksById(xId)) if (o.trader !== trader) throw taken();
    // A vault may have been created, or the link changed, while we were asking.
    const link = this.db.xLink(trader);
    if (link && link.handle.toLowerCase() !== handle && this.hasVaults(trader))
      throw new ApiError(
        409,
        "X_LINKED_TO_VAULT",
        `Your vaults are public under @${link.handle}; ask the platform to change it`,
      );
    // Decided and stored without a pause: two wallets cannot both pass.
    if (this.db.xLinkByHandle(handle, trader) || this.db.xLinkByTweet(tweetId, trader)) throw taken();
    this.db.saveXLink(
      {
        trader,
        handle: tweet.author,
        handleKey: handle,
        xId,
        tweetId,
        verifiedMs: this.now(),
        checkedMs: this.now(),
        misses: 0,
        conflict: false,
      },
      "linked",
    );
    log.info("X account linked", { trader, handle: tweet.author });
    void this.keepPicture(tweet.author, guard).catch((e: unknown) =>
      log.info("no picture yet", { error: errText(e).slice(0, 200) }),
    );
    return this.db.xLink(trader)!;
  }

  /**
   * Throws when somebody else's wallet has this handle. Handles change hands, so that wallet's tweet is
   * looked at again first: X tells who its author is now.
   */
  private async freeHandle(handle: string, trader: Address, guard: Guard): Promise<void> {
    const other = this.db.xLinkByHandle(handle, trader);
    if (!other) return;
    await this.recheck(other, guard);
    if (this.db.xLinkByHandle(handle, trader)) throw taken();
  }

  /**
   * Looks at the linked tweet again. The tweet belongs to the account whatever it is called, so this also
   * notices a new name.
   */
  async recheck(l: XLinkRow, guard: Guard): Promise<XLinkRow> {
    const tweet = await this.once<Tweet | null>(`x:${l.tweetId}`, () =>
      guard(false, () => this.apis.tweet(l.tweetId)),
    );
    /** The link as it is now, if it is still the one we looked at. */
    const same = (): XLinkRow | null => {
      const c = this.db.xLink(l.trader);
      return c && c.tweetId === l.tweetId && c.checkedMs === l.checkedMs ? c : null;
    };
    let cur = same();
    // changed or checked by somebody else meanwhile; one look counts once
    if (!cur) return this.db.xLink(l.trader) ?? l;
    if (!tweet) {
      this.db.saveXLink(
        { ...cur, misses: Math.min(cur.misses + 1, 100), checkedMs: this.now() },
        cur.misses + 1 === MISSES ? "tweet_missing" : null,
      );
      return this.db.xLink(l.trader)!;
    }
    const key = tweet.author.toLowerCase(),
      renamed = key !== cur.handle.toLowerCase();
    let conflict = false;
    if (key !== cur.handleKey) {
      // The old name is given up first. So two accounts that swapped names, or a whole ring of them, sort
      // themselves out.
      if (cur.handleKey) this.db.saveXLink({ ...cur, handleKey: null }, null);
      try {
        await this.freeHandle(key, l.trader, guard);
      } catch (e) {
        if (!(e instanceof ApiError && e.code === "X_ALREADY_LINKED")) throw e;
      }
      cur = same();
      if (!cur) return this.db.xLink(l.trader) ?? l;
      const mine = cur,
        other =
          this.db.xLinkByHandle(key, l.trader) ??
          (mine.xId
            ? this.db.xLinksById(mine.xId).find((o) => o.trader !== mine.trader && !o.conflict)
            : null) ??
          null;
      conflict = other !== null;
      if (other) {
        // One X account under two wallets, after a change of name. The older link stands.
        if (!cur.conflict)
          this.db.alert(
            Math.floor(this.now() / 1000),
            null,
            "X_CONFLICT",
            `@${tweet.author} is linked to two wallets: ${other.trader} and ${l.trader}`,
          );
        if (other.verifiedMs > cur.verifiedMs) {
          this.db.saveXLink({ ...other, handleKey: null, conflict: true }, "conflict");
          conflict = false;
        }
      }
    }
    this.db.saveXLink(
      {
        ...cur,
        handle: tweet.author,
        handleKey: conflict ? null : key,
        misses: 0,
        conflict,
        checkedMs: this.now(),
      },
      conflict && !cur.conflict
        ? "conflict"
        : renamed
          ? "renamed"
          : cur.misses >= MISSES
            ? "tweet_back"
            : null,
    );
    return this.db.xLink(l.trader)!;
  }

  // ------------------------------------------------------------------ Nado history and Ethos

  /** From the database when young enough, else asked and stored. */
  async history(
    trader: Address,
    guard: Guard | null,
    maxAgeMs: number,
  ): Promise<{ data: TradingHistory; at: number }> {
    const have = this.db.traderData<TradingHistory>("nado", trader);
    // What an older version stored lacks the curve. It is good enough for a page, not for a check.
    if (have && this.now() - have.at < maxAgeMs && (have.data.history || !guard)) return have;
    if (!guard) throw new Error("not checked yet");
    return this.once(`nado:${trader}`, async () => {
      const at = this.now(),
        data = await guard(true, () => this.nado.tradingHistory(trader));
      this.db.saveTraderData("nado", trader, data, at);
      return { data, at };
    });
  }

  private async ethos(
    handle: string,
    guard: Guard | null,
    maxAgeMs: number,
  ): Promise<{ score: number | null; xId: string | null; at: number }> {
    const key = handle.toLowerCase(),
      have = this.db.traderData<EthosData>("ethos", key);
    if (have && this.now() - have.at < maxAgeMs && (have.data.avatarUrl !== undefined || !guard))
      return { ...have.data, at: have.at };
    if (!guard) throw new Error("not checked yet");
    return this.once(`ethos:${key}`, async () => {
      const at = this.now(),
        u = await guard(false, () => this.apis.ethos(handle)),
        data: EthosData = { score: u?.score ?? null, xId: u?.xId ?? null, avatarUrl: u?.avatarUrl ?? null };
      this.db.saveTraderData("ethos", key, data, at);
      return { ...data, at };
    });
  }

  /**
   * Our own copy of the account's picture, so that visitors' browsers need not ask X. Only its keeping is
   * done here, in the background; pages use what is stored.
   */
  private async keepPicture(handle: string, guard: Guard): Promise<void> {
    const key = handle.toLowerCase(),
      url = avatarUrl(this.db.traderData<EthosData>("ethos", key)?.data.avatarUrl),
      have = this.db.traderData<Stored>("avatar", key);
    if (!url || (have?.data.url === url && this.now() - have.at < DAY_MS)) return;
    await this.once(`avatar:${key}`, async () => {
      const at = this.now(),
        p = await guard(false, () => this.apis.picture(url)),
        base64 = p ? Buffer.from(p.bytes).toString("base64") : "";
      this.db.saveTraderData(
        "avatar",
        key,
        {
          url,
          type: p?.type ?? null,
          base64,
          tag: createHash("sha256").update(base64).digest("hex").slice(0, 8),
        } satisfies Stored,
        at,
      );
    });
  }

  /** Shown only beside a verified name, and only while Ethos still names this very picture. */
  private stored(l: XLinkRow | null): Stored | null {
    if (!l || linkStatus(l) !== "verified") return null;
    const key = l.handle.toLowerCase(),
      p = this.db.traderData<Stored>("avatar", key)?.data;
    return p?.type && p.url === this.db.traderData<EthosData>("ethos", key)?.data.avatarUrl ? p : null;
  }

  picture(trader: Address): { type: string; bytes: Buffer; tag: string } | null {
    const p = this.stored(this.db.xLink(trader));
    return p ? { type: p.type!, bytes: Buffer.from(p.base64, "base64"), tag: p.tag } : null;
  }

  /** One request for everybody who asks at the same time, and a pause after a failure. */
  private async once<T>(key: string, f: () => Promise<T>): Promise<T> {
    const busy = this.running.get(key);
    if (busy) return busy as Promise<T>;
    const bad = this.failed.get(key);
    if (bad && this.now() - bad.at < RETRY_MS) throw bad.e;
    if (this.failed.size > 5000) this.failed.clear();
    // Only a failure of the source counts. "You have asked too often" concerns one visitor.
    const p = f()
      .then(
        (v) => {
          this.failed.delete(key);
          return v;
        },
        (e: unknown) => {
          if (!(e instanceof ApiError && (e.code === "RATE_LIMITED" || e.code === "BUSY")))
            this.failed.set(key, { at: this.now(), e });
          throw e;
        },
      )
      .finally(() => {
        this.running.delete(key);
      });
    this.running.set(key, p);
    return p;
  }

  // ------------------------------------------------------------------ the rules

  rules = (): { rules: TraderRules; source: "settings" | "admin" } => {
    const own = this.db.kv("trader_rules");
    return own
      ? { rules: parseRules(own, this.cfg.traderRules), source: "admin" }
      : { rules: this.cfg.traderRules, source: "settings" };
  };

  private hasVaults = (trader: string): boolean =>
    this.db.get("SELECT 1 x FROM vaults WHERE trader=? LIMIT 1", trader) !== undefined;

  /** Refused itself, or using the X account of a wallet that was refused. */
  refused(trader: Address): boolean {
    const own = this.db.traderDecision(trader);
    // a decision about this very wallet is newer knowledge than its X account's past
    if (own) return own.decision === "refuse";
    const l = this.db.xLink(trader);
    return l !== null && this.db.refusedByX(l.handle.toLowerCase(), l.xId, trader);
  }

  /**
   * `guard` null: only what is stored, for pages. Otherwise what is too old for a decision is asked again.
   */
  async evaluate(trader: Address, guard: Guard | null): Promise<Eligibility> {
    const age = (ms: number): number => (guard ? ms : Infinity),
      { rules: r } = this.rules();
    let link = this.db.xLink(trader),
      xKnown = true;
    if (link && guard && this.now() - link.checkedMs >= (link.misses ? MISSED_MS : FRESH_MS))
      try {
        link = await this.recheck(link, guard);
      } catch (e) {
        pass429(e);
        xKnown = false;
      }
    const [h, score] = await Promise.all([
      this.history(trader, guard, age(FRESH_MS)).then(
        (x) => x.data,
        (e: unknown) => {
          pass429(e);
          return null;
        },
      ),
      link && r.minEthosScore > 0
        ? this.ethos(link.handle, guard, age(ETHOS_FRESH_MS)).catch((e: unknown) => {
            pass429(e);
            return undefined;
          })
        : null,
    ]);
    // Ethos also knows the account's number, which no change of name alters. If it did not answer when the
    // account was linked, it counts from now on.
    if (link && guard && score?.xId && !link.xId) {
      const cur = this.db.xLink(trader),
        clash = this.db.xLinksById(score.xId).some((o) => o.trader !== trader && !o.conflict);
      if (cur && cur.tweetId === link.tweetId && !cur.xId) {
        link = { ...cur, xId: score.xId, ...(clash && { conflict: true, handleKey: null }) };
        this.db.saveXLink(link, clash ? "conflict" : null);
      }
    }
    const manual = this.db.traderDecision(trader)?.decision === "approve",
      refused = this.refused(trader),
      out: RuleResult[] = [];
    const add = (
      id: RuleResult["id"],
      threshold: number | null,
      value: number | null,
      status: RuleStatus,
      message: string,
      canWaive = true,
    ): void => {
      out.push({ id, threshold, value, status, waived: canWaive && manual && status !== "pass", message });
    };
    if (refused)
      add("not_refused", null, null, "fail", "The platform does not accept vaults from this trader", false);
    const x = !link
      ? "Link your X account first"
      : link.conflict
        ? `@${link.handle} is linked to another wallet`
        : link.misses > 0
          ? "The tweet that proves your X account is gone; it must stay up, or link again"
          : !xKnown
            ? "X could not be asked whether the tweet still exists"
            : `@${link.handle}`;
    add(
      "x_verified",
      null,
      null,
      !link || link.conflict || link.misses > 0 ? "fail" : xKnown ? "pass" : "unknown",
      x,
      false,
    );
    const atLeast = (
      id: RuleResult["id"],
      min: number,
      value: number | null | undefined,
      what: string,
    ): void => {
      if (min <= 0) return;
      // An account that does not exist is known to have done nothing.
      const v = h && !h.tooManyAccounts && value == null ? 0 : (value ?? null);
      add(
        id,
        min,
        h?.hasAccount ? (value ?? null) : null,
        v === null ? "unknown" : v >= min ? "pass" : "fail",
        h?.tooManyAccounts
          ? "This wallet has too many Nado accounts to check; ask the platform"
          : v === null
            ? "Nado's history could not be read"
            : what,
      );
    };
    const days = h?.firstTradeAt ? Math.floor((this.now() / 1000 - h.firstTradeAt) / 86400) : null;
    atLeast("days_since_first_trade", r.minDaysSinceFirstTrade, days, "Days since the first trade on Nado");
    // The lower of the two: neither a rising token that was only held, nor one side of a hedge, is a trading
    // profit.
    atLeast(
      "pnl",
      r.minPnlUsdt0,
      h?.pnl == null || h.perpPnl == null ? null : Math.min(h.pnl, h.perpPnl),
      "All-time profit in USDT0 over all accounts of the wallet; the lower of total and perps only",
    );
    atLeast("volume", r.minVolumeUsdt0, h?.volume, "All-time traded volume in USDT0");
    atLeast("active_days", r.minActiveDays, h?.activeDays, "Days with at least one trade");
    if (r.minEthosScore > 0) {
      const v = score?.score ?? null;
      add(
        "ethos_score",
        r.minEthosScore,
        v,
        !link
          ? "unknown"
          : score === undefined
            ? "unknown"
            : v === null || v >= r.minEthosScore
              ? "pass"
              : "fail",
        !link
          ? "Needs your X account"
          : score === undefined
            ? "Ethos could not be asked"
            : v === null
              ? "Not known to Ethos, which counts as neutral"
              : "Ethos score",
      );
    }
    if (this.cfg.devSkipTraderChecks && !refused)
      return { trader, eligible: true, origin: "dev_bypass", rules: out };
    const open = out.filter((z) => !z.waived && z.status !== "pass");
    return {
      trader,
      eligible: open.some((z) => z.status === "fail") ? false : open.length ? null : true,
      origin: manual ? "manual" : "rules",
      rules: out,
    };
  }

  /** The gate in front of the approval signature. */
  async require(trader: Address, guard: Guard): Promise<Eligibility> {
    if (this.db.vault(trader)) throw new ApiError(400, "BAD_INTENT", "This address is a vault, not a trader");
    const e = await this.evaluate(trader, guard);
    if (e.eligible === null)
      throw new ApiError(
        503,
        "ELIGIBILITY_UNKNOWN",
        "Not everything could be checked right now; try again in a few minutes",
        { eligibility: e },
      );
    if (!e.eligible)
      throw new ApiError(
        403,
        "NOT_ELIGIBLE",
        "This wallet does not meet the conditions for a new vault yet",
        { eligibility: e },
      );
    return e;
  }

  // ------------------------------------------------------------------ what everybody may see

  /** Stored facts only: showing a page never makes the relay ask anybody. */
  async profile(trader: Address, curve = false) {
    const l = this.db.xLink(trader),
      n = this.db.traderData<TradingHistory>("nado", trader),
      h = n?.data ?? null,
      e = l ? this.db.traderData<{ score: number | null }>("ethos", l.handle.toLowerCase()) : null,
      now = await this.evaluate(trader, null);
    const sec = (ms: number): number => Math.floor(ms / 1000),
      usd = (v: number | null | undefined): string | null =>
        v == null ? null : (BigInt(Math.round(v * 100)) * 10n ** 16n).toString();
    const pic = this.stored(l);
    return {
      trader,
      x: l
        ? {
            handle: l.handle,
            url: `https://x.com/${l.handle}`,
            tweetUrl: tweetUrl(l.handle, l.tweetId),
            avatar: pic ? `/v1/traders/${trader}/avatar?v=${pic.tag}` : null,
            status: linkStatus(l),
            verifiedAt: sec(l.verifiedMs),
            checkedAt: sec(l.checkedMs),
            previousHandles: this.db.previousHandles(trader, l.handle),
          }
        : null,
      ethos:
        l && e
          ? {
              score: e.data.score,
              level: e.data.score === null ? null : ethosLevel(e.data.score),
              url: `https://app.ethos.network/profile/x/${l.handle}`,
              checkedAt: sec(e.at),
            }
          : null,
      nado:
        n && h
          ? {
              hasAccount: h.hasAccount,
              accounts: h.accounts,
              firstTradeAt: h.firstTradeAt,
              lastTradeAt: h.lastTradeAt,
              activeDays: h.activeDays,
              pnlX18: usd(h.pnl),
              perpPnlX18: usd(h.perpPnl),
              volumeX18: usd(h.volume),
              accountValueX18: usd(h.accountValue),
              maxDrawdownBps: h.maxDrawdownBps,
              asOf: h.asOf,
              checkedAt: sec(n.at),
              ...(curve && { pnlHistory: h.history?.map(([time, v]) => ({ time, pnlX18: usd(v) })) ?? null }),
            }
          : null,
      eligibility: { eligible: now.eligible, origin: now.origin },
      vaults: this.db
        .all("SELECT address FROM vaults WHERE trader=? ORDER BY created_block", trader)
        .map((v) => v.address as string),
    };
  }

  /** For lists. */
  brief = (trader: Address): { handle: string; status: string } | null => {
    const l = this.db.xLink(trader);
    return l ? { handle: l.handle, status: linkStatus(l) } : null;
  };

  // ------------------------------------------------------------------ admin actions

  async admin(a: TraderAdminAction, signature: Hex): Promise<unknown> {
    // Checked before the signature: a mistake in the rules must not use up the nonce.
    if (a.action === "set_rules")
      try {
        parseRules(a.params, this.cfg.traderRules);
        if (!a.params) throw new Error("params must hold the rules as JSON");
      } catch (e) {
        throw new ApiError(400, "BAD_INTENT", errText(e).slice(0, 200));
      }
    const { owner, use } = await this.s.ownerAction(
        traderAdminHash(this.cfg.chainId, this.cfg.factory, a),
        a,
        signature,
      ),
      ms = this.now(),
      about = PLATFORM_WIDE.has(a.action) ? null : a.trader;
    this.db.tx(() => {
      use();
      switch (a.action) {
        case "approve_trader":
          this.db.setTraderDecision(a.trader, "approve", ms);
          break;
        case "refuse_trader":
          this.db.setTraderDecision(a.trader, "refuse", ms);
          break;
        case "clear_trader":
          this.db.setTraderDecision(a.trader, null, ms);
          break;
        case "unlink_x":
          this.db.dropXLink(a.trader, ms);
          break;
        case "set_rules":
          this.db.setKv("trader_rules", a.params);
          break;
        case "reset_rules":
          this.db.setKv("trader_rules", null);
          break;
        case "read_log":
          break;
      }
      this.db.addAdminLog({
        ms,
        action: a.action,
        subject: about,
        params: a.params || null,
        reason: a.reason,
        owner,
      });
    });
    if (a.action === "refuse_trader") this.s.sessions?.endAll(a.trader, "trader_refused");
    log.warn("trader decision", { action: a.action, trader: about, owner });
    return {
      ok: true,
      rules: this.rules(),
      trader: about ? await this.profile(about) : null,
      ...(a.action === "read_log" && { log: this.db.adminLog(200) }),
    };
  }

  // ------------------------------------------------------------------ in the background

  /**
   * Looks after what vault pages show. Its own timer and the public share of Nado's quota, so it can neither
   * delay nor starve the keeper.
   */
  start(): void {
    const loop = (): void => {
      this.busy = this.maintain().catch((e: unknown) =>
        log.warn("trader checks failed", { error: errText(e) }),
      );
      void this.busy.then(() => {
        if (this.timer) this.timer = setTimeout(loop, 60_000);
      });
    };
    this.timer = setTimeout(loop, 10_000);
  }

  async stop(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.busy;
  }

  async maintain(): Promise<void> {
    const guard: Guard = async (nado, f) => {
      const leave = nado ? this.nado.budget.enter("public") : () => undefined;
      if (!leave) throw new ApiError(503, "BUSY", "quota used up");
      return inLane("public", f).finally(leave);
    };
    const quiet = async (what: string, f: () => Promise<unknown>): Promise<void> => {
      try {
        await f();
      } catch (e) {
        log.info("trader check postponed", { what, error: errText(e).slice(0, 200) });
      }
    };
    for (const [t, until] of this.later) if (until <= this.now()) this.later.delete(t);
    for (const l of this.db
      .xLinksDue(this.now() - DAY_MS, this.now() - FRESH_MS, 1000)
      .filter((x) => !this.later.has(x.trader))
      .slice(0, 5))
      await quiet(l.trader, async () => {
        this.later.set(l.trader, this.now() + FRESH_MS);
        await this.recheck(l, guard);
        this.later.delete(l.trader);
      });
    const traders = [...new Set(this.db.vaults().map((v) => v.trader))];
    const due = traders
      .map((t) => {
        const d = this.db.traderData<TradingHistory>("nado", t);
        return { t, at: d?.data.history ? d.at : 0 };
      })
      .filter((x) => this.now() - x.at > SHOWN_MS)
      .sort((a, b) => a.at - b.at)
      .slice(0, 5);
    for (const { t } of due) {
      await quiet(t, () => this.history(t, guard, SHOWN_MS));
      const l = this.db.xLink(t);
      if (l)
        await quiet(l.handle, async () => {
          await this.ethos(l.handle, guard, SHOWN_MS);
          await this.keepPicture(l.handle, guard);
        });
    }
    this.db.pruneTraderData(this.now() - DAY_MS, this.now() - 30 * DAY_MS);
  }
}

/** `avatarUrl` is absent in what older versions stored. */
interface EthosData {
  score: number | null;
  xId: string | null;
  avatarUrl?: string | null;
}

/** `type` null: there was no usable picture at this address. */
interface Stored {
  url: string;
  type: string | null;
  base64: string;
  tag: string;
}

const PLATFORM_WIDE: ReadonlySet<string> = new Set(["set_rules", "reset_rules", "read_log"]);

const taken = (): ApiError =>
  new ApiError(
    409,
    "X_ALREADY_LINKED",
    "This X account is linked to another wallet; ask the platform to release it",
  );

/** Limits of the caller go to the caller; everything else only means "unknown". */
const pass429 = (e: unknown): void => {
  if (e instanceof ApiError && (e.code === "RATE_LIMITED" || e.code === "BUSY")) throw e;
};

const linkStatus = (l: XLinkRow): "verified" | "tweet_missing" | "conflict" =>
  l.conflict ? "conflict" : l.misses >= MISSES ? "tweet_missing" : "verified";
