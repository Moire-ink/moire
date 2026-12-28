/**
 * Trading sessions: a key made in the browser that may place and cancel orders of one vault until it expires
 * or is revoked. The wallet authorises it once. It has no other right anywhere: settings, sessions, admin
 * actions, X links and approvals are checked against the wallet.
 */
import { randomBytes } from "node:crypto";
import type { Address, Hex } from "viem";
import type { Db, SessionRow, VaultRow } from "./db.ts";
import { ApiError } from "./errors.ts";
import { errText, log } from "./log.ts";
import { messageHash, type SessionRevoke, type StreamAccess, type TradingSession } from "./messages.ts";
import type { Service } from "./service.ts";

const ZERO = "0x0000000000000000000000000000000000000000";

/** The wallet's message must be used soon; the session itself lasts longer. */
const SIGNED_SEC = 300,
  SHORTEST_SEC = 60,
  ACCESS_SEC = 60,
  TOKEN_MS = 86_400_000,
  TOKENS_PER_VAULT = 30;

const WHY: Record<string, string> = {
  expired: "This session has expired",
  revoked: "This session was ended",
  replaced: "This session was ended because its wallet opened a newer one",
  trader_refused: "The platform does not accept this trader any more",
};

/** Lets somebody read a vault's private side. Kept in memory only. */
export interface Access {
  vault: Address;
  session: Address | null;
  expiresMs: number;
}

export class Sessions {
  private readonly s: Service;
  private readonly db: Db;
  private readonly tokens = new Map<string, Access>();

  constructor(s: Service) {
    this.s = s;
    this.db = s.db;
    s.sessions = this;
  }

  private ended(x: SessionRow): string | null {
    return (
      x.ended ??
      (x.expires * 1000 <= this.s.now() ? "expired" : this.s.gate?.refused(x.owner) ? "trader_refused" : null)
    );
  }

  view = (x: SessionRow) => {
    const why = this.ended(x);
    return {
      sessionKey: x.key,
      owner: x.owner,
      createdAt: Math.floor(x.createdMs / 1000),
      expiry: x.expires,
      lastUsedAt: x.usedMs === null ? null : Math.floor(x.usedMs / 1000),
      active: why === null,
      endedReason: why,
    };
  };

  list = (vault: string) => this.db.sessions(vault).map(this.view);

  /**
   * The session of this key in this vault, or a refusal. Cheap: called at every request and again right
   * before an order leaves.
   */
  use(v: VaultRow, key: Address): SessionRow {
    const x = this.db.session(v.address, key);
    if (!x) throw new ApiError(403, "NOT_THE_TRADER", "This key has no session for this vault");
    const why = this.ended(x);
    // A refusal ends it for good, also if the platform changes its mind later.
    if (why === "trader_refused" && !x.ended) this.db.endSession(v.address, key, why, this.s.now());
    if (why)
      throw new ApiError(403, "SESSION_ENDED", WHY[why] ?? "This session has ended", { endedReason: why });
    this.db.useSession(v.address, key, this.s.now());
    return x;
  }

  alive = (v: VaultRow, key: Address): boolean => {
    const x = this.db.session(v.address, key);
    return x !== null && this.ended(x) === null;
  };

  private deadline(sec: bigint, ahead: number): void {
    const now = BigInt(Math.floor(this.s.now() / 1000));
    if (sec < now) throw new ApiError(400, "INTENT_EXPIRED", "The deadline has passed; sign again");
    if (sec > now + BigInt(ahead) + 5n)
      throw new ApiError(400, "BAD_INTENT", `The deadline can be at most ${ahead} seconds ahead`);
  }

  private hash = <K extends "TradingSession" | "SessionRevoke" | "StreamAccess">(
    type: K,
    m: K extends "TradingSession" ? TradingSession : K extends "SessionRevoke" ? SessionRevoke : StreamAccess,
  ): Hex => messageHash(this.s.cfg.chainId, this.s.cfg.factory, type, m as never);

  /**
   * A session's key lives in one browser tab and is gone with it, so a trader who has as many as there may be
   * is never refused, which would keep them from closing a position: the oldest session for this vault makes
   * room. What it has placed stays, as when a session runs out.
   */
  async grant(m: TradingSession, signature: Hex): Promise<SessionRow> {
    const v = this.s.vault(m.vault),
      owner = v.trader,
      { maxSec, maxActive } = this.s.cfg.sessions,
      hash = this.hash("TradingSession", m),
      scope = `session:${v.address}:${owner}`,
      sec = Math.floor(this.s.now() / 1000);
    if ([ZERO, owner, v.tradingKey, v.setupKey, v.address].includes(m.sessionKey))
      throw new ApiError(400, "BAD_INTENT", "sessionKey must be a new key that is used for nothing else");
    this.deadline(m.deadline, SIGNED_SEC);
    if (m.expiry < BigInt(sec + SHORTEST_SEC) || m.expiry > BigInt(sec + maxSec + 5))
      throw new ApiError(
        400,
        "BAD_INTENT",
        `expiry must be between ${SHORTEST_SEC} and ${maxSec} seconds from now`,
      );
    await this.s.checkSigner(owner, hash, signature);
    // Nothing is awaited from here on.
    if (this.s.gate?.refused(owner)) throw new ApiError(403, "TRADER_REFUSED", WHY.trader_refused!);
    const seen = this.db.nonce(scope, m.nonce),
      old = this.db.session(v.address, m.sessionKey);
    if (seen && seen.hash !== hash)
      throw new ApiError(409, "NONCE_USED", "This nonce was used for a different session");
    if (seen && old && this.ended(old) === null) return old;
    if (seen || old)
      throw new ApiError(409, "SESSION_ENDED", "This key has had a session already; make a new key");
    const open = this.db
        .openSessions(sec, owner, v.address)
        .sort((a, b) => a.createdMs - b.createdMs || (a.key < b.key ? -1 : 1)),
      first = open.slice(0, Math.max(0, open.length + 1 - maxActive));
    const row: SessionRow = {
      vault: v.address,
      key: m.sessionKey,
      owner,
      createdMs: this.s.now(),
      expires: Number(m.expiry),
      usedMs: null,
      endedMs: null,
      ended: null,
    };
    this.db.tx(() => {
      this.db.useNonce(scope, m.nonce, hash, null, this.s.now());
      for (const x of first) this.db.endSession(v.address, x.key, "replaced", this.s.now());
      this.db.addSession(row);
    });
    log.info("trading session", {
      vault: v.address,
      key: m.sessionKey,
      expiry: row.expires,
      ...(first.length && { replaces: first.map((x) => x.key) }),
    });
    return row;
  }

  /**
   * The key is dead before anything is awaited after the signature. Then what it left behind and could still
   * open a position goes: limit orders and stop entries. Whoever ends a session because the key was stolen
   * must not have to think of them. What protects a position, its take profits and stop losses, goes only
   * with `cancelOrders`.
   */
  async revoke(
    m: SessionRevoke,
    signature: Hex,
    signer?: Address,
  ): Promise<{ revoked: Address[]; cancelled: Hex[]; cancelError: string | null }> {
    const v = this.s.vault(m.vault),
      hash = this.hash("SessionRevoke", m),
      by = signer !== undefined && signer !== v.trader ? this.s.actor(v, signer) : null,
      owner = v.trader,
      scope = `revoke:${v.address}${by?.scope ?? ""}`;
    if (by && m.sessionKey !== by.session)
      throw new ApiError(403, "NOT_THE_TRADER", "A session can only end itself");
    this.deadline(m.deadline, SIGNED_SEC);
    await (by ? this.s.checkActor(by, hash, signature) : this.s.checkSigner(owner, hash, signature));
    const seen = this.db.nonce(scope, m.nonce),
      now = this.s.now();
    if (seen && seen.hash !== hash)
      throw new ApiError(409, "NONCE_USED", "This nonce was used for a different message");
    if (seen) return { revoked: [], cancelled: [], cancelError: null }; // it must not end sessions made since
    const all = this.db.openSessions(Math.floor(now / 1000), owner, v.address).map((x) => x.key),
      keys = m.sessionKey === ZERO ? all : this.alive(v, m.sessionKey) ? [m.sessionKey] : [];
    // Orders of a key that expired a moment ago can be taken back in the same way.
    const theirs = new Set<string>(
      m.sessionKey === ZERO ? this.db.sessions(v.address, 1000).map((x) => x.key) : [m.sessionKey],
    );
    this.db.tx(() => {
      this.db.useNonce(scope, m.nonce, hash, null, now);
      for (const k of keys) this.db.endSession(v.address, k, "revoked", now);
    });
    // "All sessions" means those that ran until now; what older ones left was the trader's to keep.
    if (!m.cancelOrders && m.sessionKey === ZERO)
      for (const k of theirs) if (!(keys as string[]).includes(k)) theirs.delete(k);
    const ended =
      this.s.standing?.endAll(
        v.address,
        (t) => t.session !== null && theirs.has(t.session),
        "its session was ended",
      ) ?? [];
    const cancelled: Hex[] =
      this.s.triggers?.cancel(
        v.address,
        this.db
          .liveTriggers(v.address)
          .filter((t) => t.session && theirs.has(t.session) && (m.cancelOrders || !t.reduceOnly))
          .map((t) => t.id),
        "its session was ended",
      ) ?? [];
    cancelled.push(...ended);
    const rest = (): Hex[] =>
      this.db
        .liveOrders(v.address)
        .filter((o) => o.session && theirs.has(o.session) && (m.cancelOrders || !o.reduceOnly))
        .map((o) => o.digest);
    // An order is stored before the last look at its session, so one that is not here yet will not be sent
    // any more: nobody has to wait for the vault's turn.
    if (!rest().length) return { revoked: keys, cancelled, cancelError: null };
    try {
      cancelled.push(...(await this.s.lock(v.address, () => this.s.cancel(v, rest()), 1)));
      return { revoked: keys, cancelled, cancelError: null };
    } catch (e) {
      log.warn("orders of an ended session could not be cancelled", {
        vault: v.address,
        error: errText(e).slice(0, 200),
      });
      return {
        revoked: keys,
        cancelled,
        cancelError:
          "The session is ended, but Nado did not confirm the cancel; send a cancel for the open orders",
      };
    }
  }

  endAll(owner: Address, why: string): void {
    for (const x of this.db.openSessions(Math.floor(this.s.now() / 1000), owner))
      this.db.endSession(x.vault, x.key, why, this.s.now());
  }

  // ------------------------------------------------------------------ reading

  async access(
    m: StreamAccess,
    signature: Hex,
    signer?: Address,
  ): Promise<{ token: string; expiresAt: number }> {
    const v = this.s.vault(m.vault),
      actor = this.s.actor(v, signer),
      hash = this.hash("StreamAccess", m),
      scope = `access:${v.address}:${actor.signer}`,
      now = this.s.now();
    this.deadline(m.deadline, ACCESS_SEC);
    await this.s.checkActor(actor, hash, signature);
    if (this.db.nonce(scope, m.nonce)) throw new ApiError(409, "NONCE_USED", "This nonce was already used");
    this.db.useNonce(scope, m.nonce, hash, null, now);
    for (const [t, a] of this.tokens) if (a.expiresMs <= now) this.tokens.delete(t);
    const mine = [...this.tokens].filter(([, a]) => a.vault === v.address);
    for (const [t] of mine.slice(0, Math.max(0, mine.length - TOKENS_PER_VAULT + 1))) this.tokens.delete(t);
    const token = randomBytes(32).toString("base64url"),
      expiresMs = Math.min(
        now + TOKEN_MS,
        actor.session ? this.db.session(v.address, actor.session)!.expires * 1000 : Infinity,
      );
    this.tokens.set(token, { vault: v.address, session: actor.session, expiresMs });
    return { token, expiresAt: Math.floor(expiresMs / 1000) };
  }

  valid = (a: Access): boolean =>
    a.expiresMs > this.s.now() && (!a.session || this.alive(this.s.vault(a.vault), a.session));

  /** From an Authorization header. */
  reader(header: string | undefined, vault: Address): Access {
    const a = this.tokens.get(/^Bearer ([\w-]{43})$/.exec(header ?? "")?.[1] ?? "");
    if (!a || a.vault !== vault || !this.valid(a))
      throw new ApiError(401, "BAD_TOKEN", "Ask for a new access token");
    return a;
  }
}
