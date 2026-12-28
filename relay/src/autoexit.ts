/**
 * Personal stop-loss and take-profit. Anyone can set one, also for an account without shares, so this
 * runs after everything else in a tick, within a time limit, and spends a transaction only on accounts that
 * hold shares.
 */
import type { Address } from "viem";
import type { Ledger } from "./ledger.ts";
import { errText, log } from "./log.ts";
import { assetsToX18, sharesToX18, type Service } from "./service.ts";
import type { VaultRow } from "./db.ts";

/** Per tick for all vaults together; well below the age at which a vault's state counts as stale. */
const TICK_MS = 15_000;
const PARALLEL = 5;

/** Per vault and tick: balances read (one eth_call) and exits tried. */
const SCAN = 200,
  TRY = 5;

/**
 * Slots kept for accounts that never deposited themselves (they may have received shares), and for those that
 * waited longest.
 */
const SCAN_OTHERS = 50,
  TRY_LONGEST = 2;

const RECHECK_MS = 60_000,
  REFUSED_MS = 300_000,
  SENT_MS = 60_000,
  PAUSE_MS = 30_000;

interface Seen {
  valueX18: bigint;
  checkedAt: number;
  triedAt: number;
  nextTry: number;
}

interface State {
  seen: Map<string, Seen>;
  ranAt: number;
  pausedUntil: number;
  chunk: number;
}

export class AutoExits {
  private readonly states = new Map<string, State>();
  private readonly s: Service;
  private readonly ledger: Ledger;

  constructor(s: Service, ledger: Ledger) {
    this.s = s;
    this.ledger = ledger;
  }

  private state = (v: string): State => {
    let x = this.states.get(v);
    if (!x) this.states.set(v, (x = { seen: new Map(), ranAt: 0, pausedUntil: 0, chunk: SCAN }));
    return x;
  };

  /**
   * Vaults served longest ago go first, so a tick that runs out of time continues where it stopped. Never
   * throws.
   */
  async run(vaults: VaultRow[]): Promise<void> {
    const deadline = this.s.now() + TICK_MS,
      line = [...vaults].sort((a, b) => this.state(a.address).ranAt - this.state(b.address).ranAt);
    for (let i = 0; i < line.length && this.s.now() < deadline; i += PARALLEL)
      await Promise.all(
        line
          .slice(i, i + PARALLEL)
          .map((v) => this.vault(v.address, deadline).catch((e: unknown) => this.pause(v.address, e))),
      );
  }

  /** Triggered accounts known to hold more than dust that are still waiting for their turn. */
  waiting(vault: string): number {
    const st = this.states.get(vault);
    return st ? this.triggered(vault).filter((a) => this.holds(st.seen.get(a))).length : 0;
  }

  private holds = (x: Seen | undefined): boolean =>
    x !== undefined && x.valueX18 > 0n && x.valueX18 >= assetsToX18(this.s.cfg.autoExitMinAssets);

  private triggered(vault: string): string[] {
    const c = this.s.cache.get(vault),
      price = c?.snapshot.sharePrice ?? 0n;
    if (!c || c.snapshot.status !== "Active" || price === 0n) return [];
    const out: string[] = [];
    for (const [a, { sl, tp }] of this.ledger.exits(vault))
      if ((sl > 0n && price <= sl) || (tp > 0n && price >= tp)) out.push(a);
    return out;
  }

  private pause(vault: string, e: unknown): void {
    this.state(vault).pausedUntil = this.s.now() + PAUSE_MS;
    this.s.db.alert(
      Math.floor(this.s.now() / 1000),
      vault,
      "AUTO_EXIT_DELAYED",
      "Auto-exits are paused for a moment: the chain could not be read or written",
    );
    log.warn("auto-exits paused", { vault, error: errText(e).slice(0, 300) });
  }

  private async vault(vault: string, deadline: number): Promise<void> {
    const st = this.state(vault),
      c = this.s.cache.get(vault),
      start = this.s.now();
    st.ranAt = start;
    if (!c || start < st.pausedUntil || start - c.checkedMs > 60_000) return;
    const accounts = this.triggered(vault),
      exits = this.ledger.exits(vault);
    for (const a of st.seen.keys()) if (!exits.has(a)) st.seen.delete(a);
    if (!accounts.length) return;
    await this.scan(vault, st, accounts, c.snapshot.sharePrice, c.snapshot.trader);

    const now = this.s.now(),
      ready = accounts.filter((a) => this.holds(st.seen.get(a)) && st.seen.get(a)!.nextTry <= now),
      at = (a: string): Seen => st.seen.get(a)!;
    // Most money first, plus the ones that waited longest: neither many small holders nor one that keeps
    // failing can block the rest.
    const big = ready
      .sort((a, b) => (at(b).valueX18 > at(a).valueX18 ? 1 : at(b).valueX18 < at(a).valueX18 ? -1 : 0))
      .slice(0, TRY - TRY_LONGEST);
    const rest = ready
      .slice(big.length)
      .sort((a, b) => at(a).triedAt - at(b).triedAt || at(a).checkedAt - at(b).checkedAt)
      .slice(0, TRY - big.length);
    let errors = 0;
    for (const account of [...big, ...rest]) {
      if (this.s.now() >= deadline) return;
      const x = at(account),
        call = { fn: "triggerAutoExit", account: account as Address } as const;
      x.triedAt = this.s.now();
      try {
        const why = await this.s.chain.simulate(vault as Address, call);
        // Nado's state is old: true for every account
        if (why === "StalePrice") {
          st.pausedUntil = this.s.now() + PAUSE_MS;
          return;
        }
        if (why !== null) {
          x.nextTry = this.s.now() + REFUSED_MS;
          if (why === "ZeroAmount") x.valueX18 = 0n;
          log.info("auto-exit not possible", { vault, account, why });
          continue;
        }
        x.nextTry = this.s.now() + SENT_MS;
        await this.s.chain.send(vault as Address, call);
      } catch (e) {
        x.nextTry = this.s.now() + RECHECK_MS;
        if (++errors >= 2) return this.pause(vault, e);
        log.warn("auto-exit failed", { vault, account, error: errText(e).slice(0, 300) });
      }
    }
  }

  /**
   * One balance request per tick. Never-checked accounts first, then the oldest answers; depositors ahead of
   * accounts that only have a setting.
   */
  private async scan(
    vault: string,
    st: State,
    accounts: string[],
    sharePrice: bigint,
    trader: string,
  ): Promise<void> {
    const now = this.s.now(),
      age = (a: string): number => st.seen.get(a)?.checkedAt ?? 0;
    // stable: insertion order among equals
    const due = accounts.filter((a) => now - age(a) >= RECHECK_MS).sort((a, b) => age(a) - age(b));
    if (!due.length) return;
    const own: string[] = [],
      others: string[] = [];
    for (const a of due)
      (a === trader || this.holds(st.seen.get(a)) || this.ledger.hasDeposited(vault, a) ? own : others).push(
        a,
      );
    const reserved = Math.min(others.length, Math.ceil((st.chunk * SCAN_OTHERS) / SCAN)),
      first = own.slice(0, st.chunk - reserved);
    const pick = [...first, ...others.slice(0, st.chunk - first.length)];
    let shares: (bigint | null)[];
    try {
      shares = await this.s.chain.shareBalances(vault as Address, pick as Address[]);
    } catch (e) {
      // Maybe one account makes the request too heavy: ask for fewer next time, and finally step over them.
      if (st.chunk <= 10) for (const a of pick) this.note(st, a, { checkedAt: now });
      st.chunk = Math.max(10, Math.floor(st.chunk / 2));
      throw e;
    }
    st.chunk = Math.min(SCAN, st.chunk * 2);
    pick.forEach((a, i) =>
      this.note(st, a, { checkedAt: this.s.now(), valueX18: sharesToX18(shares[i] ?? 0n, sharePrice) }),
    );
  }

  private note = (st: State, a: string, p: Partial<Seen>): void => {
    st.seen.set(a, { valueX18: 0n, checkedAt: 0, triedAt: 0, nextTry: 0, ...st.seen.get(a), ...p });
  };
}
