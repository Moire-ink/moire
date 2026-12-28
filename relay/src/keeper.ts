/**
 * The background loop: setup, reconciliation, margin for exits, epochs, stops. Each vault is isolated: one
 * failure never blocks another.
 */
import type { Chain, KeeperCall, VaultSnapshot } from "./chain.ts";
import { EARNED, type VaultRow } from "./db.ts";
import { heldRaise, noteRestarts } from "./fees.ts";
import type { Indexer } from "./indexer.ts";
import { AutoExits } from "./autoexit.ts";
import { GAS_TOO_HIGH, UnreadableVault, VAULT_ERRORS } from "./chain.ts";
import { Ledger } from "./ledger.ts";
import { errText, log } from "./log.ts";
import { SpotSales } from "./spot.ts";
import { ERR, inLane, NadoError } from "./nado/client.ts";
import { signAddOrderSigner, signerBytes32, subaccountOf } from "./nado/sign.ts";
import { bookMid, staleOrders } from "./risk/engine.ts";
import { sessionOpen } from "./risk/hours.ts";
import { leverageLimit } from "./risk/limits.ts";
import { OrderType, type Account, type Book, type Market } from "./risk/types.ts";
import {
  liquidationPenaltyBps,
  marginUsageBps,
  planSlices,
  reductionNeeded,
  tightBand,
} from "./risk/unwind.ts";
import {
  assetsToX18,
  livePrice,
  netPrice,
  relayOrderId,
  sharesToX18,
  type Context,
  type Service,
  type VaultCache,
} from "./service.ts";
import { abs, applyBps, fromNumber, max, min, mul, pos } from "./units.ts";

/**
 * Refusals of a settlement that end by themselves: too early, Nado's queue, Nado's clock behind, or a state
 * that has just changed.
 */
const NOT_YET: ReadonlySet<string> = new Set(["NotReady", "InFlight", "StalePrice", "WrongStatus"]);

/**
 * Any other refusal, seen once per half minute: told after this many, positions closed after that many.
 * Counted, not timed, so that an RPC outage adds nothing.
 */
const SETTLE_ALERT = 4,
  SETTLE_CLOSE = 20;

/**
 * An ordinary refusal is told when the settlement has been due for this long. An epoch ends 15 minutes after
 * its cutoff.
 */
const SETTLE_LATE_SEC = 3600,
  CUTOFF_SEC = 900;

/**
 * Refused settlements of one epoch. `closing`: positions are being closed, because a vault without any
 * settles without the reads that can fail.
 */
interface Failing {
  epoch: number;
  n: number;
  closing: boolean;
}

const ZERO = "0x0000000000000000000000000000000000000000";

/** Vaults checked side by side, and the time for what all of them share. */
const WORKERS = 5,
  SHARED_MS = 20_000;

/** A gap between position and fills may be ordinary lag for this long. */
const UNCONFIRMED_MS = 15_000;

const SWEEP = 10,
  FUNDING_MS = 600_000;

/** One admin action lets a forced unwind go wide for this long. */
const WIDEN_MS = 3_600_000;
const FEE_ALERT_BPS = 100n;
/** An announced fee raise needs one or two settlements. After this many in vain it is tried once a day. */
const RAISE_SETTLES = 4;

/**
 * While a raise is announced: the last settlement falls into the last minutes before it, so that the epoch it
 * opens closes after the date; none in the time before that.
 */
const RAISE_LAST_SEC = 840,
  RAISE_QUIET_SEC = 3600;

/** A new high counts from here on, and not more often than this: at most six a day. */
const RAISE_HIGH_BPS = 50,
  RAISE_HIGH_EVERY_SEC = 4 * 3600;

/** Outside trading hours their oracle is a thin median of other crypto venues. */
const REAL_WORLD: ReadonlySet<string> = new Set(["us_equity", "commodity", "fx"]);

/** Rejects after `ms`; the work itself is not stopped. */
const within = async <T>(p: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, no) => {
        timer = setTimeout(
          () => no(new Error(`${what} took longer than ${Math.round(ms / 1000)} s; going on without it`)),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Copied from TraderVault.sol, where MIN_CASH, FEE_RESERVE and MIN_MOVE are private constants: nothing on
 * chain exposes them, so they must be changed here together with the contract. Too low a figure would leave
 * an exit short. Too high a one closes positions that could have stayed: a few dollars, times the leverage,
 * and never less than Nado's smallest order, can be all of a small vault's position.
 */
/**
 * The cash the vault keeps for Nado fees when it pays leavers (MIN_CASH), and what it refills itself to with
 * a withdrawal (FEE_RESERVE).
 */
const CASH_KEPT = 10_000_000n,
  CASH_REFILL = 12_000_000n;

/**
 * What the vault will ask Nado for to pay `shares`, in USD: `want` of TraderVault._withdraw(), as it is right
 * after a settlement. That pays from the cash first, down to CASH_KEPT; the rest is asked for with 1% on top,
 * and the cash is refilled. Never below the contract's figure, rounding included. It is above it by the fees
 * the oldest batch still owes (they come off its payment, at most a tenth), and by the deposits of the round,
 * which are not in `cash` before the settlement and pay leavers too.
 */
export function askedOfNado(shares: bigint, snap: Pick<VaultSnapshot, "sharePrice" | "cash">): bigint {
  const unit = assetsToX18(1n),
    value = (sharesToX18(shares, snap.sharePrice) + unit - 1n) / unit,
    short = value - max(snap.cash - CASH_KEPT, 0n);
  return short > 0n ? assetsToX18((short * 101n + 99n) / 100n + CASH_REFILL - min(snap.cash, CASH_KEPT)) : 0n;
}

/**
 * A withdrawal that arrived leaves at least this much on top of what is owed: the vault asks for 1% and its
 * reserve besides.
 */
const ARRIVED_EXTRA = 4_000_000n;
/** The vault asks Nado for less than this only when an exit is a day late. */
const MIN_MOVE = 10_000_000n;
const DAY_MS = 86_400_000;

/**
 * A withdrawal the vault has sent. Nado's exchange takes the money within seconds, the chain follows with one
 * of the next batches, up to 40 minutes later. In between it is neither in the account nor in the vault, so
 * it must not be counted as owed as well.
 */
interface Flight {
  /** First seen, ms. */
  since: number;
  /** Which withdrawal, and what the exchange has taken for it, units of USDT0; null: not seen there yet. */
  key: string | null;
  taken: bigint | null;
  lookedMs: number;
  /** The exchange has had its time and has not taken it: it was dropped, or this is no withdrawal. */
  dropped: boolean;
}

/**
 * The exchange has this long to take it; and nobody waits longer than the second for an index or a node that
 * is behind: about as long as a flight can last.
 */
const TAKE_MS = 120_000,
  UNKNOWN_MS = 2_700_000;

/**
 * Margin that exits lack must be lacking for this long before anything is closed for it. The figures come
 * from the chain and from two answers of Nado, and around a settlement they do not describe the same moment:
 * money that has already left would otherwise be raised a second time by closing positions.
 */
const SHORT_MS = 15_000,
  FRESH_MS = 60_000;

/**
 * Passes in a row that failed as a whole, and for how long: then the process gives up, and whoever supervises
 * it starts it anew.
 */
const GIVE_UP = 10,
  GIVE_UP_MS = 60_000,
  DISK_EVERY_MS = 60_000;

/** Each repeated withdrawal costs leavers 1 USDT0. */
const RETRY_EVERY_MS = 600_000;

/**
 * How the unpaid, settled redemptions of a vault stand:
 * `none` nothing unpaid; `in_flight` Nado is working on it; `arrived` the cash is here and the next settle
 * pays; `no_fee_cash` the money did not arrive and the vault cannot pay Nado's fee to ask again; `retry_wait`
 * it did not arrive and the contract refuses another try for now; `retry_ready` a retry is possible now;
 * `blocked` the contract refuses for `reason`, e.g. margin is in use.
 */
export type ExitState =
  | "none"
  | "in_flight"
  | "arrived"
  | "no_fee_cash"
  | "retry_wait"
  | "retry_ready"
  | "blocked";

export interface ExitFunding {
  state: ExitState;
  reason: string | null;
  unpaidShares: bigint;
  since: number | null;
}

const FAILED: ReadonlySet<ExitState> = new Set(["no_fee_cash", "retry_wait", "retry_ready"]);

/**
 * Forced reduction of one market. `step`: how far the band has widened; `misses`: slices since then that
 * found nobody; `digest`: the slice not decided yet, sent when the position was `before`.
 */
interface Unwind {
  step: number;
  misses: number;
  since: number;
  sentMs: number;
  digest: string | null;
  before: bigint;
  counts: boolean;
}

interface Memo {
  exit: ExitFunding;
  slowAt: number;
  /** Where the next look at all markets goes on. */
  sweepAt?: number;
  fundingAt?: number;
  fundingFor?: number[];
  unwind: Map<number, Unwind>;
  capped: boolean;
  /**
   * Tight band of this unwind, set by the position it began with: if it grew back as leverage falls, closing
   * everything would cost more than the 24h cap.
   */
  tight: number;
  /** Fills of our own slices as the position shows them, before the archive does. */
  filled: Map<string, bigint>;
  gapSince: number | null;
  unconfirmed: boolean;
  failedWithdrawal: boolean;
  holdSince: number | null;
  /** Since when margin is missing for exits. */
  shortSince: number | null;
  signerAt: number;
  exposed: boolean;
  backoff: Map<string, number>;
  failing: Failing | null;
  flight: Flight | null;
  /** The last withdrawal known to have arrived. */
  landed: string | null;
  /** Our own last call that may have sent a withdrawal, and the epoch it was made in. */
  called: {
    epoch: number;
    ms: number;
  } | null;
}

export class Keeper {
  lastTickMs = 0;
  lastError: string | null = null;
  private readonly memo = new Map<string, Memo>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private busy: Promise<void> | null = null;
  private readonly passes = new Map<string, number>();
  private readonly s: Service;
  private readonly chain: Chain;
  private readonly indexer: Pick<Indexer, "sync">;
  private readonly ledger: Ledger;
  readonly autoExits: AutoExits;
  private readonly spot: SpotSales;

  constructor(s: Service, indexer: Pick<Indexer, "sync">) {
    this.s = s;
    this.chain = s.chain;
    this.indexer = indexer;
    this.ledger = new Ledger(s.db);
    this.autoExits = new AutoExits(s, this.ledger);
    this.spot = new SpotSales(s);
  }

  private now = (): number => this.s.now();

  state = (v: string): Memo => {
    let m = this.memo.get(v);
    if (!m)
      this.memo.set(
        v,
        (m = {
          exit: { state: "none", reason: null, unpaidShares: 0n, since: null },
          slowAt: 0,
          unwind: new Map(),
          capped: false,
          tight: Infinity,
          filled: new Map(),
          gapSince: null,
          unconfirmed: false,
          failedWithdrawal: false,
          holdSince: null,
          shortSince: null,
          signerAt: 0,
          exposed: false,
          backoff: new Map(),
          failing: JSON.parse(this.s.db.kv(`settle_failing:${v}`) ?? "null") as Failing | null,
          flight: null,
          landed: this.s.db.kv(`landed:${v}`) ?? null,
          called: null,
        }),
      );
    return m;
  };

  /**
   * `giveUp`: called once when pass after pass has failed. Orders in flight are on disk before they are sent,
   * so a new process finds out what became of them.
   */
  start(giveUp?: (why: string) => void): void {
    const loop = async (): Promise<void> => {
      if (this.stopped) return;
      this.busy = this.tick();
      await this.busy;
      if (this.stopped) return;
      if (giveUp && this.s.keeperFailures >= GIVE_UP && Date.now() - this.failingSince >= GIVE_UP_MS) {
        giveUp(this.lastError ?? "unknown");
        giveUp = undefined;
      }
      this.timer = setTimeout(() => void loop(), this.s.cfg.keeperIntervalMs);
    };
    void loop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.busy;
    // stragglers still use the database
    for (let i = 0; i < 100 && this.passes.size; i++) await new Promise((r) => setTimeout(r, 100));
  }

  private failingSince = 0;
  private diskAt = -Infinity;

  /**
   * Never throws. A pass that could not even note that it is over counts as failed: what it learned about
   * orders and budgets was not stored either.
   */
  tick = async (): Promise<void> => {
    try {
      await inLane("keeper", () => this.pass());
      this.s.keeperFailures = 0;
    } catch (e) {
      if (!this.s.keeperFailures++) this.failingSince = Date.now();
      this.lastError = `pass failed: ${errText(e)}`;
      log.error("keeper: pass failed", { inARow: this.s.keeperFailures, error: errText(e) });
    }
  };

  private async pass(): Promise<void> {
    let failed: string | null = null;
    try {
      await within(this.indexer.sync(), SHARED_MS, "the indexer");
    } catch (e) {
      failed = `indexer: ${errText(e)}`;
    }
    // An archive that hangs would cost every pass its timeout; it is asked again every few seconds.
    if (this.s.archiveSkip()) failed = "prices: Nado's archive does not answer";
    else
      try {
        const products = [
          ...new Set(
            this.s.db.vaults().flatMap((v) => {
              const s = this.s.cache.get(v.address)?.snapshot;
              return !s ? [] : s.allMarkets ? this.s.busyMarkets(v.address) : s.allowedProducts;
            }),
          ),
        ];
        if (products.length)
          for (const [id, m] of await within(this.s.market.markets(products), SHARED_MS, "prices"))
            if (m.oracleTimeMs) this.s.db.addPrice(id, m.oracleTimeMs, m.oracleX18);
      } catch (e) {
        failed = `prices: ${errText(e)}`;
        this.s.archiveFailed();
      }
    // Vaults with money at stake first. Workers instead of fixed groups: a slow vault holds up its own
    // worker, and that one not for long.
    const vaults = this.s.db.vaults().filter((v) => v.status !== "Closed"),
      line = vaults.filter((v) => this.due(v)).sort((a, b) => +this.urgent(b) - +this.urgent(a));
    const worker = async (): Promise<void> => {
      for (let v = line.shift(); v; v = line.shift()) failed = (await this.visit(v)) ?? failed;
    };
    await Promise.all(Array.from({ length: WORKERS }, worker));
    // Last, and limited in time: settling and stops of every vault come before anybody's personal exit.
    try {
      await this.autoExits.run(vaults);
    } catch (e) {
      failed = `automatic exits: ${errText(e)}`;
    }
    if (this.now() - this.diskAt >= DISK_EVERY_MS) {
      this.diskAt = this.now();
      const d = this.s.disk();
      if (d?.low)
        this.s.db.alert(
          this.sec(),
          null,
          "DISK_LOW",
          "The disk with the relay's database is almost full. When it is, trading and settlements stop",
        );
    }
    const now = this.now();
    this.s.db.setKv("last_tick", String(Math.floor(now / 1000)));
    this.lastError = failed;
    this.lastTickMs = now;
    try {
      this.s.db.prune(now);
    } catch (e) {
      log.warn("keeper: old rows could not be deleted", { error: errText(e) });
    }
  }

  /**
   * One vault, for a limited time. Never throws; returns what went wrong. A pass that takes longer goes on by
   * itself, and no second one is started beside it.
   */
  private async visit(v: VaultRow): Promise<string | null> {
    const note = (t: string): string => {
      try {
        this.s.db.patchVault(v.address, { last_error: t });
      } catch {
        /* the log has it */
      }
      log.error("keeper: vault failed", { vault: v.address, error: t });
      return `${v.address}: ${t}`;
    };
    const since = this.passes.get(v.address);
    if (since !== undefined)
      return note(`an earlier check has been running for ${Math.round((Date.now() - since) / 1000)} s`);
    if (this.urgent(v)) await this.s.nado.budget.room(5000);
    else if (!this.s.nado.budget.hasRoom()) return null; // nothing at stake: next time
    this.passes.set(v.address, Date.now());
    const p = this.vault(v)
      .then(() => {
        if (v.lastError) this.s.db.patchVault(v.address, { last_error: null });
      })
      .finally(() => {
        this.passes.delete(v.address);
      });
    try {
      await within(p, this.s.cfg.keeperVaultTimeoutMs, "this vault");
      return null;
    } catch (e) {
      return note(errText(e).slice(0, 300));
    }
  }

  /** Vaults with nothing at stake are looked at every 30 seconds, the rest every tick. */
  private due(v: VaultRow): boolean {
    const m = this.state(v.address),
      c = this.s.cache.get(v.address);
    if (
      !c ||
      v.status !== "Active" ||
      c.snapshot.pendingRedeemShares > 0n ||
      m.exposed ||
      c.snapshot.pendingDepositAssets > 0n ||
      this.s.db.liveOrders(v.address).length
    )
      return true;
    return this.now() - c.checkedMs > 30_000;
  }

  private urgent(v: VaultRow): boolean {
    const c = this.s.cache.get(v.address);
    return (
      v.status === "Closing" ||
      v.unwind ||
      this.state(v.address).exposed ||
      (c?.snapshot.pendingRedeemShares ?? 0n) > 0n ||
      this.s.db.liveOrders(v.address).length > 0
    );
  }

  /** One pass over one vault. Public for tests. */
  async vault(row: VaultRow): Promise<void> {
    const { snap, blind } = await this.look(row);
    if (snap.tradingKey !== row.tradingKey || snap.trader !== row.trader)
      throw new Error("on-chain vault config does not match the registered keys");
    if (snap.status !== row.status) this.s.db.patchVault(row.address, { status: snap.status });
    const m = this.state(row.address);
    // Settled after all, or nobody waits any more.
    if (
      m.failing &&
      (snap.currentEpoch !== m.failing.epoch ||
        (snap.pendingRedeemShares === 0n && snap.pendingDepositAssets === 0n && snap.status !== "Closing"))
    )
      this.setFailing(row, m, null);
    await this.refreshCache(row, snap, m, blind);
    if (snap.status === "Closed") return;
    if (snap.status === "Setup") return this.setup(row, snap);
    if (row.setupStep !== "done")
      this.s.db.patchVault(row.address, { setup_step: "done", setup_detail: null });
    const started = this.now(),
      ctx = await this.s.lock(row.address, () => this.orders(row, m, blind));
    this.s.lookedAfter.set(row.address, started);
    await this.epochs(row, snap, ctx, m);
  }

  /**
   * The vault's state. When the chain answers but the vault's value cannot be computed, the last known value
   * stands in, so that exits go on: nothing may be opened then.
   */
  private async look(row: VaultRow): Promise<{ snap: VaultSnapshot; blind: boolean }> {
    try {
      return { snap: await this.chain.snapshot(row.address), blind: false };
    } catch (e) {
      if (!(e instanceof UnreadableVault)) throw e;
      const old = this.s.cache.get(row.address)?.snapshot,
        price = old?.sharePrice ?? this.s.db.equitySince(row.address, 0).at(-1)?.sharePrice;
      this.s.db.alert(
        this.sec(),
        row.address,
        "VAULT_UNREADABLE",
        "The vault's value cannot be computed on chain. Trading is limited to closing until it can be",
      );
      if (price === undefined) throw e;
      return {
        snap: { ...e.known, sharePrice: price, nav: old?.nav ?? 0n, cap: old?.cap ?? 0n, remaining: 0n },
        blind: true,
      };
    }
  }

  private setFailing(v: VaultRow, m: Memo, f: Failing | null): void {
    m.failing = f;
    this.s.db.setKv(`settle_failing:${v.address}`, f && JSON.stringify(f));
  }

  /**
   * A settlement was refused, by the contract and not by a missing connection. While it fails, the contract
   * does not start the clocks that protect exits, so waiting is no option.
   */
  private async settleRefused(v: VaultRow, snap: VaultSnapshot, m: Memo, why: string): Promise<void> {
    const tell = (text: string): void => {
      if (this.s.db.alert(this.sec(), v.address, "SETTLE_FAILING", text))
        log.error("a vault cannot be settled", { vault: v.address, why, refusals: m.failing?.n });
    };
    if (NOT_YET.has(why)) {
      if (this.sec() > snap.cutoffSec + CUTOFF_SEC + SETTLE_LATE_SEC)
        tell(`The settlement has been due for more than an hour and is still refused: ${why}`);
      return;
    }
    const f = m.failing ?? { epoch: snap.currentEpoch, n: 0, closing: false },
      exits = snap.pendingRedeemShares > 0n || snap.queuedShares > 0n;
    this.setFailing(v, m, { ...f, n: f.n + 1 });
    if (f.n + 1 >= SETTLE_ALERT)
      tell(
        `Settlements are refused: ${why.slice(0, 200)}. ${exits ? "Exits are waiting. If it goes on, the vault's positions are closed, as a vault without positions can be settled more easily" : "Deposits are waiting"}`,
      );
    if (f.closing || !exits || f.n + 1 < SETTLE_CLOSE) return;
    // Closing costs money, so one RPC's word is not enough.
    try {
      if (!(await this.chain.refused(v.address, { fn: "settle" }))) return;
    } catch (e) {
      log.warn("a refused settlement could not be confirmed", {
        vault: v.address,
        error: errText(e).slice(0, 300),
      });
      return;
    }
    this.setFailing(v, m, { ...f, n: f.n + 1, closing: true });
    tell("Settlements are still refused while exits wait: the vault's positions are being closed now");
  }

  private async refreshCache(v: VaultRow, snap: VaultSnapshot, m: Memo, blind: boolean): Promise<void> {
    const sub = subaccountOf(v.address);
    if (snap.subaccount.toLowerCase() !== sub) throw new Error("vault uses an unexpected subaccount");
    const old = this.s.cache.get(v.address);
    let hasIsolated = old?.hasIsolated ?? false,
      unexpectedSigner = old?.unexpectedSigner ?? false;
    if (snap.status !== "Setup" && this.now() - m.signerAt > 30_000) {
      const [iso, linked, signers] = await Promise.all([
        this.s.nado.hasIsolated(sub),
        this.s.nado.linkedSigner(sub),
        this.s.nado.orderSigners(sub),
      ]);
      hasIsolated = iso;
      // Also true while the guardian's emergency signer is active: the relay must not trade against it.
      unexpectedSigner = linked !== ZERO || signers.some((s) => s !== v.tradingKey);
      if (unexpectedSigner)
        this.s.db.alert(
          this.sec(),
          v.address,
          "UNEXPECTED_SIGNER",
          `linked ${linked}, order signers ${signers.join(" ")}`,
        );
      m.signerAt = this.now();
    }
    await this.exitFunding(v, snap, m);
    const way = await this.onItsWay(v, snap, m),
      funded = { sharePrice: snap.sharePrice, cash: snap.cash + way.taken };
    const requestedX18 = askedOfNado(snap.pendingRedeemShares, funded);
    // Only what nobody can take back any more may cost the vault trades. Requests for the next epoch are
    // pending too, but can still be cancelled.
    const byEpoch = this.ledger.redemptions(v.address, snap.currentEpoch);
    // Judged by the time of the last indexed block: a cancel from just before the cutoff must have been seen
    // first.
    const locked = byEpoch && this.indexedTo() >= snap.cutoffSec ? byEpoch.open : 0n;
    const final = min(max(byEpoch?.queued ?? 0n, snap.queuedShares) + locked, snap.pendingRedeemShares);
    const owedX18 = snap.status === "Closing" ? requestedX18 : askedOfNado(final, funded);
    const c: VaultCache = {
      snapshot: snap,
      owedX18,
      requestedX18,
      sending: way.sending,
      hasIsolated,
      unexpectedSigner,
      checkedMs: this.now(),
      fillsUnconfirmed: m.unconfirmed,
      settleFailing: blind || !!m.failing?.closing,
    };
    this.s.cache.set(v.address, c);
  }

  private sec = (): number => Math.floor(this.now() / 1000);
  private indexedTo = (): number => Number(this.s.db.kv("indexed_time") ?? 0);

  /**
   * `taken`: what the exchange has already taken from the account for a withdrawal that the chain does not
   * show yet; as good as cash of the vault. `sending`: a withdrawal is under way, and whether the exchange
   * has taken it is not known yet. Nothing is closed for exits meanwhile: the account may be without the
   * money already, and to look for it there once more would cost the trader a position for nothing.
   */
  private async onItsWay(
    v: VaultRow,
    snap: VaultSnapshot,
    m: Memo,
  ): Promise<{ taken: bigint; sending: boolean }> {
    const last = (name: string) => this.s.db.events({ vault: v.address, names: [name], limit: 1 })[0],
      sent = last("WithdrawalSubmitted"),
      settled = last("EpochSettled"),
      key = sent ? `${sent.block}:${sent.logIndex}` : null,
      now = this.now();
    if (!snap.inFlight) {
      // The snapshot may be from before the withdrawal: the index or our own call knows of a later one. Then
      // nothing has arrived yet.
      const behind =
        (settled !== undefined &&
          (settled.epoch ?? 0) >= snap.currentEpoch &&
          settled.time * 1000 > now - UNKNOWN_MS) ||
        (m.called !== null && m.called.epoch >= snap.currentEpoch && now - m.called.ms < TAKE_MS);
      const sending = behind || (sent !== undefined && key !== m.landed && sent.time * 1000 > now - FRESH_MS);
      if (key && !sending && m.landed !== key) {
        m.landed = key;
        this.s.db.setKv(`landed:${v.address}`, key);
      }
      m.flight = null;
      return { taken: 0n, sending };
    }
    const f = (m.flight ??= { since: now, key: null, taken: null, lookedMs: 0, dropped: false });
    if (!sent || key === m.landed || sent.block < (settled?.block ?? 0))
      return {
        taken: 0n,
        sending: this.indexedTo() * 1000 <= f.since + 10_000 && now - f.since < UNKNOWN_MS,
      };
    if (f.key !== key) Object.assign(f, { key, taken: null, lookedMs: 0, dropped: false });
    if (f.taken !== null) return { taken: f.taken, sending: false };
    if (this.s.archiveSkip() || now - f.lookedMs < (now - f.since < TAKE_MS ? 0 : 20_000))
      return { taken: 0n, sending: !f.dropped };
    f.lookedMs = now;
    try {
      const assets = BigInt((sent.args as { assets: string }).assets),
        hit = (await this.s.nado.withdrawals(subaccountOf(v.address), 5)).some(
          (w) => w.timeSec >= sent.time - 5 && abs(w.amountX18 - assetsToX18(assets)) < assetsToX18(1n),
        );
      if (hit) {
        f.taken = assets;
        log.info("Nado has taken the withdrawal", {
          vault: v.address,
          assets: String(assets),
          afterMs: now - f.since,
        });
        this.s.live?.sent(v.address); // an account read before that still has the money
        return { taken: assets, sending: false };
      }
      const due = sent.time * 1000 + TAKE_MS;
      f.dropped = now > due && ((await this.s.nado.indexedTo()) ?? 0) > due;
    } catch (e) {
      log.warn("could not see whether Nado has taken a withdrawal", {
        vault: v.address,
        error: errText(e).slice(0, 200),
      });
    }
    return { taken: 0n, sending: !f.dropped };
  }

  /**
   * Settled redemptions stay unpaid until a later settle finds the cash, so nothing is lost when Nado drops a
   * withdrawal, but somebody must ask again.
   */
  private async exitFunding(v: VaultRow, snap: VaultSnapshot, m: Memo): Promise<void> {
    let state: ExitState,
      reason: string | null = null;
    try {
      if ((snap.status !== "Active" && snap.status !== "Closing") || snap.queuedShares === 0n) state = "none";
      else if (snap.inFlight) state = "in_flight";
      else {
        const [{ fee }, why] = await Promise.all([
          this.chain.feeFunds(v.address),
          this.chain.simulate(v.address, { fn: "retryWithdrawal" }),
        ]);
        const arrived =
          assetsToX18(snap.cash) >=
          sharesToX18(snap.queuedShares, snap.sharePrice) + assetsToX18(ARRIVED_EXTRA);
        reason = why;
        state =
          snap.cash < fee
            ? "no_fee_cash"
            : why === null
              ? "retry_ready"
              : arrived
                ? "arrived"
                : why === "NotReady"
                  ? "retry_wait"
                  : "blocked";
      }
    } catch (e) {
      log.warn("could not check unpaid redemptions; keeping the last answer", {
        vault: v.address,
        error: errText(e).slice(0, 300),
      });
      return;
    }
    m.exit = {
      state,
      reason,
      unpaidShares: snap.queuedShares,
      since: state === m.exit.state ? m.exit.since : state === "none" ? null : this.sec(),
    };
    m.failedWithdrawal = FAILED.has(state);
    if (state === "no_fee_cash")
      this.s.db.alert(
        this.sec(),
        v.address,
        "WITHDRAWAL_NO_FEE_CASH",
        "Redemptions are unpaid, nothing is on its way from Nado, and the vault has no cash for Nado's fee to ask again",
      );
    else if (m.failedWithdrawal)
      this.s.db.alert(
        this.sec(),
        v.address,
        "WITHDRAWAL_FAILED",
        "Redemptions are unpaid and nothing is on its way from Nado; the relay asks again as soon as the contract allows it",
      );
  }

  // ------------------------------------------------------------------ setup

  private async setup(v: VaultRow, snap: VaultSnapshot): Promise<void> {
    const step = (setup_step: string, setup_detail: string | null = null) =>
      this.s.db.patchVault(v.address, { setup_step, setup_detail });
    const sub = snap.subaccount,
      endpoint = await this.s.nadoEndpoint();
    const [info, linked, signers, onchain] = await Promise.all([
      this.s.nado.subaccount(sub),
      this.s.nado.linkedSigner(sub),
      this.s.nado.orderSigners(sub),
      this.chain.isOrderSigner(endpoint, sub, v.tradingKey),
    ]);
    if (signers.some((s) => s !== v.tradingKey))
      return step("error", "an unknown order signer is registered; this vault must not be used");
    if (linked !== ZERO && linked !== v.setupKey)
      return step("error", "an unknown linked signer is registered; this vault must not be used");
    if (!info.exists) return step("awaiting_deposit", "Nado has not credited the first deposit yet");
    if (!signers.includes(v.tradingKey)) {
      if (linked !== v.setupKey) return step("awaiting_link", "Nado has not linked the setup key yet");
      if (this.s.cfg.dryRun) return step("adding_signer", "dry run: AddOrderSigner is not sent");
      const m = this.state(v.address),
        key = "addOrderSigner";
      if ((m.backoff.get(key) ?? 0) > this.now()) return;
      m.backoff.set(key, this.now() + 60_000); // Nado allows 50 of these per week
      step("adding_signer");
      const { chainId, factory } = this.s.cfg;
      const tx = {
        sender: sub,
        signer: signerBytes32(v.tradingKey),
        nonce: await this.s.nado.txNonce(v.address),
      };
      try {
        await this.s.nado.addOrderSigner(
          tx,
          await signAddOrderSigner(
            this.s.keys.setup(chainId, factory, v.trader, v.keyIndex),
            chainId,
            endpoint,
            tx,
          ),
        );
      } catch (e) {
        if (!(e instanceof NadoError && e.code === ERR.SIGNER_EXISTS)) {
          step("adding_signer", errText(e).slice(0, 200));
          throw e;
        }
      }
      return;
    }
    if (!onchain) return step("awaiting_signer", "waiting for Nado to write the signer on chain");
    if (snap.inFlight) return step("unlinking", "waiting for Nado's queue");
    // The contract cannot read the linked signer either; Nado's own state tells whether the unlink has run.
    if (linked !== ZERO) {
      step("unlinking");
      await this.call(v, { fn: "finishSetup" });
      return;
    }
    step("activating");
    await this.call(v, { fn: "activate" });
  }

  // ------------------------------------------------------------------ orders and margin (vault lock held)

  private async orders(v: VaultRow, m: Memo, blind: boolean): Promise<Context> {
    const { s } = this;
    // 1. What the archive knows. When it is down the gateway still allows to cancel, reduce and settle; only
    // new risk has to wait.
    let archive = !s.archiveSkip(),
      indexedMs: number | null = null;
    if (archive)
      try {
        if (s.db.liveOrders(v.address).length) indexedMs = await s.indexedTo();
        await s.ingestFills(v);
      } catch (e) {
        archive = false;
        s.archiveFailed();
        log.warn("keeper: Nado's archive failed", { vault: v.address, error: errText(e).slice(0, 300) });
      }

    // 2. The account. Every allowed market is swept once a minute, to notice orders that are not ours. With
    // all of Nado's markets ten at a time, as each costs quota; trades in any market are noticed at once by
    // step 1.
    const slow = this.now() - m.slowAt > 60_000,
      snap = s.cache.get(v.address)!.snapshot,
      sweep = !slow
        ? []
        : snap.allMarkets
          ? this.nextMarkets(m, s.marketsOf(v.address))
          : snap.allowedProducts;
    let ctx: Context | undefined;
    if (archive)
      try {
        ctx = await s.context(v, sweep);
        s.archiveOk();
      } catch (e) {
        archive = false;
        s.archiveFailed();
        log.warn("keeper: prices could not be confirmed", {
          vault: v.address,
          error: errText(e).slice(0, 300),
        });
      }
    ctx ??= await s.context(v, sweep, true);
    if (!archive && s.archiveDown())
      s.db.alert(
        this.sec(),
        v.address,
        "ARCHIVE_DOWN",
        "Nado's archive does not answer: resting orders are pulled, positions are only reduced",
      );
    const live = s.db.liveOrders(v.address),
      liveDigests = new Set(live.map((o) => o.digest as string));
    const foreign = ctx.account.openOrders.filter((o) => !liveDigests.has(o.digest) && !s.db.order(o.digest));
    if (foreign.length) {
      s.db.patchVault(v.address, { foreign_flag: 1 });
      s.db.alert(
        this.sec(),
        v.address,
        "NOT_TRADED_FROM_RELAY",
        `${foreign.length} open orders on Nado were not placed by this relay`,
      );
      if (!s.cfg.dryRun) await s.cancelAll(v);
    }
    if (slow) m.slowAt = this.now();
    m.exposed = ctx.account.positions.length > 0;
    for (const d of m.filled.keys()) if (!liveDigests.has(d)) m.filled.delete(d);

    // 3. Does it all add up? A trade shows on the gateway a few seconds before the archive has it, so only a
    // lasting gap counts.
    if (archive) {
      const gaps = s.positionGaps(v, ctx.account),
        products = [...new Set([...ctx.account.openOrders, ...live].map((o) => o.productId))];
      m.gapSince = gaps.size ? (m.gapSince ?? this.now()) : null;
      const late = await s.reconcile(
        v,
        live.length ? await s.nado.openOrders(subaccountOf(v.address), products) : [],
        indexedMs,
        gaps,
      );
      const was = m.unconfirmed;
      m.unconfirmed = late || (m.gapSince !== null && this.now() - m.gapSince >= UNCONFIRMED_MS);
      if (m.unconfirmed && !was)
        s.db.alert(
          this.sec(),
          v.address,
          "FILLS_UNCONFIRMED",
          "The position on Nado is not explained by the fills it reports; if this stays, compare them and use resume_vault",
        );
      s.cache.get(v.address)!.fillsUnconfirmed = m.unconfirmed;
      s.watchSize(v, ctx);
      try {
        await s.detect(v, ctx.account.equityX18);
      } catch (e) {
        log.warn("keeper: counterparties could not be checked", {
          vault: v.address,
          error: errText(e).slice(0, 300),
        });
      }
    }
    if (!blind) this.recordEquity(v, ctx);
    this.accrueFunding(v, ctx);
    if (archive)
      try {
        await this.fundingBooked(v, ctx, m);
      } catch (e) {
        log.warn("keeper: funding could not be read", { vault: v.address, error: errText(e).slice(0, 200) });
      }
    ctx = s.withLocal(v.address, ctx);
    s.seen.set(v.address, ctx);

    const mode = s.mode(ctx);
    if (mode.mode !== "normal")
      for (const r of mode.reasons) s.db.alert(this.sec(), v.address, r.code, r.message);
    const books = new Map<number, Book>();
    await Promise.all(
      [...new Set([...ctx.account.positions, ...ctx.account.openOrders].map((x) => x.productId))].map(
        async (id) => {
          try {
            books.set(id, await s.market.book(id));
          } catch (e) {
            log.warn("keeper: no order book", {
              vault: v.address,
              productId: id,
              error: errText(e).slice(0, 300),
            });
            return;
          }
          const market = ctx!.markets.get(id);
          if (market && this.confirmed(market))
            s.db.addPrice(id, this.now(), market.oracleX18, bookMid(books.get(id)!));
        },
      ),
    );
    const pull = staleOrders(ctx, books, s.cfg.limits, archive).filter((x) => liveDigests.has(x.digest));
    if (pull.length) {
      log.info("pulling orders", { vault: v.address, orders: pull });
      for (const x of pull) s.standing?.pulled(x.digest, x.why);
      await s.cancel(
        v,
        pull.map((x) => x.digest as `0x${string}`),
      );
    }
    await this.reduce(v, ctx, books, m);
    if (archive) await this.spot.run(v, ctx);
    return ctx;
  }

  private nextMarkets(m: { sweepAt?: number }, list: number[]): number[] {
    const all = [...list].sort((a, b) => a - b),
      from = (m.sweepAt ?? 0) < all.length ? (m.sweepAt ?? 0) : 0;
    m.sweepAt = from + SWEEP;
    return all.slice(from, from + SWEEP);
  }

  /**
   * What Nado has booked as funding, for the figures shown with a position. The risk rules use an estimate of
   * their own, which does not wait for the hour.
   */
  private async fundingBooked(
    v: VaultRow,
    ctx: Context,
    m: { fundingAt?: number; fundingFor?: number[] },
  ): Promise<void> {
    const now = this.now(),
      ids = [...new Set([...ctx.account.positions.map((p) => p.productId), ...(m.fundingFor ?? [])])];
    if (!ids.length || now - (m.fundingAt ?? -Infinity) < FUNDING_MS) return;
    m.fundingAt = now;
    m.fundingFor = ctx.account.positions.map((p) => p.productId);
    for (let page = 0, top: bigint | undefined; page < 10; page++) {
      const list = await this.s.nado.fundingPayments(subaccountOf(v.address), ids, 100, top);
      const fresh = list.filter((p) =>
        this.s.db.addFundingPaid(v.address, p.productId, Number(p.idx), p.time, p.amountX18),
      ).length;
      if (list.length < 100 || !fresh) return;
      top = list.at(-1)!.idx + 1n; // payments of several markets can share one number
    }
  }

  private confirmed = (m: Market): boolean => this.now() - m.oracleTimeMs <= this.s.cfg.limits.maxOracleAgeMs;

  private recordEquity(v: VaultRow, ctx: Context): void {
    const t = this.sec() - (this.sec() % 60),
      snap = this.s.cache.get(v.address)!.snapshot;
    // Between on-chain batches live equity is ahead of NAV. NAV also counts cash in the vault. Only usable
    // when no money is moving.
    const live = livePrice(snap, ctx.account.equityX18),
      perf = live === null ? snap.sharePrice : min(live, (snap.sharePrice * 11n) / 10n);
    if (snap.sharePrice > 0n)
      this.s.db.addEquity(v.address, t, ctx.account.equityX18, snap.sharePrice, perf, netPrice(snap, perf));
    const fees = this.s.db.fillsSince(v.address, this.sec() - 86400).reduce((x, f) => x + f.feeX18, 0n);
    if (fees * 10_000n >= ctx.account.equityX18 * FEE_ALERT_BPS && fees > 0n)
      this.s.db.alert(
        this.sec(),
        v.address,
        "FEES_HIGH",
        `Trading fees within 24h have passed ${FEE_ALERT_BPS / 100n}% of equity`,
      );
  }

  /**
   * Funding is paid as long as a position is held, not only when it is opened. An estimate from the current
   * rate, once a minute.
   */
  private accrueFunding(v: VaultRow, ctx: Context): void {
    const now = this.now(),
      last = this.s.vault(v.address).fundingMs;
    if (now - last < 60_000) return;
    this.s.db.tx(() => {
      this.s.db.patchVault(v.address, { funding_ms: now });
      if (last)
        for (const p of ctx.account.positions) {
          const m = ctx.markets.get(p.productId),
            pays = m ? (p.amountX18 > 0n ? m.fundingRate24h : -m.fundingRate24h) : 0;
          if (m && pays)
            this.s.db.addFunding(
              v.address,
              pays > 0 ? p.productId : EARNED,
              this.sec(),
              (mul(mul(abs(p.amountX18), m.oracleX18), fromNumber(pays)) *
                BigInt(min(BigInt(now - last), BigInt(DAY_MS)))) /
                BigInt(DAY_MS),
            );
        }
    });
  }

  /**
   * Closes what must be closed. Such a sale has to find a fair price in whatever market there is, so the band
   * widens only after slices were really sent and refused by the market, over minutes, and the cost per vault
   * is capped. Past the cap it goes on at the tight band until the market comes back or the owner allows more
   * (`widen_unwind_vault`).
   *
   * Close to liquidation there is neither cap nor waiting: liquidation would take the money anyway, and
   * control over the rest of the account with it. But the price is then never worse than what a liquidator
   * would get.
   */
  private async reduce(v: VaultRow, ctx: Context, books: Map<number, Book>, m: Memo): Promise<void> {
    const l = this.s.cfg.limits,
      a = ctx.account,
      now = this.now(),
      row = this.s.vault(v.address);
    const emergency = marginUsageBps(a) >= l.emergencyMarginUsageBps;
    this.learn(a, m, emergency);
    if (ctx.controls.unexpectedSigner) return; // the guardian's signer is in charge now
    const all = a.positions.reduce(
      (t, p) => t + mul(abs(p.amountX18), ctx.markets.get(p.productId)?.oracleX18 ?? 0n),
      0n,
    );
    const lev = leverageLimit(ctx.vault.maxLeverageX100, l),
      safe = reductionNeeded(a, ctx.markets, 0n, lev, l),
      exits = ctx.vault.sending ? 0n : reductionNeeded(a, ctx.markets, ctx.vault.owedX18, lev, l);
    m.shortSince = exits > safe ? (m.shortSince ?? now) : null;
    let need =
        ctx.vault.status === "Closing" || row.unwind || m.failing?.closing
          ? all * 2n
          : m.shortSince !== null && now - m.shortSince >= SHORT_MS
            ? exits
            : safe,
      from = a,
      gentle = false;
    // Nobody manages a vault that was stopped for draining, and a suspect's bets are no reason to stay
    // exposed. No hurry either: tight band only.
    if (need === 0n && row.cpFlag) {
      need = all * 2n;
      gentle = true;
    }
    if (need === 0n && l.fundingCloseDayBps > 0) {
      const paid = this.s.db.fundingSince(v.address, this.sec() - 86400),
        cap = applyBps(pos(a.equityX18), l.fundingCloseDayBps),
        over = a.positions.filter((p) => {
          const x = ctx.markets.get(p.productId);
          return (
            x &&
            (paid.get(p.productId) ?? 0n) >= cap &&
            (p.amountX18 > 0n ? x.fundingRate24h > 0 : x.fundingRate24h < 0)
          );
        });
      if (over.length) {
        need = all * 2n;
        gentle = true;
        from = { ...a, positions: over };
      }
    }
    if (need === 0n || all === 0n) {
      m.unwind.clear();
      m.capped = false;
      m.tight = Infinity;
      return;
    }

    const wide = row.widenAt > 0 && now - row.widenAt < WIDEN_MS,
      tightBps = (m.tight = Math.min(m.tight, tightBand(a, ctx.markets, l)));
    const tight = (x: Market): boolean =>
      !emergency &&
      (gentle ||
        !this.confirmed(x) ||
        (REAL_WORLD.has(x.assetClass) &&
          (!sessionOpen(x.assetClass, now, l.extraClosedDays) || x.venueSessionOpen === false)));
    const band = (id: number): number => {
      const x = ctx.markets.get(id)!,
        step = l.unwindBandBps * (1 + (m.unwind.get(id)?.step ?? 0));
      if (tight(x)) return tightBps;
      if (emergency)
        return Math.min(
          step,
          l.unwindMaxBandBps,
          liquidationPenaltyBps(x, a.positions.find((p) => p.productId === id)!.amountX18 > 0n),
        );
      return wide ? l.unwindMaxBandBps : Math.min(step, l.unwindMaxBandBps);
    };
    // One look at a time per market: the last slice must be decided, and the book get a moment to refill.
    const ready = from.positions.filter((p) => {
      const u = m.unwind.get(p.productId),
        x = ctx.markets.get(p.productId);
      if (
        !x ||
        (u?.digest && u.digest !== null) ||
        (u && !emergency && now - u.sentMs < l.unwindSliceGapSec * 1000)
      )
        return false;
      if (
        this.s.db
          .liveOrders(v.address)
          .some(
            (o) =>
              o.source === "relay" &&
              o.productId === p.productId &&
              o.status === "submitting" &&
              now < o.recvMs + 1000,
          )
      )
        return false;
      // an old price needs the book as a second opinion
      return this.confirmed(x) || emergency || bookMid(books.get(p.productId) ?? null) !== null;
    });
    const room = emergency ? null : this.unwindRoom(v, a, m, wide ? row.widenAt : null);
    let capped = false;
    for (const s of planSlices(
      { ...from, positions: ready },
      ctx.markets,
      books,
      need,
      { band, roomX18: room, tightBps },
      l,
    )) {
      const market = ctx.markets.get(s.productId)!;
      capped ||= s.capped;
      if (this.s.cfg.dryRun) {
        log.info("dry run: would reduce", { vault: v.address, slice: s });
        continue;
      }
      const u = m.unwind.get(s.productId) ?? {
        step: 0,
        misses: 0,
        since: now,
        sentMs: 0,
        digest: null,
        before: 0n,
        counts: true,
      };
      log.info("reducing position", { vault: v.address, slice: s, step: u.step, emergency });
      const o = await this.s.place(v, {
        id: relayOrderId(),
        source: "relay",
        oracleX18: market.oracleX18,
        refX18: s.refX18,
        req: {
          productId: s.productId,
          isBuy: s.isBuy,
          amountX18: s.amountX18,
          priceX18: s.priceX18,
          orderType: OrderType.IOC,
          reduceOnly: true,
          expirationSec: this.sec() + 60,
        },
      });
      m.unwind.set(s.productId, {
        ...u,
        sentMs: now,
        digest: o.digest,
        before: abs(a.positions.find((p) => p.productId === s.productId)!.amountX18),
        counts: !s.capped && !tight(market),
      });
    }
    if (ready.length) m.capped = capped;
    if (capped)
      this.s.db.alert(
        this.sec(),
        v.address,
        "UNWIND_COST_CAP",
        "Closing this vault's positions has cost as much as allowed. It goes on at a tight price only; the owner can allow more with widen_unwind_vault",
      );
  }

  /**
   * What became of the last slice in each market, judged by the position itself, so that exits do not depend
   * on the archive.
   */
  private learn(a: Account, m: Memo, emergency: boolean): void {
    const l = this.s.cfg.limits,
      now = this.now();
    for (const [id, u] of m.unwind) {
      if (!u.digest) continue;
      const o = this.s.db.order(u.digest);
      if (o?.status === "submitting" && now < o.recvMs + 1000) continue; // may still arrive
      if (o && o.status !== "failed") {
        const left = abs(a.positions.find((p) => p.productId === id)?.amountX18 ?? 0n),
          filled = min(max(u.before - left, 0n), o.amountX18);
        m.filled.set(o.digest, filled);
        if (u.counts) {
          // There is a market here: back towards the better price.
          if (filled * 10n >= o.amountX18) {
            u.misses = 0;
            u.step = Math.max(0, u.step - 1);
            u.since = now;
          } else u.misses++;
        }
      }
      u.digest = null;
      const top = Math.ceil(l.unwindMaxBandBps / l.unwindBandBps) - 1;
      if (
        u.step < top &&
        (emergency
          ? u.misses >= 1
          : u.misses >= l.unwindMissesPerStep && now - u.since >= l.unwindWidenEverySec * 1000)
      ) {
        u.step++;
        u.misses = 0;
        u.since = now;
      }
    }
  }

  /**
   * What forced reductions may still cost now. Slices whose fills are not confirmed yet count at their limit
   * price.
   */
  private unwindRoom(v: VaultRow, a: Account, m: Memo, widenAt: number | null): bigint {
    const l = this.s.cfg.limits,
      sec = this.sec(),
      eq = pos(a.equityX18),
      { db } = this.s;
    const pending = db
      .liveOrders(v.address)
      .filter((o) => o.source === "relay")
      .reduce(
        (t, o) =>
          t +
          mul(
            pos((m.filled.get(o.digest) ?? o.amountX18) - abs(db.filledOf(v.address, o.digest))),
            abs((o.refX18 ?? o.oracleX18) - o.priceX18),
          ),
        0n,
      );
    const left = (bps: number, since: number): bigint =>
      applyBps(eq, bps) - db.relayCostSince(v.address, since);
    const room =
      widenAt !== null
        ? left(l.unwindAdminExtraBps, Math.floor(widenAt / 1000))
        : min(
            left(l.unwindCostCap24hBps, sec - 86400),
            left(l.unwindCostCap7dBps, sec - 7 * 86400),
            left(l.unwindCostCap30dBps, sec - 30 * 86400),
          );
    return pos(room - pending);
  }

  // ------------------------------------------------------------------ epochs and stops

  private async epochs(v: VaultRow, snap: VaultSnapshot, ctx: Context, m: Memo): Promise<void> {
    if (
      snap.status === "Active" &&
      snap.maxDrawdownBps > 0 &&
      ctx.history.drawdownBps >= snap.maxDrawdownBps &&
      (await this.call(v, { fn: "triggerDrawdownStop" }))
    )
      return;
    this.watchRaise(v, snap);
    if (snap.inFlight) return;

    // Free the margin first: Nado drops a withdrawal it cannot cover without telling anyone, and every
    // attempt has a fee. Never hold exits forever.
    const lev = BigInt(leverageLimit(ctx.vault.maxLeverageX100, this.s.cfg.limits)),
      owed = ctx.vault.owedX18;
    const notional = ctx.account.positions.reduce(
      (t, p) => t + mul(abs(p.amountX18), ctx.markets.get(p.productId)?.oracleX18 ?? 0n),
      0n,
    );
    if (
      owed > 0n &&
      notional > 0n &&
      (ctx.account.withdrawableX18 < owed || notional > (max(ctx.account.equityX18 - owed, 0n) * lev) / 100n)
    ) {
      m.holdSince ??= this.now();
      if (this.now() - m.holdSince < this.s.cfg.maxSettleHoldSec * 1000) return;
    } else m.holdSince = null;

    const flat = ctx.account.positions.length === 0;
    if (
      snap.pendingRedeemShares === 0n &&
      snap.pendingDepositAssets === 0n &&
      !(snap.status === "Closing" && flat)
    )
      return this.settleForRaise(v, snap, ctx.account.equityX18);
    const last = this.s.db.events({ vault: v.address, names: ["EpochSettled"], limit: 1 })[0];
    // A settle also pays what has arrived and asks Nado for the rest, so it comes before a bare retry.
    if (
      !(last && this.sec() - last.time < this.s.cfg.minEpochSec) &&
      (await this.call(v, { fn: "settle" }, (why) => this.settleRefused(v, snap, m, why)))
    )
      return;
    if (m.exit.state === "no_fee_cash") await this.payFeeAndRetry(v, ctx, m);
    else if (m.exit.state === "retry_ready" || (snap.status === "Closing" && flat))
      await this.call(v, { fn: "retryWithdrawal" });
  }

  /**
   * Nobody waits for a settlement, but an announced fee raise does. Before its date: a profit is only charged
   * at the old rate for good once it has been settled, so new highs are settled as they come (at most every
   * few hours), else once a day, and once right before the date. That last one also opens the epoch whose
   * settlement may apply the raise. After the date the contract applies it at the end of a settlement whose
   * epoch closed after the notice; without that last one before the date it takes two. Then nothing is
   * pending any more and this stops by itself. The count only guards against a contract that never lets go of
   * the raise.
   */
  private async settleForRaise(v: VaultRow, snap: VaultSnapshot, equityX18: bigint): Promise<void> {
    if (snap.status !== "Active" || snap.raise === "unknown" || !snap.raise) return;
    const key = `raise_settles:${v.address}`,
      at = snap.raise.effectiveAt,
      sec = this.sec(),
      old = JSON.parse(this.s.db.kv(key) ?? "null") as { at: number; n: number; ms: number } | null;
    // The index may be behind; our own note is not.
    const last = Math.max(
        this.s.db.events({ vault: v.address, names: ["EpochSettled"], limit: 1 })[0]?.time ?? 0,
        Math.floor((old?.ms ?? 0) / 1000),
      ),
      since = sec - last;
    if (since < this.s.cfg.minEpochSec) return;
    const tries = old?.at === at ? old : { at, n: 0, ms: old?.ms ?? 0 };
    if (sec < at) {
      const live = livePrice(snap, equityX18),
        high =
          live !== null &&
          snap.highWaterMark > 0n &&
          live > snap.highWaterMark + applyBps(snap.highWaterMark, RAISE_HIGH_BPS),
        left = at - sec;
      // Shortly before the last one nothing else is settled: an epoch takes half an hour, and it would not be
      // ready.
      const want =
        left <= RAISE_LAST_SEC
          ? last < at - RAISE_LAST_SEC
          : left > RAISE_QUIET_SEC && (since * 1000 >= DAY_MS || (high && since >= RAISE_HIGH_EVERY_SEC));
      if (want && (await this.call(v, { fn: "settle" })))
        this.s.db.setKv(key, JSON.stringify({ ...tries, ms: this.now() }));
      return;
    }
    if (tries.n >= RAISE_SETTLES) {
      this.s.db.alert(
        sec,
        v.address,
        "FEE_RAISE_STUCK",
        "An announced fee raise is still pending after several settlements; the old fee stays in force",
      );
      if (this.now() - tries.ms < DAY_MS) return;
    }
    if (await this.call(v, { fn: "settle" }))
      this.s.db.setKv(key, JSON.stringify({ at, n: tries.n + 1, ms: this.now() }));
  }

  /** Only the trader can end this, so they are told; see fees.ts. */
  private watchRaise(v: VaultRow, snap: VaultSnapshot): void {
    noteRestarts(this.s.db, v.address, snap, this.sec());
    const held =
      snap.raise && snap.raise !== "unknown"
        ? heldRaise(this.s.db, v.address, snap.raise.effectiveAt, this.sec())
        : null;
    if (held && this.s.db.alert(this.sec(), v.address, "SETTLEMENT_HELD", held.message))
      log.warn("settlements of a vault with an announced fee raise are being held up", {
        vault: v.address,
        restarts: held.restarts,
        since: held.since,
      });
  }

  /**
   * The vault cannot pay Nado's fee, so the keeper does, through the vault's own retryWithdrawal(). It allows
   * exactly one fee to exactly this vault, counts it against the daily caps before anything is sent, and
   * takes it back if the vault then refuses.
   */
  private async payFeeAndRetry(v: VaultRow, ctx: Context, m: Memo): Promise<void> {
    const b = m.backoff,
      key = "payFee",
      wait = (ms: number): void => {
        b.set(key, this.now() + ms);
      };
    if ((b.get(key) ?? 0) > this.now()) return;
    wait(60_000);
    if (this.s.cache.get(v.address)?.unexpectedSigner) return; // nothing new is approved for such a vault
    // Nado would drop a request it cannot cover, and the fee would be lost.
    if (ctx.account.withdrawableX18 < min(ctx.vault.owedX18, assetsToX18(MIN_MOVE))) return;
    const retry = { fn: "retryWithdrawal" } as const,
      { fee, balance, allowance } = await this.chain.feeFunds(v.address);
    let why = await this.chain.simulate(v.address, retry);
    // The vault checks its own conditions, such as an hour between tries, before it takes the fee.
    if (why !== null && allowance < fee && !VAULT_ERRORS.has(why) && why !== GAS_TOO_HIGH) {
      const { keeperFeeDailyCap: cap, keeperFeeVaultDailyCap: vaultCap } = this.s.cfg,
        since = this.now() - DAY_MS,
        sec = this.sec();
      if (this.s.db.feeSpent(since) + fee > cap || this.s.db.feeSpent(since, v.address) + fee > vaultCap) {
        this.s.db.alert(
          sec,
          v.address,
          "KEEPER_FEE_CAP",
          "The keeper's daily limit for Nado fees is used up; anyone can call retryWithdrawal() and pay the fee",
        );
        return;
      }
      if (balance < fee) {
        this.s.db.alert(
          sec,
          v.address,
          "KEEPER_NO_USDT0",
          "The keeper has no USDT0 to pay Nado's fee for this vault; top it up",
        );
        return;
      }
      this.s.db.addFeeSpend(v.address, this.now(), fee);
      // If sending throws, it may still land, so it stays counted.
      if ((await this.chain.send(v.address, { fn: "approveFee", amount: fee })) === null) {
        this.s.db.dropLastFeeSpend(v.address);
        return;
      }
      if ((await this.chain.feeFunds(v.address)).allowance < fee) return; // not mined yet
      why = await this.chain.simulate(v.address, retry);
    }
    if (why === null) {
      if (await this.chain.send(v.address, retry)) {
        wait(RETRY_EVERY_MS);
        log.info("keeper paid the withdrawal fee", { vault: v.address, fee });
      }
      return;
    }
    log.info("keeper: not ready", { vault: v.address, call: "retryWithdrawal", why });
    if (!VAULT_ERRORS.has(why) || (await this.chain.feeFunds(v.address)).allowance === 0n) return;
    if (
      (await this.chain.send(v.address, { fn: "approveFee", amount: 0n })) &&
      (await this.chain.feeFunds(v.address)).allowance === 0n
    )
      this.s.db.dropLastFeeSpend(v.address);
  }

  /** Sends when the simulation passes. A call that would revert is retried later, not every tick. */
  private async call(v: VaultRow, c: KeeperCall, refused?: (why: string) => Promise<void>): Promise<boolean> {
    const b = this.state(v.address).backoff,
      key = c.fn;
    if ((b.get(key) ?? 0) > this.now()) return false;
    const why = await this.chain.simulate(v.address, c);
    if (why !== null) {
      b.set(key, this.now() + 30_000);
      log.info("keeper: not ready", { vault: v.address, call: c.fn, why });
      await refused?.(why);
      return false;
    }
    b.set(key, this.now() + (c.fn === "retryWithdrawal" ? RETRY_EVERY_MS : 15_000));
    const sent = (await this.chain.send(v.address, c)) !== null;
    if (sent && (c.fn === "settle" || c.fn === "retryWithdrawal"))
      this.state(v.address).called = {
        epoch: this.s.cache.get(v.address)?.snapshot.currentEpoch ?? 0,
        ms: this.now(),
      };
    return sent;
  }
}
