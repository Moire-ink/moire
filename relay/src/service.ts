/**
 * Orders, approvals and per-vault state. All order traffic of one vault goes through one lock, so checks and
 * sends cannot interleave.
 */
import { randomBytes } from "node:crypto";
import { statfsSync } from "node:fs";
import { dirname } from "node:path";
import { encodePacked, keccak256, recoverAddress, toHex, type Address, type Hex } from "viem";
import type { Chain, VaultSnapshot } from "./chain.ts";
import type { Config } from "./config.ts";
import type { Db, FillRow, OrderKind, OrderRowDb, VaultRow } from "./db.ts";
import { ApiError } from "./errors.ts";
import type { KeyRing } from "./keys.ts";
import { errText, log } from "./log.ts";
import type { MarketData } from "./market.ts";
import type { Live } from "./live.ts";
import {
  adminActionHash,
  cancelIntentHash,
  messageHash,
  orderIntentHash,
  signVaultApproval,
  toRequest,
  type AdminAction,
  type CancelIntent,
  type CancelAllIntent,
  type CloseAllIntent,
  type CloseIntent,
  type LadderIntent,
  type OrderIntent,
  type ReplaceIntent,
  type ReverseIntent,
} from "./messages.ts";
import {
  ERR,
  inLane,
  NadoError,
  REPLACE_ABORTED,
  type Match,
  type NadoClient,
  type SubaccountInfo,
} from "./nado/client.ts";
import {
  makeAppendix,
  makeNonce,
  orderDigest,
  signCancel,
  signCancelProducts,
  signOrder,
  subaccountOf,
  type NadoOrder,
} from "./nado/sign.ts";
import { analyseCounterparties, largeTakers } from "./risk/detector.ts";
import {
  affordable,
  computeMode,
  effectiveEquity,
  evaluateOrder,
  onlyCost,
  referencePrice,
  reservedCost,
  sizeLimit,
  withoutOwn,
  withOwn,
} from "./risk/engine.ts";
import {
  mayTrade,
  OrderType,
  type Account,
  type Book,
  type Decision,
  type History,
  type Market,
  type ModeResult,
  type OpenOrder,
  type Pending,
  type OrderRequest,
  type RiskContext,
} from "./risk/types.ts";
import type { Sessions } from "./sessions.ts";
import type { Standing } from "./standing.ts";
import { Pnl } from "./pnl.ts";
import { closeRequest, ladderRequests, reverseRequest } from "./terminal.ts";
import type { Triggers } from "./triggers.ts";
import type { Guard, Traders } from "./traders.ts";
import { abs, applyBps, max, min, mul, ONE, pos, ratioBps, USDT_TO_X18 } from "./units.ts";

export { ApiError };

const unavailable = (e: unknown): ApiError =>
  new ApiError(503, "DATA_UNAVAILABLE", `Required data could not be read: ${errText(e).slice(0, 200)}`);

/** Nado drops an order or cancel that reaches it later than this. */
const RECV_WINDOW_MS = 8_000;
/**
 * After an order leaves the book, wait this long for the archive to show its fills before releasing its
 * budget.
 */
const SETTLE_GRACE_MS = 15_000;
/** An IOC or FOK order is matched before Nado answers; a position read this much later has all of it. */
const SURE_MS = 300;
/**
 * The archive must know matches this much newer than the moment an order was gone before "no fills" is
 * believed. Covers clock differences.
 */
const INDEX_MARGIN_MS = 2_000;
/**
 * No trade is this many times the equity: twice the most leverage a vault can have. A record that says so was
 * made before the money arrived.
 */
const MOST_TIMES_EQUITY = 100n;
/**
 * A difference between position and fills, or an archive that is behind, may last this long before the vault
 * goes reduce-only.
 */
const BEHIND_MS = 45_000;

/** An archive that has not answered for this long is down, not just slow. */
const ARCHIVE_DOWN_MS = 15_000,
  ARCHIVE_RETRY_MS = 10_000;

/** A stored price belongs to a fill when it is at most this far from it. */
const PRICE_WINDOW_MS = 20_000;
/** Recent moves of the price, for the allowance on resting orders. */
const MOVE_WINDOW_MS = 600_000;
/** Traded in 24 hours, x18: below it a large position is worth a look. */
const SMALL_MARKET = 1_000_000n * ONE;
/**
 * Told to the operator only. A trader who reads that they were noticed would change what they do.
 * They are in the database and in the log.
 */
export const OPERATOR_ONLY = ["COUNTERPARTY_LOSS", "SMALL_MARKET_POSITION"];
/** Waiting or running at once for one vault. */
const MAX_QUEUED = 2;

/**
 * What a trader's cancels may use of the trading key's 100 weight per 10 seconds at Nado: one cancel-all (50)
 * and some single ones (1 each). The rest lets the relay pull every order it can have open by digest.
 */
const CANCEL_ALL_WEIGHT = 50,
  CANCEL_WEIGHT = 75,
  CANCEL_WINDOW_MS = 10_000;

/** Slow-changing facts the keeper refreshes; intents refuse to run on missing or old ones. */
export interface VaultCache {
  snapshot: VaultSnapshot;
  owedX18: bigint;
  requestedX18: bigint;
  /** See VaultState. */
  sending: boolean;
  hasIsolated: boolean;
  unexpectedSigner: boolean;
  checkedMs: number;
  /** The position on Nado is not explained by the fills we know, for longer than ordinary lag. */
  fillsUnconfirmed: boolean;
  /** The vault cannot be settled, or its value cannot be computed on chain; see the keeper. */
  settleFailing: boolean;
}

/**
 * One job at a time per vault. The keeper and the owner go ahead of anything a trader has queued, a cancel
 * ahead of new orders.
 */
export type Priority = 0 | 1 | 2;

class Lock {
  private busy = false;
  private readonly queue: { priority: Priority; start: () => void }[] = [];

  run<T>(f: () => Promise<T>, priority: Priority): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = (): void => {
        this.busy = true;
        Promise.resolve()
          .then(f)
          .then(resolve, reject)
          .finally(() => {
            this.busy = false;
            this.queue.shift()?.start();
          });
      };
      if (!this.busy) return start();
      const at = this.queue.findIndex((x) => x.priority > priority);
      this.queue.splice(at < 0 ? this.queue.length : at, 0, { priority, start });
    });
  }
}

export type Context = Omit<RiskContext, "book">;

/**
 * Who signed a request: the vault's trader (`owner`) or a session key of theirs. `scope`: suffix of this
 * signer's own nonces.
 */
export interface Actor {
  signer: Address;
  owner: Address;
  session: Address | null;
  scope: string;
}

/** A request that leads to an order. `build` works out the order from what is known at that moment. */
interface Plan {
  kind: OrderKind;
  hash: Hex;
  productId: number;
  isBuy: boolean;
  nonce: bigint;
  deadline: bigint;
  replaces?: Hex;
  /** It only makes a position smaller, so it may go at a better price or in part, see fit(). */
  closes?: boolean;
  build: (ctx: Context, book: Book) => OrderRequest;
}

interface Place {
  id: string;
  source: "trader" | "relay";
  req: OrderRequest;
  oracleX18: bigint;
  refX18?: bigint | null;
  actor?: Pick<Actor, "owner" | "session">;
  kind?: OrderKind;
  triggerId?: string;
  /** Belongs to a standing order that is there already. */
  standingId?: string;
  /** Begins one, which stands until then (sec). */
  until?: number | null;
  /** Its market is thin. */
  thin?: boolean;
  /** The size asked for, if the budgets paid for less than that or only for a better price. */
  askedX18?: bigint;
  /** The order this one takes the place of, and what is left of it. */
  replaces?: {
    digest: Hex;
    unfilled: bigint;
  };
}

export type IntentResult =
  | { accepted: true; order: OrderRowDb; decision: Decision }
  | { accepted: false; decision: Decision };

export class Service {
  readonly cache = new Map<string, VaultCache>();
  private readonly locks = new Map<string, Lock>();
  private readonly queued = new Map<string, number>();
  private readonly attempts = new Map<string, number[]>();
  private readonly cancels = new Map<string, { at: number; w: number }[]>();
  private readonly running = new Map<Hex, Promise<IntentResult>>();
  private archive: { failingSince: number; triedAt: number } | null = null;
  private indexedAt = { at: -Infinity, ms: null as number | null };
  private synced = -Infinity;
  endpoint: Address | null = null;
  readonly pnl: Pnl;
  /** What the keeper saw last, for pages that must not cost a request. */
  readonly seen = new Map<string, Context>();
  /** The account's equity in the newest look that anything was judged by. */
  private readonly judgedBy = new Map<string, { ms: number; equityX18: bigint }>();
  /** Decides who gets an approval. Without it nobody does. */
  gate: Pick<Traders, "require" | "refused"> | null = null;
  /** Without these there are no sessions, no stops and no warm state. */
  sessions: Sessions | null = null;
  triggers: Triggers | null = null;
  standing: Standing | null = null;
  live: Live | null = null;
  readonly cfg: Config;
  readonly db: Db;
  readonly keys: KeyRing;
  readonly nado: NadoClient;
  readonly market: MarketData;
  readonly chain: Chain;
  private readonly syncIndex: () => Promise<void>;
  now: () => number = Date.now;

  /** Free space for the database; null when it is in memory or the system does not tell. */
  disk = (): { freeMb: number; low: boolean } | null => {
    if (this.cfg.dbPath === ":memory:") return null;
    try {
      const f = statfsSync(dirname(this.cfg.dbPath)),
        freeMb = Math.floor((f.bavail * f.bsize) / 1_048_576);
      return { freeMb, low: freeMb < this.cfg.minDiskFreeMb };
    } catch {
      return null;
    }
  };

  /** Passes of the keeper in a row that did not come to their end. */
  keeperFailures = 0;
  /**
   * When the keeper last got through a vault's orders, budgets and positions, not only its state on chain.
   */
  readonly lookedAfter = new Map<string, number>();

  /** Has the keeper stopped looking after this vault as often as it should? */
  keeperLate = (vault: string): boolean =>
    this.keeperFailures > 0 || this.now() - (this.lookedAfter.get(vault) ?? 0) > this.cfg.keeperLateMs;

  constructor(o: {
    cfg: Config;
    db: Db;
    keys: KeyRing;
    nado: NadoClient;
    market: MarketData;
    chain: Chain;
    syncIndex: () => Promise<void>;
  }) {
    this.cfg = o.cfg;
    this.db = o.db;
    this.keys = o.keys;
    this.nado = o.nado;
    this.market = o.market;
    this.chain = o.chain;
    this.syncIndex = o.syncIndex;
    this.pnl = new Pnl(o.db);
  }

  lock<T>(vault: string, f: () => Promise<T>, priority: Priority = 0): Promise<T> {
    let m = this.locks.get(vault);
    if (!m) this.locks.set(vault, (m = new Lock()));
    return m.run(f, priority);
  }

  /**
   * Runs `f` under the vault's lock unless too much of the same kind is waiting already: a trader cannot
   * build a queue in front of anybody.
   */
  private async slot<T>(kind: "intent" | "cancel", vault: string, f: () => Promise<T>): Promise<T> {
    const key = `${kind}:${vault}`,
      n = this.queued.get(key) ?? 0;
    if (n >= MAX_QUEUED)
      throw new ApiError(
        429,
        "VAULT_BUSY",
        "Earlier requests for this vault are still being processed; try again in a moment",
      );
    this.queued.set(key, n + 1);
    try {
      return await this.lock(vault, f, kind === "cancel" ? 1 : 2);
    } finally {
      const left = this.queued.get(key)! - 1;
      left ? this.queued.set(key, left) : this.queued.delete(key);
    }
  }

  // --- is Nado's archive there? (fills, price times, market list)
  archiveFailed(): void {
    const now = this.now();
    this.archive = { failingSince: this.archive?.failingSince ?? now, triedAt: now };
  }

  archiveOk(): void {
    this.archive = null;
  }

  /**
   * Set when it has just failed: every vault asking again and waiting for the timeout would stall the others.
   */
  archiveSkip = (): boolean => this.archive !== null && this.now() - this.archive.triedAt < ARCHIVE_RETRY_MS;

  archiveDown = (): boolean =>
    this.archive !== null && this.now() - this.archive.failingSince >= ARCHIVE_DOWN_MS;

  /** How far the archive has got; one question for all vaults. */
  async indexedTo(): Promise<number | null> {
    if (this.now() - this.indexedAt.at > 2000) {
      const at = this.now();
      this.indexedAt = { at, ms: await this.nado.indexedTo() };
    }
    return this.indexedAt.ms;
  }

  vault(a: string): VaultRow {
    const v = this.db.vault(a);
    if (!v) throw new ApiError(404, "UNKNOWN_VAULT", "This vault is not known to the relay");
    return v;
  }

  killSwitch = (): { active: boolean; reason: string | null; since: number | null } => {
    if (this.cfg.killSwitch)
      return { active: true, reason: "KILL_SWITCH is set in the environment", since: null };
    const v = this.db.kv("kill");
    return v
      ? { active: true, ...(JSON.parse(v) as { reason: string; since: number }) }
      : { active: false, reason: null, since: null };
  };

  tradingAccount = (v: VaultRow) =>
    this.keys.trading(this.cfg.chainId, this.cfg.factory, v.trader, v.keyIndex);

  async nadoEndpoint(): Promise<Address> {
    if (this.endpoint) return this.endpoint;
    const c = await this.nado.contracts();
    if (c.chainId !== this.cfg.chainId)
      throw new Error(`Nado gateway serves chain ${c.chainId}, relay is configured for ${this.cfg.chainId}`);
    return (this.endpoint = c.endpoint);
  }

  // ------------------------------------------------------------------ vault creation

  /** Registers a vault seen on chain, only if both its keys are really ours for this trader. */
  registerVault = (f: {
    address: Address;
    trader: Address;
    tradingKey: Address;
    setupKey: Address;
    block: number;
    time: number;
  }): void => {
    if (this.db.vault(f.address)) return;
    const used = this.db.get("SELECT COUNT(*) n FROM vaults WHERE trader=?", f.trader)!.n as number;
    for (let i = 0; i <= used + 5; i++) {
      if (
        this.keys.trading(this.cfg.chainId, this.cfg.factory, f.trader, i).address.toLowerCase() !==
        f.tradingKey
      )
        continue;
      const setupOk =
        this.keys.setup(this.cfg.chainId, this.cfg.factory, f.trader, i).address.toLowerCase() === f.setupKey;
      if (setupOk && !this.db.get("SELECT 1 x FROM vaults WHERE trading_key=?", f.tradingKey)) {
        this.db.addVault({
          address: f.address,
          trader: f.trader,
          tradingKey: f.tradingKey,
          setupKey: f.setupKey,
          keyIndex: i,
          createdBlock: f.block,
          createdAt: f.time,
        });
        log.info("vault registered", { vault: f.address, trader: f.trader, keyIndex: i });
        // An approval cannot be taken back once it is out. If its trader was refused before using it, the
        // vault never trades.
        const no = this.db.traderDecision(f.trader);
        if (no?.decision === "refuse" && no.ms < f.time * 1000) {
          this.db.patchVault(f.address, { admin_halt: 1 });
          this.db.alert(
            f.time,
            f.address,
            "ADMIN_HALT",
            "Created with an approval from before its trader was refused; halted",
          );
        }
        return;
      }
      break;
    }
    const reason =
      "its keys were not issued by this relay for this trader, or are already used by another vault";
    this.db.run("INSERT OR IGNORE INTO ignored_vaults VALUES (?,?)", f.address, reason);
    this.db.alert(f.time, null, "UNKNOWN_KEYS", `Vault ${f.address} ignored: ${reason}`);
    log.error("vault ignored", { vault: f.address, reason });
  };

  async approve(
    trader: Address,
    guard: Guard,
  ): Promise<{
    trader: Address;
    tradingKey: Address;
    setupKey: Address;
    deadline: number;
    signature: Hex;
    factory: Address;
    chainId: number;
  }> {
    if (this.killSwitch().active) throw new ApiError(503, "KILL_SWITCH", "New vaults are paused");
    if (!this.gate) throw new ApiError(503, "ELIGIBILITY_UNKNOWN", "Traders cannot be checked");
    const allowed = await this.gate.require(trader, guard);
    // Without a current index we could hand out keys that an unseen vault already uses.
    // Anybody may ask, so the answer is shared for a few seconds; the index stays that far behind the chain
    // anyway.
    if (this.now() - this.synced > 3000) {
      const at = this.now();
      await this.syncIndex().catch((e) => {
        throw unavailable(e);
      });
      this.synced = at;
    }
    const { chainId, factory } = this.cfg;
    let i = 0,
      tradingKey: Address,
      setupKey: Address;
    for (; ; i++) {
      tradingKey = this.keys.trading(chainId, factory, trader, i).address.toLowerCase() as Address;
      setupKey = this.keys.setup(chainId, factory, trader, i).address.toLowerCase() as Address;
      if (!this.db.get("SELECT 1 x FROM vaults WHERE trading_key=? OR setup_key=?", tradingKey, setupKey))
        break;
    }
    const deadline = Math.floor(this.now() / 1000) + this.cfg.approvalTtlSec;
    if (this.killSwitch().active) throw new ApiError(503, "KILL_SWITCH", "New vaults are paused");
    if (this.gate.refused(trader))
      // decided while we were asking
      throw new ApiError(403, "NOT_ELIGIBLE", "The platform does not accept vaults from this trader");
    this.db.addVaultApproval(tradingKey, trader, allowed.origin, allowed.rules, this.now());
    const signature = await signVaultApproval(this.keys.approver(), chainId, factory, {
      trader,
      tradingKey,
      setupKey,
      deadline: BigInt(deadline),
    });
    return { trader, tradingKey, setupKey, deadline, signature, factory, chainId };
  }

  // ------------------------------------------------------------------ state for the risk engine

  /**
   * `equityX18`: live equity on Nado, so that a loss counts at the next order and not at the next recorded
   * sample.
   */
  history(
    vault: VaultRow,
    snap: VaultSnapshot,
    equityX18?: bigint,
    markets?: ReadonlyMap<number, Market>,
  ): History {
    const nowMs = this.now(),
      sec = Math.floor(nowMs / 1000);
    const month = this.db.fillsSince(vault.address, sec - 30 * 86400),
      week = month.filter((f) => f.time >= sec - 7 * 86400),
      day = week.filter((f) => f.time >= sec - 86400);
    const equity = equityX18 ?? this.db.equityAt(vault.address, sec) ?? 0n,
      spent = new Map(month.map((f) => [f, this.spentNow(vault.address, f, equity)])),
      cost = (x: FillRow[]): bigint => x.reduce((t, f) => t + spent.get(f)!, 0n);
    const perf = this.db.equitySince(vault.address, sec - 86400).map((e) => e.perf),
      last = perf.at(-1);
    const peak = perf.reduce((m, x) => max(m, x), 0n),
      live = equityX18 === undefined ? null : livePrice(snap, equityX18),
      now = live === null ? last : last === undefined ? live : min(live, last);
    const products = this.cfg.limits.thinMarkets && markets ? this.thinOf(vault.address) : null,
      lost =
        products &&
        this.pnl.lossSince(
          vault.address,
          products,
          [sec - 86_400, sec - 7 * 86_400, sec - 30 * 86_400],
          (id) => markets!.get(id)?.oracleX18 ?? null,
        );
    return {
      ...(products && { thin: { products, loss: lost && [lost[0]!, lost[1]!, lost[2]!] } }),
      costUsed24hX18: cost(day),
      costUsed7dX18: cost(week),
      costUsed30dX18: cost(month),
      turnover24hX18: day.reduce((t, f) => t + f.notionalX18, 0n),
      ordersLastMinute: this.db.attemptsSince(vault.address, nowMs - 60_000),
      ordersLast24h: this.db.attemptsSince(vault.address, nowMs - 86400_000),
      waiting: this.waiting(vault.address),
      pending: this.pending(vault.address),
      fundingPaid24hX18: ((paid) =>
        max(
          0n,
          ...paid,
          paid.reduce((t, p) => t + p, 0n),
        ))([...this.db.fundingSince(vault.address, sec - 86400).values()]),
      dailyLossBps: now !== undefined && peak > 0n ? ratioBps(pos(peak - now), peak) : 0,
      drawdownBps:
        snap.highWaterMark > 0n && snap.sharePrice > 0n
          ? ratioBps(
              pos(snap.highWaterMark - min(snap.sharePrice, now ?? snap.sharePrice)),
              snap.highWaterMark,
            )
          : 0,
    };
  }

  /** Markets where something of ours may still open a position without being an order at Nado now. */
  waiting = (a: string): number[] =>
    [...this.db.liveStanding(a), ...this.db.liveTriggers(a).filter((t) => !t.reduceOnly)].map(
      (o) => o.productId,
    );

  /**
   * The same with sizes, without what an order of ours stands for already: that one is counted among the
   * orders.
   */
  private pending(a: string): Pending[] {
    const sent = this.db.liveOrders(a),
      sign = (isBuy: boolean, x: bigint): bigint => (isBuy ? x : -x);
    return [
      ...this.db
        .liveStanding(a)
        .filter((t) => !sent.some((o) => o.standingId === t.id))
        .map((t) => ({
          id: t.id,
          productId: t.productId,
          amountX18: sign(t.isBuy, pos(t.amountX18 - (this.standing?.filledOf(t.id) ?? 0n))),
          priceX18: t.priceX18,
        })),
      ...this.db
        .liveTriggers(a)
        .filter((t) => !t.reduceOnly && !this.db.ordersOfTrigger(t.id).length)
        .map((t) => ({
          id: t.id,
          productId: t.productId,
          amountX18: sign(t.isBuy, t.amountX18),
          priceX18: t.priceX18,
        })),
    ];
  }

  /** Exchange view plus everything we sent that the exchange has not accounted for yet. */
  private mergeOrders(vault: string, remote: OpenOrder[]): OpenOrder[] {
    const seen = new Map(remote.map((o) => [o.digest, o])),
      live = this.db.liveOrders(vault);
    const local = live.map((o): OpenOrder => {
      const there = seen.get(o.digest),
        left = max(
          o.amountX18 - abs(this.db.filledOf(vault, o.digest)) - (there ? abs(there.amountX18) : 0n),
          0n,
        );
      // Partly traded: the position shows it already, the fills not yet. Until they do its cost stays
      // reserved, or each such order would open the budget again.
      if (there)
        return {
          digest: o.digest,
          productId: o.productId,
          amountX18: o.isBuy ? left : -left,
          priceX18: o.priceX18,
          reduceOnly: true,
          resting: false,
          refX18:
            o.refX18 === null
              ? null
              : o.isBuy
                ? o.refX18 - applyBps(o.refX18, this.cfg.limits.restAllowanceMinBps)
                : o.refX18 + applyBps(o.refX18, this.cfg.limits.restAllowanceMinBps),
        };
      return {
        digest: o.digest,
        productId: o.productId,
        amountX18: o.isBuy ? left : -left,
        priceX18: o.priceX18,
        reduceOnly: o.reduceOnly,
        resting: !isTaker(o.orderType),
        refX18: o.refX18,
        local: true,
        gone: this.missing.has(o.digest) || this.accounted(o),
      };
    });
    return [...remote, ...local.filter((o) => o.amountX18 !== 0n)];
  }

  /** `degraded`: without the archive. Good enough to cancel, reduce and settle, never to add risk. */
  async context(vault: VaultRow, extraProducts: number[] = [], degraded = false): Promise<Context> {
    const nowMs = this.now(),
      sub = subaccountOf(vault.address),
      c = this.cache.get(vault.address);
    if (!c || nowMs - c.checkedMs > 120_000) throw new Error("vault state is not fresh yet");
    // Most often it is known beforehand which markets matter, so both questions can be asked at once.
    const guess = [
      ...new Set([
        ...[...this.db.positions(vault.address)].filter(([, x]) => x !== 0n).map(([id]) => id),
        ...this.db.liveOrders(vault.address).map((o) => o.productId),
        ...extraProducts,
      ]),
    ];
    const explained = this.known(vault.address),
      [info, known] = await Promise.all([this.nado.subaccount(sub), this.nado.openOrders(sub, guess)]);
    return this.assemble(vault, c, info, known, guess, nowMs, extraProducts, degraded, explained);
  }

  /** The same from what is kept warm; null when that is not good enough. */
  async warmContext(vault: VaultRow, extraProducts: number[]): Promise<Context | null> {
    const c = this.cache.get(vault.address);
    // While exits wait for money the free margin must be exact, and only Nado can tell it.
    if (!this.live || !c || c.owedX18 > 0n || this.now() - c.checkedMs > 120_000) return null;
    const look = await this.live.account(vault.address, extraProducts);
    return (
      look &&
      this.assemble(
        vault,
        c,
        look.info,
        look.orders,
        [...look.products],
        look.startedMs,
        extraProducts,
        false,
        look.known,
      )
    );
  }

  private async assemble(
    vault: VaultRow,
    c: VaultCache,
    info: SubaccountInfo,
    known: OpenOrder[],
    asked: number[],
    nowMs: number,
    extraProducts: number[],
    degraded: boolean,
    explained: Map<number, bigint>,
  ): Promise<Context> {
    const sub = subaccountOf(vault.address);
    const products = [
        ...new Set([
          ...info.positions.map((p) => p.productId),
          ...this.db.liveOrders(vault.address).map((o) => o.productId),
          ...extraProducts,
        ]),
      ],
      missing = products.filter((id) => !asked.includes(id));
    // Only exits depend on the exact figure, and asking is expensive; otherwise estimate from the same
    // snapshot.
    const estimate = max(min(info.spotX18.get(0) ?? 0n, info.initHealthX18), 0n);
    const [free, more, markets] = await Promise.all([
        c.owedX18 > 0n ? this.nado.withdrawable(sub) : estimate,
        missing.length ? this.nado.openOrders(sub, missing) : [],
        this.market.markets(products, degraded),
      ]),
      remote = [...known, ...more];
    for (const m of markets.values()) {
      const move = this.recentMove(m.productId);
      if (move !== undefined) m.moveBps = move;
    }
    // While positions are open the vault contract itself leaves a tenth of the free margin in place.
    const withdrawableX18 = info.positions.some((p) => p.amountX18 !== 0n) ? (free * 9n) / 10n : free;
    this.outcomes(vault, info.positions, nowMs, explained, remote);
    const account: Account = {
      timeMs: nowMs,
      equityX18: info.equityX18,
      initHealthX18: info.initHealthX18,
      maintHealthX18: info.maintHealthX18,
      withdrawableX18,
      positions: info.positions.filter((p) => p.amountX18 !== 0n),
      spot: [...info.spotX18]
        .filter(([id, x]) => id !== 0 && x !== 0n)
        .map(([productId, amountX18]) => ({ productId, amountX18 })),
      openOrders: this.mergeOrders(vault.address, remote),
      hasIsolated: c.hasIsolated,
    };
    return this.withLocal(
      vault.address,
      {
        nowMs: this.now(),
        account,
        markets,
        vault: {
          status: c.snapshot.status,
          maxLeverageX100: c.snapshot.maxLeverageX100,
          maxDrawdownBps: c.snapshot.maxDrawdownBps,
          allowedProducts: c.snapshot.allowedProducts,
          owedX18: c.owedX18,
          requestedX18: c.requestedX18,
          sending: c.sending,
        },
      },
      c,
    );
  }

  /**
   * Largest change between two neighbouring looks at the oracle in the last ten minutes, bps. Undefined with
   * too little history to tell.
   */
  private recentMove(productId: number): number | undefined {
    const rows = this.db.prices(productId, this.now() - MOVE_WINDOW_MS, this.now());
    if (rows.length < 10) return undefined;
    return rows.reduce(
      (m, r, i) => (i ? Math.max(m, ratioBps(abs(r.oracle - rows[i - 1]!.oracle), rows[i - 1]!.oracle)) : 0),
      0,
    );
  }

  /**
   * What a fill still takes of the budgets for bad prices. They are a share of the vault, so what was given
   * away is one too: the part of the equity it was made with. In dollars it would shrink beside money that
   * comes in later, and a deposit would refill a budget that has been used up. Never less than its dollars.
   * Where the equity of then is not known, or cannot be right, the dollars.
   */
  private spentNow(vault: string, f: FillRow, equityX18: bigint): bigint {
    if (f.costX18 <= 0n) return 0n;
    const then = f.madeWithX18 ?? this.equityBefore(vault, f.time);
    if (then !== null && then > 0n && f.notionalX18 <= then * MOST_TIMES_EQUITY)
      return equityX18 > then ? (f.costX18 * equityX18 + then - 1n) / then : f.costX18;
    if (!this.unknownEquity.has(vault)) {
      this.unknownEquity.add(vault);
      log.warn("the equity that a fill was made with is not known; its cost counts in dollars", {
        vault,
        fill: f.idx,
        equity: then,
      });
    }
    return f.costX18;
  }

  private readonly unknownEquity = new Set<string>();

  /**
   * The newest figure from before a fill, for the above: what its order was judged by, or a later record.
   * Never one from after it, which may have new money in it.
   */
  private madeWith(vault: string, sec: number, order: OrderRowDb | null): bigint | null {
    const own = order?.madeWithX18 ?? null,
      last =
        own !== null && isTaker(order!.orderType) ? null : this.db.equityRecord(vault, sec - (sec % 60) - 60);
    return last === null || (own !== null && order!.createdMs >= last.time * 1000) ? own : last.equity;
  }

  /**
   * Fills in what lives in our own database: flags, budgets, counters. Cheap, so it is redone right before
   * use.
   */
  withLocal(
    address: string,
    base: Omit<Context, "history" | "controls">,
    c = this.cache.get(address)!,
  ): Context {
    const v = this.vault(address),
      { timeMs: ms, equityX18 } = base.account;
    if (ms >= (this.judgedBy.get(address)?.ms ?? 0)) this.judgedBy.set(address, { ms, equityX18 });
    return {
      ...base,
      history: this.history(v, c.snapshot, base.account.equityX18, base.markets),
      controls: {
        killSwitch: this.killSwitch().active,
        adminHalt: v.adminHalt,
        counterpartyFlag: v.cpFlag,
        unexpectedSigner: c.unexpectedSigner,
        foreignActivity: v.foreignFlag,
        archiveDown: this.archiveDown(),
        fillsUnconfirmed: c.fillsUnconfirmed,
        settleFailing: c.settleFailing,
        keeperLate: this.keeperLate(address),
      },
    };
  }

  mode = (ctx: Context): ModeResult => computeMode(ctx, this.cfg.limits);

  // ------------------------------------------------------------------ intents

  async checkSigner(signer: Address, hash: Hex, signature: Hex): Promise<void> {
    if (signature.length === 132) {
      const got = await recoverAddress({ hash, signature }).catch(() => null);
      if (got?.toLowerCase() === signer) return;
    }
    let ok: boolean;
    try {
      ok = await this.chain.verify(signer, hash, signature);
    } catch (e) {
      throw unavailable(e);
    }
    if (!ok) throw new ApiError(401, "BAD_SIGNATURE", "Not signed by the required account");
  }

  /**
   * Proves that the current on-chain owner signed `hash`. The caller runs `use` inside the transaction that
   * applies the action.
   */
  async ownerAction(
    hash: Hex,
    a: { nonce: bigint; deadline: bigint },
    signature: Hex,
  ): Promise<{ owner: Address; use: () => void }> {
    this.checkDeadline(a.deadline, 300);
    let owner: Address;
    try {
      owner = await this.chain.owner();
    } catch (e) {
      throw unavailable(e);
    }
    await this.checkSigner(owner, hash, signature);
    if (this.db.nonce("admin", a.nonce)) throw new ApiError(409, "NONCE_USED", "This nonce was already used");
    return { owner, use: () => this.db.useNonce("admin", a.nonce, hash, null, this.now()) };
  }

  private checkDeadline(deadline: bigint, maxAheadSec: number): void {
    const now = BigInt(Math.floor(this.now() / 1000));
    if (deadline < now) throw new ApiError(400, "INTENT_EXPIRED", "The deadline has passed; sign again");
    if (deadline > now + BigInt(maxAheadSec) + 5n)
      throw new ApiError(400, "BAD_INTENT", `The deadline can be at most ${maxAheadSec} seconds ahead`);
  }

  /** Who may trade this vault: its trader, or a session key of theirs. */
  actor(v: VaultRow, signer?: Address): Actor {
    if (!signer || signer === v.trader)
      return { signer: v.trader, owner: v.trader, session: null, scope: "" };
    if (!this.sessions) throw new ApiError(403, "NOT_THE_TRADER", "Only the vault's trader can trade it");
    this.sessions.use(v, signer);
    return { signer, owner: v.trader, session: signer, scope: `:${signer}` };
  }

  /** A session key is an ordinary key; asking the chain about its signature would only cost time. */
  async checkActor(a: Actor, hash: Hex, signature: Hex): Promise<void> {
    if (!a.session) return this.checkSigner(a.signer, hash, signature);
    const got = signature.length === 132 ? await recoverAddress({ hash, signature }).catch(() => null) : null;
    if (got?.toLowerCase() !== a.session)
      throw new ApiError(401, "BAD_SIGNATURE", "Not signed by the session key");
  }

  /** Asked again right before something happens: the session may have ended while the request was waiting. */
  still(v: VaultRow, a: Actor): void {
    if (a.session) this.sessions!.use(v, a.session);
  }

  /** Two keys may sign the very same words; those are different orders. */
  requestId = (a: Actor, hash: Hex): Hex =>
    a.scope ? keccak256(encodePacked(["bytes32", "address"], [hash, a.signer])) : hash;

  /**
   * An order that closes a position, or turns it round, and the judgement of it. The slippage it was signed
   * with is the most its author accepts: where the vault's budgets for bad prices do not pay for that much,
   * it goes with as much as they do pay for, at a better price or as a part of it, and is judged once more.
   */
  private fit(req: OrderRequest, ctx: RiskContext): { req: OrderRequest; decision: Decision } {
    const decision = evaluateOrder(req, ctx, this.cfg.limits),
      less = onlyCost(decision) ? affordable(req, ctx, this.cfg.limits) : null,
      again = less && evaluateOrder(less, ctx, this.cfg.limits);
    return again?.ok ? { req: less!, decision: again } : { req, decision };
  }

  /** Yesterday's intent sent again: the stored answer, without asking anybody. */
  private replay(scope: string, i: { nonce: bigint }, hash: Hex): IntentResult | null {
    const seen = this.db.nonce(scope, i.nonce);
    if (!seen) return null;
    if (seen.hash !== hash)
      throw new ApiError(409, "NONCE_USED", "This nonce was used for a different intent");
    const decision = JSON.parse(seen.outcome!, (k, x: unknown) =>
      k.endsWith("X18") && typeof x === "string" ? BigInt(x) : x,
    ) as Decision;
    let order = this.db.orderById(hash);
    // Renewed since: the one that stands for it now.
    const now = order?.standingId ? this.db.standing(order.standingId)?.digest : null;
    if (now) order = this.db.order(now) ?? order;
    return order ? { accepted: true, order, decision } : { accepted: false, decision };
  }

  /** Before anything is read from Nado. Counts tries that end without an answer too, which spend no nonce. */
  admitIntent(vault: string, productId: number, orders = 1): () => void {
    const now = this.now(),
      per = this.cfg.limits.ordersPerMinute,
      tries = (this.attempts.get(vault) ?? []).filter((t) => now - t < 60_000);
    if (Math.max(tries.length, this.db.attemptsSince(vault, now - 60_000)) + orders > per)
      throw new ApiError(429, "RATE_LIMITED", `More than ${per} orders a minute`);
    // What is at hand costs no quota, so an order that needs nothing else is not held up by a quota that is
    // used up.
    const leave =
      this.nado.budget.enter("trader", vault) ??
      (this.live?.ready(vault, productId) ? () => undefined : null);
    if (!leave)
      throw new ApiError(
        503,
        "BUSY",
        "The relay's request quota at Nado is used up; try again in a few seconds",
      );
    for (let k = 0; k < orders; k++) tries.push(now);
    this.attempts.set(vault, tries);
    return leave;
  }

  /**
   * Everything an order in this market is judged by: from what is kept warm if that is good enough, else read
   * now.
   */
  async look(v: VaultRow, productId: number): Promise<{ ctx: Context; book: Book }> {
    try {
      const direct = (): Promise<Book> =>
        this.market.book(productId).catch((e: unknown) => {
          if (e instanceof NadoError && e.definite) return { bids: [], asks: [], timeMs: 0 };
          throw e;
        });
      const [ctx, book] = await Promise.all([
        this.warmContext(v, [productId]).then((x) => x ?? this.context(v, [productId])),
        this.live?.book(productId) ?? direct(),
      ]);
      return { ctx, book };
    } catch (e) {
      throw unavailable(e);
    }
  }

  /** The same rules on data the caller has at hand. Nothing is stored or sent. */
  judge = (i: OrderIntent, ctx: Context, book: Book): Decision =>
    evaluateOrder(this.split(toRequest(i), ctx.nowMs).req, { ...ctx, book }, this.cfg.limits);

  submitIntent = (i: OrderIntent, signature: Hex, signer?: Address): Promise<IntentResult> =>
    this.submit(
      i.vault,
      {
        kind: "order",
        hash: orderIntentHash(this.cfg.chainId, this.cfg.factory, i),
        productId: i.productId,
        isBuy: i.isBuy,
        nonce: i.nonce,
        deadline: i.deadline,
        closes: i.reduceOnly && isTaker(i.orderType),
        build: () => toRequest(i),
      },
      signature,
      signer,
    );

  submitReplace = (i: ReplaceIntent, signature: Hex, signer?: Address): Promise<IntentResult> =>
    this.submit(
      i.vault,
      {
        kind: "replace",
        hash: messageHash(this.cfg.chainId, this.cfg.factory, "ReplaceIntent", i),
        productId: i.productId,
        isBuy: i.isBuy,
        nonce: i.nonce,
        deadline: i.deadline,
        replaces: i.replaces,
        build: () => toRequest(i),
      },
      signature,
      signer,
    );

  submitReverse = (i: ReverseIntent, signature: Hex, signer?: Address): Promise<IntentResult> => {
    if (i.slippageBps < 1 || i.slippageBps > this.cfg.limits.takerBandBps)
      throw new ApiError(400, "BAD_INTENT", `slippageBps must be 1 to ${this.cfg.limits.takerBandBps}`);
    return this.submit(
      i.vault,
      {
        kind: "reverse",
        hash: messageHash(this.cfg.chainId, this.cfg.factory, "ReverseIntent", i),
        productId: i.productId,
        isBuy: false,
        nonce: i.nonce,
        deadline: i.deadline,
        build: (ctx, book) => {
          const r = reverseRequest(ctx, book, i.productId, i.slippageBps);
          if (!r) throw new ApiError(409, "NO_POSITION", "There is no position to reverse in this market");
          return r;
        },
      },
      signature,
      signer,
    );
  };

  submitClose = (i: CloseIntent, signature: Hex, signer?: Address): Promise<IntentResult> => {
    if (i.slippageBps < 1 || i.slippageBps > this.cfg.limits.takerBandBps)
      throw new ApiError(400, "BAD_INTENT", `slippageBps must be 1 to ${this.cfg.limits.takerBandBps}`);
    return this.submit(
      i.vault,
      {
        kind: "close",
        hash: messageHash(this.cfg.chainId, this.cfg.factory, "CloseIntent", i),
        productId: i.productId,
        isBuy: false,
        nonce: i.nonce,
        deadline: i.deadline,
        closes: true,
        build: (ctx, book) => {
          const r = closeRequest(ctx, book, i.productId, i.amountX18 || null, i.slippageBps);
          if (!r) throw new ApiError(409, "NO_POSITION", "There is no position to close in this market");
          return r;
        },
      },
      signature,
      signer,
    );
  };

  private async submit(vault: Address, p: Plan, signature: Hex, signer?: Address): Promise<IntentResult> {
    const v = this.vault(vault),
      actor = this.actor(v, signer),
      scope = `vault:${v.address}${actor.scope}`;
    await this.checkActor(actor, p.hash, signature);
    // From here to the queue nothing is awaited, so two copies of one intent cannot both get in.
    const id = this.requestId(actor, p.hash),
      done = this.replay(scope, p, id);
    if (done) return done;
    const same = this.running.get(id);
    if (same) return same;
    this.checkDeadline(p.deadline, this.cfg.limits.maxIntentAgeSec);
    const leave = this.admitIntent(v.address, p.productId);
    this.live?.used(v, this.mayTrade(v.address, p.productId) ? p.productId : undefined);
    const run = inLane(
      "trader",
      () => this.slot("intent", v.address, () => this.process(v, p, id, scope, actor)),
      v.address,
    ).finally(() => {
      this.running.delete(id);
      leave();
    });
    this.running.set(id, run);
    return run;
  }

  /** Holds the vault lock. */
  private async process(
    v: VaultRow,
    plan: Plan,
    id: Hex,
    scope: string,
    actor: Actor,
  ): Promise<IntentResult> {
    const seen = this.replay(scope, plan, id);
    if (seen) return seen;
    // A standing order goes by the order that is at Nado for it now.
    const stands = plan.replaces ? this.standing?.named(v.address, [plan.replaces])[0] : undefined,
      p: Plan = stands?.digest ? { ...plan, replaces: stands.digest } : plan;
    this.checkDeadline(p.deadline, this.cfg.limits.maxIntentAgeSec);
    let { ctx, book } = await this.look(v, p.productId),
      replaces: Place["replaces"];
    if (p.replaces) {
      const old = this.replaceable(v, p, ctx);
      replaces = { digest: p.replaces, unfilled: old.amountX18 };
      // Judged as if the old order were gone, in the account and in the book. What it has traded already
      // still counts.
      ctx = {
        ...ctx,
        account: { ...ctx.account, openOrders: ctx.account.openOrders.filter((o) => o !== old) },
      };
      book = withoutOwn(book, [old]);
    }
    const { req: asked, until } = this.split(p.build(ctx, book), ctx.nowMs);
    const { req, decision } =
      p.closes || p.kind === "reverse"
        ? this.fit(asked, { ...ctx, book })
        : { req: asked, decision: evaluateOrder(asked, { ...ctx, book }, this.cfg.limits) };
    const outcome = JSON.stringify(decision, (_, x: unknown) => (typeof x === "bigint" ? x.toString() : x));
    const nowMs = this.now();
    if (!decision.ok) {
      this.db.tx(() => {
        this.db.useNonce(scope, p.nonce, id, outcome, nowMs);
        this.db.addRejection(
          v.address,
          id,
          p.productId,
          req.isBuy,
          decision.violations,
          nowMs,
          actor.owner,
          p.kind,
        );
      });
      return { accepted: false, decision };
    }
    if (until !== null && !p.replaces) this.roomFor(v);
    this.still(v, actor);
    const order = await this.place(
      v,
      {
        id,
        source: "trader",
        req,
        oracleX18: ctx.markets.get(p.productId)!.oracleX18,
        refX18: decision.metrics.referencePriceX18,
        thin: decision.metrics.thin === true,
        actor,
        kind: p.kind,
        until,
        ...(req !== asked && { askedX18: asked.amountX18 }),
        ...(replaces && { replaces }),
      },
      () => this.db.useNonce(scope, p.nonce, id, outcome, nowMs),
    );
    if (stands && order.status !== "failed") this.standing!.end([stands], "replaced");
    return { accepted: true, order, decision };
  }

  /** The resting order that a new one may take the place of, as Nado shows it. */
  private replaceable(v: VaultRow, p: Plan, ctx: Context): OpenOrder {
    const row = this.db.order(p.replaces!),
      old = ctx.account.openOrders.find((o) => o.digest === p.replaces && o.resting);
    if (
      !row ||
      row.vault !== v.address ||
      row.source !== "trader" ||
      !old ||
      (row.status !== "open" && row.status !== "submitting")
    )
      throw new ApiError(409, "ORDER_GONE", "The order to replace is not open any more");
    if (row.productId !== p.productId || row.isBuy !== p.isBuy)
      throw new ApiError(400, "BAD_INTENT", "The new order must be in the same market and on the same side");
    return old;
  }

  // ------------------------------------------------------------------ several orders with one signature

  /**
   * Shared beginning of the requests below: who signed, was it seen before, is there room. Null: seen before,
   * answer from the records.
   */
  private async once(
    vault: Address,
    type: "CloseAllIntent" | "LadderIntent",
    m: CloseAllIntent | LadderIntent,
    signature: Hex,
    signer?: Address,
  ): Promise<{ v: VaultRow; actor: Actor; id: Hex; scope: string; seen: () => boolean }> {
    const v = this.vault(vault),
      actor = this.actor(v, signer),
      hash = messageHash(this.cfg.chainId, this.cfg.factory, type, m as never),
      scope = `vault:${v.address}${actor.scope}`;
    await this.checkActor(actor, hash, signature);
    const id = this.requestId(actor, hash),
      seen = (): boolean => {
        const s = this.db.nonce(scope, m.nonce);
        if (s && s.hash !== id)
          throw new ApiError(409, "NONCE_USED", "This nonce was used for a different request");
        return s !== null;
      };
    if (!seen()) this.checkDeadline(m.deadline, this.cfg.limits.maxIntentAgeSec);
    return { v, actor, id, scope, seen };
  }

  /** Orders beyond the first of a request count towards the limits like orders of their own. */
  private count(v: VaultRow, id: Hex, n: number): void {
    for (let k = 1; k < n; k++)
      this.db.useNonce(`vault:${v.address}:~more`, BigInt(this.part(id, k)), id, null, this.now());
  }

  private part = (id: Hex, k: number): Hex => keccak256(encodePacked(["bytes32", "uint32"], [id, k]));

  /**
   * All positions, each by an order of its own and each judged by itself, so that one that cannot be closed
   * does not keep the others open.
   */
  async submitCloseAll(
    m: CloseAllIntent,
    signature: Hex,
    signer?: Address,
  ): Promise<
    {
      productId: number;
      order?: OrderRowDb;
      decision?: Decision;
      error?: { code: string; message: string };
    }[]
  > {
    if (m.slippageBps < 1 || m.slippageBps > this.cfg.limits.takerBandBps)
      throw new ApiError(400, "BAD_INTENT", `slippageBps must be 1 to ${this.cfg.limits.takerBandBps}`);
    const { v, actor, id, scope, seen } = await this.once(m.vault, "CloseAllIntent", m, signature, signer),
      old = () =>
        this.db
          .ordersWithIds(this.marketsOf(v.address).map((p) => this.part(id, p)))
          .map((order) => ({ productId: order.productId, order }));
    if (seen()) return old();
    const leave = this.admitIntent(v.address, 0);
    this.live?.used(v);
    return inLane(
      "trader",
      () =>
        this.slot("intent", v.address, async () => {
          if (seen()) return old();
          this.checkDeadline(m.deadline, this.cfg.limits.maxIntentAgeSec);
          this.still(v, actor);
          this.db.useNonce(scope, m.nonce, id, null, this.now());
          if (m.cancelOrders) {
            this.standing?.endAll(v.address, () => true, "cancelled by the trader");
            try {
              await this.cancelAll(v);
            } catch (e) {
              log.warn("close all: orders could not be cancelled first", {
                vault: v.address,
                error: errText(e).slice(0, 200),
              });
            }
          }
          const first = await this.context(v).catch((e: unknown) => {
              throw unavailable(e);
            }),
            out: Awaited<ReturnType<Service["submitCloseAll"]>> = [];
          this.count(v, id, first.account.positions.length);
          for (const { productId } of first.account.positions)
            try {
              const { ctx, book } = await this.look(v, productId),
                all = closeRequest(ctx, book, productId, null, m.slippageBps);
              if (!all) continue;
              // The whole request was let in as one; its own orders must not stand in its way.
              const { req, decision } = this.fit(all, {
                ...ctx,
                history: { ...ctx.history, ordersLastMinute: 0 },
                book,
              });
              if (!decision.ok) {
                this.db.addRejection(
                  v.address,
                  this.part(id, productId),
                  productId,
                  req.isBuy,
                  decision.violations,
                  this.now(),
                  actor.owner,
                  "close",
                );
                out.push({ productId, decision });
                continue;
              }
              out.push({
                productId,
                decision,
                order: await this.place(v, {
                  id: this.part(id, productId),
                  source: "trader",
                  req,
                  oracleX18: ctx.markets.get(productId)!.oracleX18,
                  refX18: decision.metrics.referencePriceX18,
                  thin: decision.metrics.thin === true,
                  actor,
                  kind: "close",
                  ...(req !== all && { askedX18: all.amountX18 }),
                }),
              });
            } catch (e) {
              out.push({
                productId,
                error:
                  e instanceof ApiError
                    ? { code: e.code, message: e.message }
                    : { code: "DATA_UNAVAILABLE", message: errText(e).slice(0, 200) },
              });
            }
          return out;
        }),
      v.address,
    ).finally(leave);
  }

  /**
   * All rungs are judged together, each as if the ones before it were on the book already. Then all are sent,
   * or none.
   */
  async submitLadder(
    m: LadderIntent,
    signature: Hex,
    signer?: Address,
  ): Promise<{ accepted: true; orders: OrderRowDb[] } | { accepted: false; decision: Decision }> {
    const { v, actor, id, scope, seen } = await this.once(m.vault, "LadderIntent", m, signature, signer),
      old = (): { accepted: true; orders: OrderRowDb[] } | { accepted: false; decision: Decision } => {
        const text = this.db.nonce(scope, m.nonce)!.outcome;
        if (text)
          return {
            accepted: false,
            decision: JSON.parse(text, (k, x: unknown) =>
              k.endsWith("X18") && typeof x === "string" ? BigInt(x) : x,
            ) as Decision,
          };
        return {
          accepted: true,
          orders: this.db.ordersWithIds(Array.from({ length: m.count }, (_, k) => this.part(id, k))),
        };
      };
    if (seen()) return old();
    const leave = this.admitIntent(v.address, m.productId, m.count);
    this.live?.used(v, this.mayTrade(v.address, m.productId) ? m.productId : undefined);
    return inLane(
      "trader",
      () =>
        this.slot("intent", v.address, async () => {
          if (seen()) return old();
          this.checkDeadline(m.deadline, this.cfg.limits.maxIntentAgeSec);
          const { ctx, book } = await this.look(v, m.productId),
            market = ctx.markets.get(m.productId),
            reqs = market ? ladderRequests(m, market) : null;
          if (!reqs) throw new ApiError(400, "BAD_INTENT", "These steps are too small for this market");
          const sent: { req: OrderRequest; until: number | null; decision: Decision }[] = [],
            virtual: OpenOrder[] = [];
          for (const [k, whole] of reqs.entries()) {
            const { req, until } = this.split(whole, ctx.nowMs),
              decision = evaluateOrder(
                req,
                {
                  ...ctx,
                  account: { ...ctx.account, openOrders: [...ctx.account.openOrders, ...virtual] },
                  history: {
                    ...ctx.history,
                    ordersLastMinute: ctx.history.ordersLastMinute + k,
                    ordersLast24h: ctx.history.ordersLast24h + k,
                  },
                  book: withOwn(book, virtual),
                },
                this.cfg.limits,
              );
            if (!decision.ok) {
              const outcome = JSON.stringify(decision, (_, x: unknown) =>
                  typeof x === "bigint" ? x.toString() : x,
                ),
                now = this.now();
              this.db.tx(() => {
                this.db.useNonce(scope, m.nonce, id, outcome, now);
                this.db.addRejection(
                  v.address,
                  id,
                  m.productId,
                  m.isBuy,
                  decision.violations,
                  now,
                  actor.owner,
                  "ladder",
                );
              });
              return { accepted: false as const, decision };
            }
            sent.push({ req, until, decision });
            virtual.push({
              digest: `rung ${k}`,
              productId: req.productId,
              amountX18: req.isBuy ? req.amountX18 : -req.amountX18,
              priceX18: req.priceX18,
              reduceOnly: false,
              resting: true,
              refX18: null,
            });
          }
          if (sent.some((x) => x.until !== null)) this.roomFor(v, sent.length);
          this.still(v, actor);
          this.db.tx(() => {
            this.db.useNonce(scope, m.nonce, id, null, this.now());
            this.count(v, id, sent.length);
          });
          const one = async (x: (typeof sent)[number], k: number): Promise<OrderRowDb | null> => {
            const own = this.part(id, k);
            try {
              return await this.place(v, {
                id: own,
                source: "trader",
                req: x.req,
                oracleX18: market!.oracleX18,
                refX18: x.decision.metrics.referencePriceX18,
                thin: x.decision.metrics.thin === true,
                actor,
                kind: "ladder",
                until: x.until,
              });
            } catch (e) {
              log.warn("a rung of a ladder was not placed", {
                vault: v.address,
                error: errText(e).slice(0, 200),
              });
              return this.db.orderById(own);
            }
          };
          const orders: (OrderRowDb | null)[] = [];
          for (let k = 0; k < sent.length; k += 5)
            orders.push(...(await Promise.all(sent.slice(k, k + 5).map((x, j) => one(x, k + j)))));
          return { accepted: true as const, orders: orders.filter((o) => o !== null) };
        }),
      v.address,
    ).finally(leave);
  }

  split = (req: OrderRequest, nowMs: number): { req: OrderRequest; until: number | null } =>
    this.standing?.split(req, nowMs) ?? { req, until: null };

  /**
   * False as well when the vault has not been read. The list of a vault with all markets comes from the
   * chain; the gateway may not serve all of it.
   */
  mayTrade(address: string, productId: number): boolean {
    const s = this.cache.get(address)?.snapshot;
    return (
      s !== undefined &&
      mayTrade(s, productId) &&
      (s.allMarkets !== true || this.market.perps().includes(productId))
    );
  }

  /** Those it has something in, then the rest. */
  marketsOf(address: string): number[] {
    const s = this.cache.get(address)?.snapshot;
    if (!s?.allMarkets) return s?.allowedProducts ?? [];
    const own = this.market.perps().filter((id) => mayTrade(s, id));
    return [...new Set([...this.busyMarkets(address).filter((id) => own.includes(id)), ...own])];
  }

  /** Markets with a position, an order or something waiting. */
  busyMarkets = (a: string): number[] => [
    ...new Set([
      ...[...this.db.positions(a)].filter(([, x]) => x !== 0n).map(([id]) => id),
      ...[...this.db.liveOrders(a), ...this.db.liveStanding(a), ...this.db.liveTriggers(a)].map(
        (o) => o.productId,
      ),
    ]),
  ];

  markThin(a: string, productId: number): void {
    const was = this.thinOf(a);
    if (!was.has(productId)) this.db.setKv(`thin:${a}`, JSON.stringify([...was, productId]));
  }

  private thinOf = (a: string): Set<number> =>
    new Set(JSON.parse(this.db.kv(`thin:${a}`) ?? "[]") as number[]);

  private roomFor(v: VaultRow, n = 1): void {
    if (!this.standing!.room(v.address, n))
      throw new ApiError(
        409,
        "TOO_MANY_ORDERS",
        `At most ${this.cfg.limits.maxOpenOrders} resting and standing orders together`,
      );
  }

  /**
   * Caller holds the vault lock. `alongside` commits in the same transaction as the order, before anything is
   * sent.
   */
  async place(v: VaultRow, o: Place, alongside?: () => void): Promise<OrderRowDb> {
    const { req } = o,
      account = this.tradingAccount(v),
      recvMs = this.now() + RECV_WINDOW_MS;
    if (account.address.toLowerCase() !== v.tradingKey)
      throw new Error("derived key does not match the vault's trading key");
    const n: NadoOrder = {
      sender: subaccountOf(v.address),
      priceX18: req.priceX18,
      amount: req.isBuy ? req.amountX18 : -req.amountX18,
      expiration: BigInt(req.expirationSec),
      nonce: makeNonce(recvMs),
      appendix: makeAppendix(req.orderType, req.reduceOnly, this.cfg.builder),
    };
    const digest = orderDigest(this.cfg.chainId, req.productId, n);
    const live = !this.cfg.dryRun;
    // A market nobody had anything in has no price history yet, and its fill will be measured against this
    // moment.
    this.db.addPrice(req.productId, this.now(), o.oracleX18);
    if (o.thin) this.markThin(v.address, req.productId);
    const row: OrderRowDb = {
      digest,
      id: o.id,
      vault: v.address,
      productId: req.productId,
      isBuy: req.isBuy,
      priceX18: req.priceX18,
      amountX18: req.amountX18,
      filledX18: 0n,
      orderType: req.orderType,
      reduceOnly: req.reduceOnly,
      source: o.source,
      status: live ? "submitting" : "dry_run",
      reason: null,
      createdMs: this.now(),
      recvMs,
      expiration: req.expirationSec,
      nonce: n.nonce,
      appendix: n.appendix,
      signature: live ? await signOrder(account, this.cfg.chainId, req.productId, n) : null,
      oracleX18: o.oracleX18,
      goneMs: null,
      refX18: o.refX18 ?? null,
      author: o.actor?.owner ?? null,
      session: o.actor?.session ?? null,
      kind: o.kind ?? (o.source === "relay" ? "relay" : "order"),
      triggerId: o.triggerId ?? null,
      standingId: o.standingId ?? (o.until ? o.id : null),
      madeWithX18: this.judgedBy.get(v.address)?.equityX18 ?? null,
      askedX18: o.askedX18 ?? null,
    };
    this.db.tx(() => {
      alongside?.();
      this.db.addOrder(row);
      if (o.until) this.db.addStanding(this.standing!.row(o.id, v, req, o.until, o.actor!));
    });
    const end = (why: string): void => {
      if (o.until) this.standing!.end([this.db.standing(o.id)!], why);
    };
    if (!live) return row;
    // Checked again right before sending: the keeper may have learned something since the decision.
    const flags = this.vault(v.address),
      known = this.cache.get(v.address);
    // What it was sent for may have been taken back while it was signed; a cancel does not wait for the
    // vault's turn.
    const wanted =
      (o.triggerId === undefined || this.db.trigger(o.triggerId)?.status === "working") &&
      (o.standingId === undefined ||
        ["live", "waiting"].includes(this.db.standing(o.standingId)?.status ?? ""));
    if (!wanted) {
      this.db.setOrder(digest, "failed", 0n, "taken back before it was sent");
      end("taken back before it was sent");
      return this.db.order(digest)!;
    }
    if (
      o.source === "trader" &&
      (this.killSwitch().active ||
        flags.adminHalt ||
        flags.cpFlag ||
        known?.unexpectedSigner ||
        (o.actor?.session &&
          o.kind !== "trigger" &&
          o.kind !== "renewal" &&
          !this.sessions?.alive(v, o.actor.session)))
    ) {
      this.db.setOrder(digest, "failed", 0n, "stopped by the platform before sending");
      end("stopped by the platform before sending");
      return this.db.order(digest)!;
    }
    try {
      if (o.replaces) {
        const tx = {
          sender: n.sender,
          productIds: [req.productId],
          digests: [o.replaces.digest],
          nonce: makeNonce(recvMs),
        };
        await this.nado.cancelAndPlace(
          tx,
          await signCancel(account, this.cfg.chainId, await this.nadoEndpoint(), tx),
          req.productId,
          n,
          row.signature!,
          o.replaces.unfilled,
        );
        this.db.opened(digest);
        this.cancelledWith(v, o.replaces.digest, o.replaces.unfilled);
      } else {
        await this.nado.placeOrder(req.productId, n, row.signature!);
        this.db.opened(digest);
        if (isTaker(req.orderType)) this.watchOutcome(v, digest);
        else this.accepted.set(digest, this.now());
      }
      if (o.until) this.db.patchStanding(o.id, { digest });
    } catch (e) {
      if (e instanceof NadoError && e.definite && e.code !== ERR.DIGEST_EXISTS) {
        this.db.setOrder(digest, "failed", 0n, `${e.code ?? ""} ${e.message}`.trim());
        end(e.message);
        // Whether the old order was cancelled is not said, so it keeps counting until reconcile() has looked.
        if (o.replaces && REPLACE_ABORTED.has(e.code ?? 0))
          throw new ApiError(
            409,
            "ORDER_CHANGED",
            "The old order was filled or cancelled meanwhile; the new one was not placed",
          );
        if (o.source === "trader") throw new ApiError(502, "NADO_REJECTED", e.message);
      } else if (e instanceof NadoError && e.code === ERR.DIGEST_EXISTS) this.db.opened(digest);
      // No answer: keep it as "submitting". It counts against every limit until reconcile() learns its fate.
      else log.warn("order outcome unknown, will reconcile", { vault: v.address, digest, error: errText(e) });
    } finally {
      this.live?.sent(v.address);
    }
    return this.db.order(digest)!;
  }

  // ------------------------------------------------------------------ cancels

  submitCancel = (c: CancelIntent, signature: Hex, signer?: Address): Promise<Hex[]> =>
    this.takeBack(
      c.vault,
      cancelIntentHash(this.cfg.chainId, this.cfg.factory, c),
      c,
      { ids: c.digests.length ? c.digests : null, productId: 0, triggers: false },
      signature,
      signer,
    );

  submitCancelAll = (c: CancelAllIntent, signature: Hex, signer?: Address): Promise<Hex[]> =>
    this.takeBack(
      c.vault,
      messageHash(this.cfg.chainId, this.cfg.factory, "CancelAllIntent", c),
      c,
      { ids: null, productId: c.productId, triggers: c.triggers },
      signature,
      signer,
    );

  /** `ids` null: everything, of one market or (`productId` 0) of all. */
  private async takeBack(
    vault: Address,
    signed: Hex,
    c: { nonce: bigint; deadline: bigint },
    what: { ids: Hex[] | null; productId: number; triggers: boolean },
    signature: Hex,
    signer?: Address,
  ): Promise<Hex[]> {
    const v = this.vault(vault),
      actor = this.actor(v, signer),
      scope = `cancel:${v.address}${actor.scope}`;
    await this.checkActor(actor, signed, signature);
    const hash = this.requestId(actor, signed),
      seen = this.db.nonce(scope, c.nonce);
    if (seen && seen.hash !== hash)
      throw new ApiError(409, "NONCE_USED", "This nonce was used for a different cancel");
    this.checkDeadline(c.deadline, this.cfg.limits.maxIntentAgeSec);
    const here = (x: { productId: number }): boolean =>
        what.productId === 0 || x.productId === what.productId,
      why = "cancelled by the trader";
    // Stops are held here, so taking them back asks nobody and costs nothing.
    const stops =
      this.triggers?.cancel(
        v.address,
        what.ids ??
          (what.triggers
            ? this.db
                .liveTriggers(v.address)
                .filter(here)
                .map((t) => t.id)
            : []),
        why,
      ) ?? [];
    const spend = (): void => {
      if (!seen) this.db.useNonce(scope, c.nonce, hash, null, this.now());
    };
    const standing = what.ids
      ? (this.standing?.named(v.address, what.ids) ?? [])
      : this.db.liveStanding(v.address).filter(here);
    const live = this.db.liveOrders(v.address),
      digests = what.ids
        ? [
            ...new Set([
              ...what.ids.filter((d) => !stops.includes(d)),
              ...live.filter((o) => standing.some((t) => t.id === o.standingId)).map((o) => o.digest),
            ]),
          ]
        : [];
    if (
      what.ids &&
      (stops.length || standing.length) &&
      !digests.some((d) => live.some((o) => o.digest === d))
    ) {
      spend();
      return [...stops, ...(this.standing?.end(standing, why) ?? [])];
    }
    // Only the trader's own cancels are counted, so they can never use up what the relay needs for its own.
    const now = this.now(),
      recent = (this.cancels.get(v.address) ?? []).filter((x) => now - x.at < CANCEL_WINDOW_MS),
      w = what.ids ? Math.max(1, live.filter((o) => digests.includes(o.digest)).length) : CANCEL_ALL_WEIGHT;
    if (recent.reduce((t, x) => t + x.w, w) > CANCEL_WEIGHT)
      throw new ApiError(
        429,
        "RATE_LIMITED",
        "Too many cancels for this vault; one cancel-all per 10 seconds",
      );
    recent.push({ at: now, w });
    this.cancels.set(v.address, recent);
    spend();
    this.live?.used(v);
    // Ended before anything is awaited, so that no renewal starts any more; one that is on its way is found
    // under the lock.
    const ended = this.standing?.end(standing, why) ?? [];
    return this.slot("cancel", v.address, async () => [
      ...stops,
      ...ended,
      ...(what.ids
        ? await this.cancel(v, [...new Set([...digests, ...(this.standing?.open(v.address, ended) ?? [])])])
        : await this.cancelAll(v, what.productId)),
    ]).catch((e: unknown) => {
      throw e instanceof NadoError ? new ApiError(502, "NADO_REJECTED", e.message) : e;
    });
  }

  /**
   * Nado said how much of a cancelled order had not traded. That settles its fate at once, if the fills we
   * know add up to the rest; else reconcile() decides as always, and until then the answer is at least known.
   */
  private cancelledWith(v: VaultRow, digest: string, unfilled: bigint): void {
    const o = this.db.order(digest),
      traded = o ? o.amountX18 - abs(unfilled) : -1n;
    if (
      o &&
      o.vault === v.address &&
      (o.status === "open" || o.status === "submitting") &&
      traded >= 0n &&
      traded === abs(this.db.filledOf(v.address, digest))
    )
      this.db.setOrder(digest, traded === o.amountX18 ? "filled" : "cancelled", traded);
    else if (
      o &&
      o.vault === v.address &&
      (o.status === "open" || o.status === "submitting") &&
      traded >= this.heard(o)
    )
      this.db.tellOrder(v.address, digest, traded === o.amountX18 ? "filled" : "cancelled", traded);
  }

  /**
   * Caller holds the lock. Returns digests that were sent for cancellation; fills are still read from
   * history.
   */
  async cancel(v: VaultRow, digests: Hex[]): Promise<Hex[]> {
    const mine = this.db.liveOrders(v.address).filter((o) => digests.includes(o.digest));
    if (!mine.length || this.cfg.dryRun) return [];
    const tx = {
      sender: subaccountOf(v.address),
      productIds: mine.map((o) => o.productId),
      digests: mine.map((o) => o.digest),
      nonce: makeNonce(this.now() + RECV_WINDOW_MS),
    };
    try {
      for (const [d, left] of await this.nado.cancelOrders(
        tx,
        await signCancel(this.tradingAccount(v), this.cfg.chainId, await this.nadoEndpoint(), tx),
      ))
        this.cancelledWith(v, d, left);
    } catch (e) {
      if (!(e instanceof NadoError && e.code === ERR.ORDER_NOT_FOUND)) throw e;
      if (mine.length === 1 && mine[0]!.status === "open") {
        if (this.missing.size > 5000) this.missing.clear();
        this.missing.add(mine[0]!.digest);
      }
      if (mine.length > 1) {
        const out: Hex[] = [];
        for (const o of mine) out.push(...(await this.cancel(v, [o.digest])));
        return out;
      }
    } finally {
      this.live?.sent(v.address);
    }
    return mine.map((o) => o.digest);
  }

  /** `productId` 0: all markets. */
  async cancelAll(v: VaultRow, productId = 0): Promise<Hex[]> {
    if (this.cfg.dryRun) return [];
    const live = this.db
      .liveOrders(v.address)
      .filter((o) => !productId || o.productId === productId)
      .map((o) => o.digest);
    const tx = {
      sender: subaccountOf(v.address),
      productIds: productId ? [productId] : [],
      nonce: makeNonce(this.now() + RECV_WINDOW_MS),
    };
    try {
      for (const [d, left] of await this.nado.cancelProductOrders(
        tx,
        await signCancelProducts(this.tradingAccount(v), this.cfg.chainId, await this.nadoEndpoint(), tx),
      ))
        this.cancelledWith(v, d, left);
    } finally {
      this.live?.sent(v.address);
    }
    return live;
  }

  // ------------------------------------------------------------------ reconciliation

  /** Pulls new fills, prices each against the oracle of that moment, and flags anything we did not send. */
  async ingestFills(v: VaultRow): Promise<number> {
    const sub = subaccountOf(v.address),
      fresh: Match[] = [];
    for (let page = 0, maxIdx: bigint | undefined; page < 20; page++) {
      const limit = page === 0 ? 20 : 100;
      const batch = await this.nado.matches({
        subaccounts: [sub],
        limit,
        ...(maxIdx !== undefined && { maxIdx }),
      });
      const news = batch.filter(
        (m) =>
          m.sender === sub &&
          !this.db.hasFill(v.address, Number(m.submissionIdx), m.digest) &&
          !this.db.hasSpotFill(v.address, Number(m.submissionIdx), m.digest),
      );
      fresh.push(...news);
      const low = batch.at(-1)?.submissionIdx;
      if (batch.length < limit || !news.length || low === undefined || low === maxIdx) break;
      maxIdx = low;
    }
    if (!fresh.length) return 0;
    const nowOracle = await this.market.markets([...new Set(fresh.map((m) => m.productId))]);
    let foreign = 0;
    // As it is now: the owner may have cleared the flags while the archive was being read.
    const { flagsClearedAt } = this.vault(v.address);
    this.db.tx(() => {
      for (const m of fresh.reverse()) {
        // Sales of tokens somebody sent. Kept apart: they are no trades of the vault, and no position comes
        // of them.
        const sale = this.db.isSpotSale(m.digest);
        if (sale || this.market.isSpot(m.productId)) {
          if (
            this.db.addSpotFill(v.address, {
              idx: Number(m.submissionIdx),
              digest: m.digest,
              productId: m.productId,
              time: m.timeSec,
              baseX18: m.baseX18,
              quoteX18: m.quoteX18,
              feeX18: m.feeX18,
            }) &&
            !sale &&
            m.timeSec * 1000 > flagsClearedAt
          )
            foreign++;
          continue;
        }
        const order = this.db.order(m.digest);
        const ref = this.fillReference(m, order, nowOracle.get(m.productId));
        // quote includes fees; adding them back leaves the pure price difference.
        const costX18 = -(mul(m.baseX18, ref) + m.quoteX18 + m.feeX18);
        const added = this.db.addFill(v.address, {
          idx: Number(m.submissionIdx),
          digest: m.digest,
          counterparty: m.counterparty?.slice(0, 42) ?? null,
          productId: m.productId,
          time: m.timeSec,
          baseX18: m.baseX18,
          quoteX18: m.quoteX18,
          feeX18: m.feeX18,
          notionalX18: abs(mul(m.baseX18, ref)),
          costX18,
          isTaker: m.isTaker,
          refX18: ref,
          madeWithX18: this.madeWith(v.address, m.timeSec, order),
        });
        if (added && !order && m.timeSec * 1000 > flagsClearedAt) foreign++;
      }
      if (foreign) {
        this.db.patchVault(v.address, { foreign_flag: 1 });
        this.db.alert(
          Math.floor(this.now() / 1000),
          v.address,
          "NOT_TRADED_FROM_RELAY",
          `${foreign} fills on Nado do not belong to any order of this relay`,
        );
      }
    });
    return fresh.length;
  }

  /**
   * The price a fill is judged by. IOC and FOK trade at once: the reference they were allowed by. Anything
   * that rested: the worst price seen around the fill, because it is filled exactly when the price moves.
   * With no price from right after the fill nobody knows how far it had moved: then the worst price since the
   * order was placed, and the largest allowance on top. Never "no loss".
   */
  private fillReference(m: Match, order: OrderRowDb | null, current: Market | undefined): bigint {
    if (order && isTaker(order.orderType) && order.refX18 !== null) return order.refX18;
    const isBuy = m.baseX18 > 0n,
      at = m.timeSec * 1000,
      now = this.now(),
      worst = (x: bigint[]): bigint => (isBuy ? min(x[0]!, ...x.slice(1)) : max(x[0]!, ...x.slice(1)));
    const both = (from: number, to: number): { ms: number; ref: bigint }[] =>
      this.db
        .prices(m.productId, from, to)
        .map((p) => ({ ms: p.ms, ref: referencePrice(isBuy, p.oracle, p.mid) }));
    const own = order?.refX18 != null && m.isTaker ? [order.refX18] : [],
      near = both(at - PRICE_WINDOW_MS, at + PRICE_WINDOW_MS);
    if (current && now - at <= PRICE_WINDOW_MS) near.push({ ms: now, ref: current.oracleX18 });
    if (near.some((p) => p.ms >= at)) return worst([...near.map((p) => p.ref), ...own]);
    const all = [
      ...both((order?.createdMs ?? at) - PRICE_WINDOW_MS, now).map((p) => p.ref),
      ...(order ? [order.oracleX18] : []),
      ...(current ? [current.oracleX18] : []),
      ...own,
    ];
    if (!all.length) throw new Error(`no price for product ${m.productId}`);
    const ref = worst(all),
      d = applyBps(ref, this.cfg.limits.restAllowanceMaxBps);
    return isBuy ? ref - d : ref + d;
  }

  /** Products whose position on Nado differs from the sum of the fills we know. */
  positionGaps(v: VaultRow, account: Account): Set<number> {
    const known = this.db.positions(v.address),
      out = new Set<number>(),
      held = new Map(account.positions.map((p) => [p.productId, p.amountX18]));
    if (this.vault(v.address).rebase) {
      this.db.tx(() => {
        for (const id of new Set([...known.keys(), ...held.keys()]))
          this.db.setPosition(v.address, id, held.get(id) ?? 0n);
        this.db.patchVault(v.address, { rebase: 0 });
      });
      return out;
    }
    for (const id of new Set([...known.keys(), ...held.keys()]))
      if ((known.get(id) ?? 0n) !== (held.get(id) ?? 0n)) out.add(id);
    return out;
  }

  /**
   * Trades Nado's stream has told of and its archive not yet, by vault; and when Nado accepted an order that
   * trades at once.
   */
  private readonly tape = new Map<
    string,
    Map<string, { digest: string; productId: number; signedX18: bigint }>
  >();

  private readonly accepted = new Map<string, number>();
  /** Accepted by Nado once, and unknown to it when we wanted to cancel. */
  private readonly missing = new Set<string>();
  /** Nado's own word on the positions, newest read, and when the stream last told of a trade; by vault. */
  private readonly held = new Map<string, { ms: number; amounts: Map<number, bigint> }>();
  private readonly newsMs = new Map<string, number>();

  /**
   * How much of an order has traded by everything Nado has told us, which may be ahead of its archive. Never
   * more than has traded.
   */
  heard(o: OrderRowDb): bigint {
    let n = abs(this.db.filledOf(o.vault, o.digest));
    for (const [k, x] of this.tape.get(o.vault) ?? [])
      if (x.digest === o.digest && !this.db.hasFill(o.vault, Number(k.slice(0, k.indexOf(":"))), o.digest))
        n += abs(x.signedX18);
    return max(max(n, abs(o.filledX18)), o.told?.filledX18 ?? 0n);
  }

  /** Nothing of it can trade any more, and we know what has. */
  accounted = (o: OrderRowDb): boolean =>
    (o.status !== "open" && o.status !== "submitting") || !!o.told || this.heard(o) >= o.amountX18;

  /** The positions as they follow from all that. */
  known(vault: string): Map<number, bigint> {
    const at = this.db.positions(vault);
    for (const o of this.db.liveOrders(vault)) {
      const ahead = pos(this.heard(o) - abs(this.db.filledOf(vault, o.digest)));
      if (ahead) at.set(o.productId, (at.get(o.productId) ?? 0n) + (o.isBuy ? ahead : -ahead));
    }
    return at;
  }

  /**
   * No position in this market and no order that could make one: every order is accounted for, their trades
   * add up to nothing, and Nado, asked after the last of them was sent, says the same.
   */
  flat(vault: string, productId: number): boolean {
    const h = this.held.get(vault),
      here = this.db.liveOrders(vault).filter((o) => o.productId === productId);
    if (
      !h ||
      (h.amounts.get(productId) ?? 0n) !== 0n ||
      h.ms <
        Math.max(
          0,
          ...this.db
            .orders(vault, 50)
            .filter((o) => o.productId === productId)
            .map((o) => o.createdMs + SURE_MS),
        )
    )
      return false;
    return here.every(this.accounted) && (this.known(vault).get(productId) ?? 0n) === 0n;
  }

  private watchOutcome(v: VaultRow, digest: Hex): void {
    if (this.accepted.size > 5000) this.accepted.clear();
    this.accepted.set(digest, this.now());
    this.outcomes(v, null, 0); // its fills may have been faster than the answer
    // One more look when Nado has surely finished with it, unless the fills have told everything by then.
    setTimeout(() => {
      try {
        const o = this.live && this.db.order(digest);
        if (o && o.status === "open" && !o.told) this.live!.sent(v.address);
      } catch {
        /* the relay is stopping */
      }
    }, SURE_MS + 50).unref();
  }

  /** A trade of the vault, from Nado's stream. */
  traded(v: VaultRow, e: { [k: string]: unknown }): void {
    try {
      const size = BigInt(String(e.filled_qty)),
        t =
          this.tape.get(v.address) ??
          new Map<string, { digest: string; productId: number; signedX18: bigint }>(),
        digest = String(e.order_digest).toLowerCase();
      if (t.size > 1000) t.clear();
      t.set(`${Number(e.submission_idx)}:${digest}`, {
        digest,
        productId: Number(e.product_id),
        signedX18: e.is_bid === true ? size : -size,
      });
      this.tape.set(v.address, t);
      this.newsMs.set(v.address, this.now());
      this.outcomes(v, null, 0);
    } catch (x) {
      log.warn("a trade from the stream could not be read", {
        vault: v.address,
        error: errText(x).slice(0, 200),
      });
    }
  }

  /**
   * Tells what became of an order as soon as it is known, for the page and for the size of stops: its share
   * of the limits is given back by reconcile() and nobody else. Known is: all of it traded; or the position
   * leaves only one answer, see explain().
   */
  private outcomes(
    v: VaultRow,
    held: readonly { productId: number; amountX18: bigint }[] | null,
    readMs: number,
    before?: Map<number, bigint>,
    book?: OpenOrder[],
  ): void {
    if (held && readMs >= (this.held.get(v.address)?.ms ?? 0)) {
      const amounts = new Map<number, bigint>();
      for (const p of held) amounts.set(p.productId, (amounts.get(p.productId) ?? 0n) + p.amountX18);
      this.held.set(v.address, { ms: readMs, amounts });
    }
    const sent = this.db.liveOrders(v.address),
      open = sent.filter((o) => o.status === "open"),
      tape = this.tape.get(v.address);
    if (!sent.length) {
      this.tape.delete(v.address);
      return;
    }
    for (const k of tape?.keys() ?? []) {
      const [idx, digest] = k.split(":") as [string, string];
      if (this.db.hasFill(v.address, Number(idx), digest)) tape!.delete(k);
    }
    const news = [...(tape?.values() ?? [])];
    for (const o of open) {
      const filled =
        abs(this.db.filledOf(v.address, o.digest)) +
        news.reduce((t, x) => (x.digest === o.digest ? t + abs(x.signedX18) : t), 0n);
      if (filled >= o.amountX18) this.db.tellOrder(v.address, o.digest, "filled", o.amountX18);
    }
    if (held && before && book) this.explain(v, readMs, before, book);
  }

  private readonly looks = new Map<
    string,
    { startMs: number; endMs: number; amounts: Map<number, bigint>; book: Map<string, bigint> }
  >();

  /**
   * The position tells what the one order traded that has left the book and is accounted for nowhere else:
   * whatever cannot come from trades we know, nor from orders on the book, whose open part Nado shows.
   * Position and book are two answers, so where another order could have traded between them, or the order
   * may have ended with a part open, two looks in a row must show the same; then they belong together. Of
   * several gone at once, all on one side, only the extremes can be told: the position has moved by all of
   * them together, or not at all.
   */
  private explain(v: VaultRow, readMs: number, before: Map<number, bigint>, orders: OpenOrder[]): void {
    const last = this.looks.get(v.address),
      amounts = this.held.get(v.address)!.amounts,
      book = new Map(orders.map((o) => [o.digest, abs(o.amountX18)])),
      known = this.known(v.address),
      live = this.db.liveOrders(v.address);
    if (this.held.get(v.address)!.ms !== readMs) return;
    this.looks.set(v.address, { startMs: readMs, endMs: this.now(), amounts, book });
    if (readMs < (this.newsMs.get(v.address) ?? 0) + SURE_MS) return;
    for (const id of new Set(live.map((o) => o.productId))) {
      const here = live.filter((o) => o.productId === id),
        open = here.filter((o) => !this.accounted(o)),
        on = open.filter((o) => book.has(o.digest)),
        off = open.filter((o) => !book.has(o.digest)),
        o = off[0],
        at = amounts.get(id) ?? 0n,
        was = known.get(id) ?? 0n;
      if (
        !o ||
        off.some((x) => x.isBuy !== o.isBuy) ||
        here.some((x) => x.createdMs > readMs) ||
        (before.get(id) ?? 0n) !== was
      )
        continue;
      const arrived = Math.max(
        ...off.map((x) =>
          x.status === "open" ? (this.accepted.get(x.digest) ?? x.recvMs + 1000) + SURE_MS : x.recvMs + 1000,
        ),
      );
      if (readMs < arrived) continue; // it may still arrive or trade
      const news = on.map((x) => ({ x, n: x.amountX18 - book.get(x.digest)! - this.heard(x) })),
        sign = o.isBuy ? 1n : -1n,
        unfilled = (x: OrderRowDb): bigint => x.amountX18 - this.heard(x),
        left = off.reduce((t, x) => t + unfilled(x), 0n);
      const n = (at - was - news.reduce((t, y) => t + (y.x.isBuy ? y.n : -y.n), 0n)) * sign;
      if (n < 0n || n > left || news.some((y) => y.n < 0n) || (off.length > 1 && n !== 0n && n !== left))
        continue;
      const steady =
        last !== undefined &&
        last.endMs <= readMs &&
        last.startMs >= arrived &&
        (last.amounts.get(id) ?? 0n) === at &&
        off.every((x) => !last.book.has(x.digest)) &&
        on.every((x) => last.book.get(x.digest) === book.get(x.digest));
      if ((on.length || (n < left && !off.every((x) => isTaker(x.orderType)))) && !steady) continue;
      for (const x of off)
        this.db.tellOrder(
          v.address,
          x.digest,
          n === left ? "filled" : "cancelled",
          n === left ? x.amountX18 : x.amountX18 - unfilled(x) + (off.length === 1 ? n : 0n),
        );
    }
  }

  /**
   * Decides the fate of orders that are no longer on the book or were never confirmed. Their budget is only
   * given back when it is certain what they traded: the archive has indexed past the moment they were gone
   * (`indexedMs`, read BEFORE the fills), agrees with the fills we stored, and those add up to the position
   * on Nado (`gaps`). Returns true when an order has waited for that for too long.
   */
  async reconcile(
    v: VaultRow,
    remote: OpenOrder[],
    indexedMs: number | null,
    gaps: ReadonlySet<number>,
  ): Promise<boolean> {
    const byDigest = new Map(remote.map((o) => [o.digest, o])),
      nowMs = this.now();
    const gone: OrderRowDb[] = [];
    let late = false;
    for (const o of this.db.liveOrders(v.address)) {
      const r = byDigest.get(o.digest);
      if (r) {
        this.db.setOrder(o.digest, "open", o.amountX18 - abs(r.amountX18));
        if (o.goneMs) this.db.setGone(o.digest, null);
        continue;
      }
      if (nowMs < o.recvMs + 1000 && o.status === "submitting") continue; // may still arrive
      if (!o.goneMs) {
        this.db.setGone(o.digest, nowMs);
        continue;
      }
      if (nowMs - o.goneMs < SETTLE_GRACE_MS) continue;
      if (indexedMs === null || indexedMs < o.goneMs + INDEX_MARGIN_MS || gaps.has(o.productId))
        late ||= nowMs - o.goneMs >= BEHIND_MS;
      else gone.push(o);
    }
    if (!gone.length) return late;
    const filled = await this.nado.filledByDigest(gone.map((o) => o.digest));
    for (const o of gone) {
      const now = this.db.order(o.digest)!;
      // the answer to a cancel has decided it meanwhile
      if (now.status !== "open" && now.status !== "submitting") continue;
      const total = abs(filled.get(o.digest) ?? 0n),
        known = abs(this.db.filledOf(v.address, o.digest));
      // archive is ahead of our fills: wait for ingestFills
      if (total !== known) {
        late ||= nowMs - o.goneMs! >= BEHIND_MS;
        continue;
      }
      this.db.setOrder(
        o.digest,
        total >= o.amountX18 ? "filled" : o.status === "submitting" && total === 0n ? "failed" : "cancelled",
        total,
        o.status === "submitting" && total === 0n ? "Nado never confirmed this order" : null,
      );
    }
    return late;
  }

  /** Tells the operator about a large position in a small market. */
  watchSize(v: VaultRow, ctx: Context): void {
    const eq = effectiveEquity(ctx);
    for (const p of ctx.account.positions) {
      const m = ctx.markets.get(p.productId);
      if (
        m &&
        m.volume24hX18 > 0n &&
        m.volume24hX18 < SMALL_MARKET &&
        mul(abs(p.amountX18), m.oracleX18) * 2n > eq &&
        this.db.alert(
          Math.floor(this.now() / 1000),
          null,
          "SMALL_MARKET_POSITION",
          `Vault ${v.address} has more than half its equity in ${m.symbol}, which trades less than $1,000,000 a day`,
        )
      )
        log.warn("large position in a small market", { vault: v.address, symbol: m.symbol });
    }
  }

  private readonly past = new Map<string, bigint>();

  /**
   * Equity as recorded in the minute before `sec`; for a trade before the first record that one, and null
   * without any.
   */
  private equityBefore(vault: string, sec: number): bigint | null {
    const minute = sec - (sec % 60) - 60,
      key = `${vault}:${minute}`,
      had = this.past.get(key);
    if (had !== undefined) return had;
    const at = this.db.equityAt(vault, minute);
    if (at === null) return null;
    if (this.past.size > 50_000) this.past.clear();
    this.past.set(key, at);
    return at;
  }

  async detect(v: VaultRow, equityX18: bigint): Promise<void> {
    const nowSec = Math.floor(this.now() / 1000);
    const fills = this.db
      .fillsSince(v.address, Math.max(nowSec - 7 * 86400, Math.floor(v.flagsClearedAt / 1000)))
      .map((f) => ({ ...f, equityX18: this.equityBefore(v.address, f.time) ?? equityX18 }));
    if (!fills.length) return;
    const all = this.db.vaults();
    await this.market.refreshShares(
      [...new Set(fills.map((f) => f.productId))],
      new Set(all.map((x) => x.address)),
    );
    // The owner has looked at these trades and cleared the flags while the prices were being read: the next
    // look starts from there.
    if (this.vault(v.address).flagsClearedAt !== v.flagsClearedAt) return;
    const linked = new Set<string>([
      v.trader,
      v.tradingKey,
      v.setupKey,
      v.address,
      ...all.filter((x) => x.trader === v.trader).map((x) => x.address),
    ]);
    const l = this.cfg.limits,
      thin = l.thinMarkets ? this.thinOf(v.address) : null,
      part = (n: number): number => n / l.thinDetectorFactor;
    const found = [
      ...analyseCounterparties(fills, equityX18, linked, this.market, l),
      ...(thin
        ? analyseCounterparties(
            fills.filter((f) => thin.has(f.productId)),
            equityX18,
            linked,
            this.market,
            {
              ...l,
              cpMinFills: 2,
              cpLossBps: part(l.cpLossBps),
              rareCpLossBps: part(l.rareCpLossBps),
              cpSoloLossBps: part(l.cpSoloLossBps),
            },
          )
        : []),
    ];
    // Only for the operator: kept out of the vault's own list, and the wallet stays in the log, as it may
    // well be an honest one.
    if (!found.some((f) => f.severity === "halt"))
      for (const w of largeTakers(fills, equityX18, l))
        if (
          this.db.alert(
            nowSec,
            null,
            "COUNTERPARTY_LOSS",
            `Vault ${v.address} lost at least ${l.cpSoloLossBps / 100}% of its equity to one account within 7 days by the prices of its trades. It may be a market maker; the log names it`,
          )
        )
          log.warn("large loss to one account", { vault: v.address, wallet: w.wallet, costX18: w.costX18 });
    for (const f of found) {
      this.db.alert(nowSec, v.address, f.code, `${f.message} (${f.wallets.slice(0, 5).join(", ")})`);
      if (f.severity === "halt" && !this.vault(v.address).cpFlag) {
        this.db.patchVault(v.address, { cp_flag: 1 });
        log.error("counterparty halt", { vault: v.address, finding: f.message, wallets: f.wallets });
      }
    }
  }

  // ------------------------------------------------------------------ admin

  /** Rights come from the chain at this moment, so they follow every ownership transfer. */
  async admin(a: AdminAction, signature: Hex): Promise<VaultRow | null> {
    const { owner, use } = await this.ownerAction(
      adminActionHash(this.cfg.chainId, this.cfg.factory, a),
      a,
      signature,
    );
    const forVault = a.action.endsWith("_vault");
    if (!forVault && a.vault !== "0x0000000000000000000000000000000000000000")
      throw new ApiError(
        400,
        "BAD_INTENT",
        `${a.action} applies to the whole platform; use the zero address`,
      );
    const v = forVault ? this.vault(a.vault) : null,
      nowMs = this.now(),
      sec = Math.floor(nowMs / 1000);
    this.db.tx(() => {
      use();
      this.db.addAdminLog({
        ms: nowMs,
        action: a.action,
        subject: v?.address ?? null,
        params: null,
        reason: a.reason,
        owner,
      });
      if (a.action === "kill") this.db.setKv("kill", JSON.stringify({ reason: a.reason, since: sec }));
      else if (a.action === "resume") this.db.setKv("kill", null);
      else if (a.action === "resume_vault")
        this.db.patchVault(v!.address, {
          admin_halt: 0,
          unwind: 0,
          cp_flag: 0,
          foreign_flag: 0,
          flags_cleared_at: nowMs,
          rebase: 1,
          widen_at: 0,
        });
      else if (a.action === "widen_unwind_vault") this.db.patchVault(v!.address, { widen_at: nowMs });
      else this.db.patchVault(v!.address, { admin_halt: 1, unwind: a.action === "unwind_vault" ? 1 : 0 });
      this.db.alert(sec, v?.address ?? null, "ADMIN", `${a.action} by ${owner}: ${a.reason}`);
    });
    log.warn("admin action", { action: a.action, vault: v?.address, owner });
    if (a.action === "kill") void this.cancelEverything();
    else if (a.action === "halt_vault" || a.action === "unwind_vault")
      void this.lock(v!.address, () => this.cancelAll(v!)).catch((e: unknown) =>
        log.error("cancel after halt failed; the keeper will retry", {
          vault: v!.address,
          error: errText(e),
        }),
      );
    return v ? this.vault(v.address) : null;
  }

  cancelEverything = async (): Promise<void> => {
    await Promise.all(
      this.db
        .vaults()
        .filter((v) => this.db.liveOrders(v.address).length)
        .map((v) =>
          this.lock(v.address, () => this.cancelAll(v)).catch((e: unknown) =>
            log.error("cancel failed; the keeper will retry", { vault: v.address, error: errText(e) }),
          ),
        ),
    );
  };

  /**
   * What is held or waiting in each market against its limit. Without order books, so a market that is thin
   * only by its book shows as small or large.
   */
  sizeLimits = (ctx: Context) =>
    [
      ...new Set(
        [...ctx.account.positions, ...ctx.account.openOrders, ...(ctx.history.pending ?? [])].map(
          (x) => x.productId,
        ),
      ),
    ].flatMap((id) => {
      const m = ctx.markets.get(id);
      return m ? [{ productId: id, symbol: m.symbol, ...sizeLimit(ctx, m, null, this.cfg.limits) }] : [];
    });

  /** Figures for GET /risk. */
  budgets(vault: string, ctx: Context) {
    const l = this.cfg.limits,
      eq = effectiveEquity(ctx),
      reserved = reservedCost(ctx.account.openOrders, ctx.markets, l),
      v = this.vault(vault),
      sec = Math.floor(this.now() / 1000);
    const fees = this.db.fillsSince(vault, sec - 86400).reduce((t, f) => t + f.feeX18, 0n);
    const share = (bps: number): bigint => (eq * BigInt(Math.round(bps))) / 10_000n;
    return {
      executionCost24h: {
        usedX18: ctx.history.costUsed24hX18,
        reservedX18: reserved,
        limitX18: share(l.costBudget24hBps),
      },
      executionCost7d: {
        usedX18: ctx.history.costUsed7dX18,
        reservedX18: reserved,
        limitX18: share(l.costBudget7dBps),
      },
      executionCost30d: {
        usedX18: ctx.history.costUsed30dX18,
        reservedX18: reserved,
        limitX18: share(l.costBudget30dBps),
      },
      // Left out when there is no such limit, so that an old client does not read "null" as zero.
      ...(l.turnover24hX100 !== null && {
        turnover24h: {
          usedX18: ctx.history.turnover24hX18,
          limitX18: (eq * BigInt(l.turnover24hX100)) / 100n,
        },
      }),
      ...(l.maxDailyLossBps !== null && {
        dailyLossBps: { used: Math.round(ctx.history.dailyLossBps), limit: l.maxDailyLossBps },
      }),
      fundingPaid24h: { usedX18: ctx.history.fundingPaid24hX18, limitX18: share(l.maxFundingCostDayBps) },
      forcedUnwind24h: {
        usedX18: this.db.relayCostSince(vault, sec - 86400),
        limitX18: applyBps(pos(ctx.account.equityX18), l.unwindCostCap24hBps),
        widenedUntil:
          v.widenAt && this.now() < v.widenAt + 3600_000 ? Math.floor(v.widenAt / 1000) + 3600 : null,
      },
      drawdownBps: { used: Math.round(ctx.history.drawdownBps), limit: ctx.vault.maxDrawdownBps },
      /** Figures without a limit. */
      observed24h: {
        turnoverX18: ctx.history.turnover24hX18,
        feesX18: fees,
        lossBps: Math.round(ctx.history.dailyLossBps),
      },
    };
  }
}

const isTaker = (orderType: number): boolean => orderType === OrderType.IOC || orderType === OrderType.FOK;

/**
 * Share price at this very equity, or null when the figures cannot be compared: money is on its way between
 * the vault and Nado. `nav` counts the withdrawal fees that leavers still have to give back, so they belong
 * here as well, with the contract's limit: a tenth of what their shares are worth in equity and cash
 * (RedemptionQueue.feesOwed).
 */
export const livePrice = (s: VaultSnapshot, equityX18: bigint): bigint | null => {
  if (s.nav <= 0n || s.inFlight) return null;
  const nav = assetsToX18(s.nav),
    balances = max(equityX18, 0n) + assetsToX18(s.cash),
    tenth = (sharesToX18(s.queuedShares, s.sharePrice) * balances) / nav / 10n;
  return (s.sharePrice * (balances + min(assetsToX18(s.receivable), tenth))) / nav;
};

/**
 * What a share is worth to its holder. The contract's `sharePrice()` is equity over supply and does not take
 * off the performance fee that the next settlement will charge on everything above the high-water mark. Right
 * after a settlement both are the same, so nothing is taken off twice.
 */
export const netPrice = (s: Pick<VaultSnapshot, "highWaterMark" | "feeBps">, gross: bigint): bigint =>
  s.highWaterMark > 0n && gross > s.highWaterMark
    ? gross - ((gross - s.highWaterMark) * BigInt(s.feeBps)) / 10_000n
    : gross;

export const relayOrderId = (): string => toHex(randomBytes(32));
export const assetsToX18 = (a: bigint): bigint => a * USDT_TO_X18;

/**
 * Shares have 18 decimals; `sharePrice` is USDT0 units per 1e18 shares, scaled by 1e18. 1 USDT0 per share is
 * 1e24.
 */
export const sharesToX18 = (shares: bigint, sharePrice: bigint): bigint =>
  (shares * sharePrice * USDT_TO_X18) / (ONE * ONE);

export { OrderType };
