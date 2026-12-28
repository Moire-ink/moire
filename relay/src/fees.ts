/**
 * What holders need to know about a vault's performance fee: the rate, an announced raise, and what changed
 * lately.
 */
import type { Address } from "viem";
import type { Holding, VaultSnapshot } from "./chain.ts";
import type { Db, VaultRow } from "./db.ts";
import type { Service } from "./service.ts";

const CHANGES: Record<string, string> = {
  PerformanceFeeRaised: "raised",
  PerformanceFeeLowered: "lowered",
  FeeRaiseCancelled: "raise_cancelled",
};

const NAMES = ["FeeRaiseScheduled", ...Object.keys(CHANGES)];
/** Changes stay in a wallet's list for this long. */
const RECENT_SEC = 14 * 86400;

export interface PendingRaise {
  newBps: number;
  effectiveAt: number;
  announcedAt: number | null;
  /** `due`: the notice is over; it applies at a coming settlement. */
  state: "announced" | "due";
  held: HeldRaise | null;
}

/**
 * An announced raise that is due but cannot be applied yet: an idle vault settles only once a request has
 * stayed open past the cutoff, and a request that is cancelled starts its epoch anew. Any request that stays
 * open ends it, but the relay has no shares and never sends a trader's transaction.
 */
export interface HeldRaise {
  since: number;
  restarts: number;
  remedy: "KEEP_REDEMPTION_OPEN";
  message: string;
}

export interface VaultFee {
  currentBps: number | null;
  pending: PendingRaise | null;
}

export interface FeeChange {
  type: string;
  bps: number;
  time: number;
  tx: string;
}

const MANY_RESTARTS = 3,
  HELD_SEC = 7200;

interface Restarts {
  epoch: number;
  cutoff: number;
  restarts: number;
  since: number;
}

const restartsKey = (vault: string): string => `epoch_restarts:${vault}`;

/**
 * At every look of the keeper: has the same epoch been started anew since the last one? A settlement, or the
 * end of the raise, clears the count.
 */
export function noteRestarts(db: Db, vault: string, snap: VaultSnapshot, sec: number): void {
  if (snap.raise === "unknown" || !snap.currentEpoch || !snap.cutoffSec) return;
  const key = restartsKey(vault),
    text = db.kv(key),
    old = text ? (JSON.parse(text) as Restarts) : null;
  if (!snap.raise) {
    if (old) db.setKv(key, null);
    return;
  }
  const same = old !== null && old.epoch === snap.currentEpoch;
  if (same && snap.cutoffSec <= old.cutoff) return;
  db.setKv(
    key,
    JSON.stringify(
      same
        ? { ...old, cutoff: snap.cutoffSec, restarts: old.restarts + 1, since: old.since || sec }
        : { epoch: snap.currentEpoch, cutoff: snap.cutoffSec, restarts: 0, since: 0 },
    ),
  );
}

export function heldRaise(db: Db, vault: string, effectiveAt: number, sec: number): HeldRaise | null {
  const text = db.kv(restartsKey(vault)),
    r = text ? (JSON.parse(text) as Restarts) : null;
  if (!r || !(r.restarts >= MANY_RESTARTS || (r.restarts > 0 && sec - effectiveAt > HELD_SEC))) return null;
  return {
    since: r.since,
    restarts: r.restarts,
    remedy: "KEEP_REDEMPTION_OPEN",
    message:
      "Somebody keeps restarting this vault's epoch by making and cancelling requests, so it cannot be settled. Request a redemption of a very small amount and leave it open until the vault has settled.",
  };
}

export class Fees {
  private readonly s: Service;

  constructor(s: Service) {
    this.s = s;
  }

  /** From the last look at the chain; before the first one, from the indexed events. */
  of(v: VaultRow): VaultFee {
    const snap = this.s.cache.get(v.address)?.snapshot,
      currentBps = snap?.feeBps ?? null,
      none = { currentBps, pending: null };
    let raise = snap?.raise ?? (snap ? null : "unknown");
    if (!raise || (raise === "unknown" && (snap?.status ?? v.status) !== "Active")) return none;
    const last = this.s.db.events({ vault: v.address, names: ["FeeRaiseScheduled"], limit: 1 })[0];
    if (raise === "unknown") {
      if (
        !last ||
        this.s.db.events({ vault: v.address, names: NAMES, limit: 1 })[0]?.name !== "FeeRaiseScheduled"
      )
        return none;
      raise = { bps: Number(last.args.newFeeBps), effectiveAt: Number(last.args.effectiveAt) };
    }
    return {
      currentBps,
      pending: {
        newBps: raise.bps,
        effectiveAt: raise.effectiveAt,
        announcedAt: last && Number(last.args.effectiveAt) === raise.effectiveAt ? last.time : null,
        state: this.s.now() / 1000 < raise.effectiveAt ? "announced" : "due",
        held: heldRaise(this.s.db, v.address, raise.effectiveAt, Math.floor(this.s.now() / 1000)),
      },
    };
  }

  /**
   * Vaults with an announced raise or a recent change. Few, so that a wallet's page costs one small question
   * to the chain.
   */
  news(): { vault: VaultRow; fee: VaultFee; changes: FeeChange[] }[] {
    const recent = new Map<string, FeeChange[]>();
    for (const e of this.s.db.recentEvents(
      Object.keys(CHANGES),
      Math.floor(this.s.now() / 1000) - RECENT_SEC,
    ))
      if (e.vault) {
        const list = recent.get(e.vault) ?? [];
        recent.set(e.vault, list);
        list.push({ type: CHANGES[e.name]!, bps: Number(e.args.newFeeBps), time: e.time, tx: e.tx });
      }
    return this.s.db
      .vaults()
      .map((vault) => ({ vault, fee: this.of(vault), changes: recent.get(vault.address) ?? [] }))
      .filter((x) => x.fee.pending || x.changes.length)
      .sort(
        (a, b) =>
          (a.fee.pending?.effectiveAt ?? 1e15) - (b.fee.pending?.effectiveAt ?? 1e15) ||
          (b.changes[0]?.time ?? 0) - (a.changes[0]?.time ?? 0),
      );
  }

  /** `unchecked`: vaults that gave no answer about this wallet; silence is not "you hold nothing". */
  async forWallet(account: Address): Promise<{
    vaults: { vault: VaultRow; holding: Holding; fee: VaultFee; changes: FeeChange[] }[];
    unchecked: string[];
  }> {
    const news = this.news(),
      held = news.length
        ? await this.s.chain.holdings(
            account,
            news.map((x) => x.vault.address),
          )
        : [],
      unchecked: string[] = [];
    const vaults = news.flatMap((x, i) => {
      const holding = held[i];
      if (!holding) {
        unchecked.push(x.vault.address);
        return [];
      }
      return holding.shares || holding.pendingRedeemShares || holding.pendingDepositAssets
        ? [{ ...x, holding }]
        : [];
    });
    return { vaults, unchecked };
  }
}
