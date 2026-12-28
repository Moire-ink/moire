/**
 * Collects contract events into SQLite: chunked, resumable, and safe against a node that is behind or fails
 * mid-way. A chunk's events and the new cursor are committed together, so a crash can only repeat work, never
 * skip it.
 */
import type { Address, Log } from "viem";
import { boostAbi, decodeLogs, levelAbi, STATUS, vaultAbi } from "./chain.ts";
import type { Db } from "./db.ts";
import { errText, log } from "./log.ts";

export interface LogNode {
  name: string;
  logRange: number;
  head(): Promise<bigint>;
  logs(addresses: Address[], from: bigint, to: bigint): Promise<Log[]>;
  blockTime(block: bigint): Promise<number>;
}

export interface VaultFound {
  address: Address;
  trader: Address;
  tradingKey: Address;
  setupKey: Address;
  block: number;
  time: number;
}

/** Ink makes a block every second; what is stored may be this old and still count as up to date. */
const FRESH_SEC = 60;
/** Blocks near the head can still be reorganised; wait for this many on top. */
const CONFIRMATIONS = 5n;
const ADDRESSES_PER_CALL = 100;

const eventNames = (abi: readonly { type: string; name?: string }[]): ReadonlySet<string> =>
  new Set(abi.flatMap((x) => (x.type === "event" ? [x.name!] : [])));

const LEVEL_EVENTS = eventNames(levelAbi),
  VAULT_EVENTS = eventNames(vaultAbi);

/** Contracts that a setting switches on, and what they emit. */
export type ExtraName = "boosts";
const EXTRA_EVENTS: Record<ExtraName, ReadonlySet<string>> = { boosts: eventNames(boostAbi) };
export type Extras = Partial<Record<ExtraName, { address: Address; from: bigint } | null>>;
/** Chunks of such a contract's past per run. Settlements wait for the index, never for these. */
const EXTRA_CHUNKS = 5;

/** `next`: first block not searched yet. `done`: the ordinary index looks after the contract from here on. */
interface ExtraState {
  address: string;
  from: string;
  next: string;
  done: boolean;
}

const vaultOf = (l: { args: unknown }): string | null => {
  const v = (l.args as { vault?: unknown }).vault;
  return typeof v === "string" ? v.toLowerCase() : null;
};

export class Indexer {
  lastError: string | null = null;
  headBlock = 0;
  private running: Promise<void> | null = null;
  private readonly db: Db;
  private readonly nodes: LogNode[];
  private readonly factory: Address;
  private readonly levelManager: () => Promise<Address>;
  private readonly from: bigint;
  private readonly onVault: (v: VaultFound) => void;
  private readonly extras: Extras;

  constructor(o: {
    db: Db;
    nodes: LogNode[];
    factory: Address;
    levelManager: () => Promise<Address>;
    from: bigint;
    onVault: (v: VaultFound) => void;
    extras?: Extras;
  }) {
    this.extras = o.extras ?? {};
    this.db = o.db;
    this.nodes = o.nodes;
    this.factory = o.factory;
    this.levelManager = o.levelManager;
    this.from = o.from;
    this.onVault = o.onVault;
  }

  /**
   * The contract may appear when the index is long under way, or be switched off for a while: then its past
   * is read again.
   */
  private extra(name: ExtraName): ExtraState | null {
    const b = this.extras[name],
      key = `index_${name}`,
      old = this.db.kv(key);
    if (!b) {
      if (old) this.db.setKv(key, null);
      return null;
    }
    const st = old ? (JSON.parse(old) as ExtraState) : null,
      from = b.from.toString();
    return st && st.address === b.address && st.from === from
      ? st
      : { address: b.address, from, next: from, done: false };
  }

  /** Whether everything this contract emitted up to `cursor()` is known. */
  ready = (name: ExtraName): boolean => this.extra(name)?.done ?? false;
  /** Last block whose events are stored. */
  cursor = (): bigint => BigInt(this.db.kv("indexed_to") ?? this.from - 1n);
  indexedTime = (): number => Number(this.db.kv("indexed_time") ?? 0);

  /** Runs until caught up or `maxChunks` is used. Concurrent callers share one run. */
  sync(maxChunks = 50): Promise<void> {
    this.running ??= this.run(maxChunks)
      .then(
        () => {
          this.lastError = null;
        },
        (e: unknown) => {
          this.lastError = errText(e);
          throw e;
        },
      )
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  private async run(maxChunks: number): Promise<void> {
    const lm = (await this.levelManager()).toLowerCase() as Address;
    const names = Object.keys(EXTRA_EVENTS) as ExtraName[];
    for (const n of names) this.extra(n); // forgets a contract that is switched off
    for (let i = 0; i < maxChunks; i++) if (!(await this.chunk(lm))) break;
    for (const n of names)
      try {
        await this.past(n);
      } catch (e) {
        log.warn("indexer: the past could not be read", { of: n, error: errText(e) });
      }
  }

  private async past(name: ExtraName): Promise<void> {
    for (let i = 0; i <= EXTRA_CHUNKS; i++) {
      const st = this.extra(name);
      if (!st || st.done) return;
      const from = BigInt(st.next),
        until = this.cursor(),
        save = (next: bigint, done: boolean): void =>
          this.db.setKv(`index_${name}`, JSON.stringify({ ...st, next: next.toString(), done }));
      if (from > until) return save(from, true);
      if (i < EXTRA_CHUNKS) await this.pastChunk(name, st.address as Address, from, until, save);
    }
  }

  private async pastChunk(
    name: ExtraName,
    address: Address,
    from: bigint,
    until: bigint,
    save: (next: bigint, done: boolean) => void,
  ): Promise<void> {
    let last: unknown = new Error("no RPC has these blocks yet");
    for (const node of this.nodes)
      try {
        const to = from + BigInt(node.logRange) - 1n < until ? from + BigInt(node.logRange) - 1n : until;
        if ((await node.head()) < to) continue;
        const logs = decodeLogs(await this.range(node, [address], from, to)).filter(
            (l) => EXTRA_EVENTS[name].has(l.eventName) && l.address.toLowerCase() === address,
          ),
          times = new Map<bigint, number>();
        for (const b of new Set(logs.map((l) => l.blockNumber!))) times.set(b, await node.blockTime(b));
        this.db.tx(() => {
          for (const l of logs) this.add(l, address, vaultOf(l), times.get(l.blockNumber!)!);
          save(to + 1n, false);
        });
        return;
      } catch (e) {
        last = e;
      }
    throw last;
  }

  private async chunk(lm: Address): Promise<boolean> {
    let last: unknown = new Error("no RPC configured"),
      nothingNew = false,
      failed = 0;
    for (const node of this.nodes) {
      try {
        const head = await node.head();
        this.headBlock = Math.max(this.headBlock, Number(head));
        const from = this.cursor() + 1n,
          safe = head - CONFIRMATIONS;
        // This node may simply be behind. Asking it for blocks it does not have would look like "no events".
        if (from > safe) {
          nothingNew = true;
          continue;
        }
        const to = from + BigInt(node.logRange) - 1n < safe ? from + BigInt(node.logRange) - 1n : safe;
        const own = [
          this.factory,
          lm,
          ...(Object.keys(EXTRA_EVENTS) as ExtraName[]).flatMap((n) =>
            this.ready(n) ? [this.extras[n]!.address] : [],
          ),
        ];
        const known = [
          ...own,
          ...this.db
            .all("SELECT address FROM vaults UNION SELECT address FROM ignored_vaults")
            .map((r) => r.address as Address),
        ];
        const logs = await this.fetch(node, known, from, to);
        // Vaults born in this chunk already emitted events in it.
        const born = decodeLogs(logs)
          .filter((l) => l.eventName === "VaultCreated" && l.address.toLowerCase() === this.factory)
          .map((l) => (l.args as { vault: Address }).vault.toLowerCase() as Address)
          .filter((a) => !known.includes(a));
        if (born.length) logs.push(...(await this.fetch(node, born, from, to)));
        await this.store(node, logs, lm, new Set([...known.slice(own.length), ...born]), to);
        return true; // another node may be further ahead; stop only when none has anything new
      } catch (e) {
        last = e;
        failed++;
        log.warn("indexer: node failed, trying the next", { node: node.name, error: errText(e) });
      }
    }
    // One node says there is nothing new, and what is stored is fresh: a spare node that refuses changes
    // nothing. If it is not fresh, that one node may be stuck, so the failure counts.
    if (nothingNew && (failed === 0 || Date.now() / 1000 - this.indexedTime() < FRESH_SEC)) return false;
    throw last;
  }

  private async fetch(node: LogNode, addresses: Address[], from: bigint, to: bigint): Promise<Log[]> {
    const out: Log[] = [];
    for (let i = 0; i < addresses.length; i += ADDRESSES_PER_CALL)
      out.push(...(await this.range(node, addresses.slice(i, i + ADDRESSES_PER_CALL), from, to)));
    return out;
  }

  /** Splits the range when a node refuses it (result too large, limit lowered). */
  private async range(node: LogNode, a: Address[], from: bigint, to: bigint): Promise<Log[]> {
    try {
      return await node.logs(a, from, to);
    } catch (e) {
      if (to - from < 100n) throw e;
      const mid = from + (to - from) / 2n;
      return [...(await this.range(node, a, from, mid)), ...(await this.range(node, a, mid + 1n, to))];
    }
  }

  private add(
    l: ReturnType<typeof decodeLogs>[number],
    address: string,
    vault: string | null,
    time: number,
  ): void {
    const args = l.args as unknown as Record<string, unknown>,
      block = Number(l.blockNumber),
      logIndex = l.logIndex!;
    const plain = JSON.parse(
      JSON.stringify(args, (_, x: unknown) => (typeof x === "bigint" ? x.toString() : x)),
    ) as Record<string, unknown>;
    if (l.eventName === "StatusChanged") plain.status = STATUS[Number(args.status)] ?? String(args.status);
    this.db.addEvent({
      block,
      logIndex,
      address,
      vault,
      name: l.eventName,
      args: plain,
      tx: l.transactionHash!,
      time,
      account: typeof args.account === "string" ? args.account.toLowerCase() : null,
      epoch: args.epoch === undefined ? null : Number(args.epoch),
    });
    const sec = (x: unknown): number => Math.min(Number(x), Number.MAX_SAFE_INTEGER);
    if (l.eventName === "Boosted")
      this.db.addBoost({
        block,
        logIndex,
        manager: address,
        vault: vault!,
        power: Number(args.power),
        startedAt: sec(args.startedAt),
        endsAt: sec(args.endsAt),
      });
  }

  private async store(
    node: LogNode,
    logs: Log[],
    lm: Address,
    vaults: Set<string>,
    to: bigint,
  ): Promise<void> {
    const decoded = decodeLogs(logs).sort(
      (a, b) => Number(a.blockNumber! - b.blockNumber!) || a.logIndex! - b.logIndex!,
    );
    const times = new Map<bigint, number>();
    for (const b of new Set([...decoded.map((l) => l.blockNumber!), to]))
      times.set(b, await node.blockTime(b));
    this.db.tx(() => {
      for (const l of decoded) {
        const address = l.address.toLowerCase(),
          args = l.args as unknown as Record<string, unknown>;
        const isFactory = l.eventName === "VaultCreated",
          isLevel = LEVEL_EVENTS.has(l.eventName);
        // By contract first: anybody can emit an event of the same name.
        const extra = (Object.keys(EXTRA_EVENTS) as ExtraName[]).find(
          (n) => this.extras[n]?.address === address,
        );
        if (
          extra
            ? !EXTRA_EVENTS[extra].has(l.eventName)
            : isFactory
              ? address !== this.factory
              : isLevel
                ? address !== lm
                : !vaults.has(address) || !VAULT_EVENTS.has(l.eventName)
        )
          continue; // right name, wrong contract
        const vault = vaultOf(l) ?? (isLevel || extra ? null : address);
        this.add(l, address, vault, times.get(l.blockNumber!)!);
        if (isFactory)
          this.onVault({
            address: vault as Address,
            trader: String(args.trader).toLowerCase() as Address,
            tradingKey: String(args.tradingKey).toLowerCase() as Address,
            setupKey: String(args.setupKey).toLowerCase() as Address,
            block: Number(l.blockNumber),
            time: times.get(l.blockNumber!)!,
          });
      }
      this.db.setKv("indexed_to", to.toString());
      this.db.setKv("indexed_time", String(times.get(to)!));
    });
  }
}
