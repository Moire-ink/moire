/** All durable state. SQLite in WAL mode; bigints are stored as decimal text. */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { Address, Hex } from "viem";
import { errText, log } from "./log.ts";

/** In place of a product: what positions earned in funding. */
export const EARNED = -1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS vaults (
  address TEXT PRIMARY KEY,
  trader TEXT NOT NULL,
  trading_key TEXT NOT NULL UNIQUE,
  setup_key TEXT NOT NULL,
  key_index INTEGER NOT NULL,
  created_block INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'Setup',
  setup_step TEXT NOT NULL DEFAULT 'awaiting_deposit',
  setup_detail TEXT,
  admin_halt INTEGER NOT NULL DEFAULT 0,
  unwind INTEGER NOT NULL DEFAULT 0,
  cp_flag INTEGER NOT NULL DEFAULT 0,
  foreign_flag INTEGER NOT NULL DEFAULT 0,
  flags_cleared_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);
CREATE TABLE IF NOT EXISTS ignored_vaults (address TEXT PRIMARY KEY, reason TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS nonces (
  scope TEXT NOT NULL,
  nonce TEXT NOT NULL,
  hash TEXT NOT NULL,
  outcome TEXT,
  created_ms INTEGER NOT NULL,
  PRIMARY KEY (scope, nonce)
);
CREATE TABLE IF NOT EXISTS orders (
  digest TEXT PRIMARY KEY,
  id TEXT NOT NULL,
  vault TEXT NOT NULL,
  product_id INTEGER NOT NULL,
  is_buy INTEGER NOT NULL,
  price TEXT NOT NULL,
  amount TEXT NOT NULL,
  filled TEXT NOT NULL DEFAULT '0',
  order_type INTEGER NOT NULL,
  reduce_only INTEGER NOT NULL,
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  reason TEXT,
  created_ms INTEGER NOT NULL,
  recv_ms INTEGER NOT NULL,
  expiration INTEGER NOT NULL,
  nonce TEXT NOT NULL,
  appendix TEXT NOT NULL,
  signature TEXT,
  oracle TEXT NOT NULL,
  gone_ms INTEGER
);
CREATE INDEX IF NOT EXISTS orders_vault ON orders (vault, created_ms);
CREATE INDEX IF NOT EXISTS orders_live ON orders (vault) WHERE status IN ('submitting','open');
CREATE TABLE IF NOT EXISTS rejections (
  id INTEGER PRIMARY KEY,
  vault TEXT NOT NULL,
  hash TEXT NOT NULL,
  product_id INTEGER NOT NULL,
  is_buy INTEGER NOT NULL,
  violations TEXT NOT NULL,
  created_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rejections_vault ON rejections (vault, created_ms);
CREATE TABLE IF NOT EXISTS fills (
  vault TEXT NOT NULL,
  idx INTEGER NOT NULL,
  digest TEXT NOT NULL,
  counterparty TEXT NOT NULL,
  product_id INTEGER NOT NULL,
  time INTEGER NOT NULL,
  base TEXT NOT NULL,
  quote TEXT NOT NULL,
  fee TEXT NOT NULL,
  notional TEXT NOT NULL,
  cost TEXT NOT NULL,
  is_taker INTEGER NOT NULL,
  PRIMARY KEY (vault, idx, digest)
);
CREATE INDEX IF NOT EXISTS fills_time ON fills (vault, time);
CREATE TABLE IF NOT EXISTS prices (
  product_id INTEGER NOT NULL,
  ms INTEGER NOT NULL,
  oracle TEXT NOT NULL,
  PRIMARY KEY (product_id, ms)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS equity (
  vault TEXT NOT NULL,
  time INTEGER NOT NULL,
  equity TEXT NOT NULL,
  share_price TEXT NOT NULL,
  perf TEXT NOT NULL,
  PRIMARY KEY (vault, time)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY,
  time INTEGER NOT NULL,
  vault TEXT,
  code TEXT NOT NULL,
  message TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS txs (
  hash TEXT PRIMARY KEY,
  raw TEXT NOT NULL,
  purpose TEXT NOT NULL,
  vault TEXT,
  nonce INTEGER NOT NULL,
  created_ms INTEGER NOT NULL,
  status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS fee_spend (
  id INTEGER PRIMARY KEY,
  vault TEXT NOT NULL,
  ms INTEGER NOT NULL,
  amount TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS positions (
  vault TEXT NOT NULL,
  product_id INTEGER NOT NULL,
  amount TEXT NOT NULL,
  PRIMARY KEY (vault, product_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS funding (
  vault TEXT NOT NULL,
  product_id INTEGER NOT NULL,
  hour INTEGER NOT NULL,
  paid TEXT NOT NULL,
  PRIMARY KEY (vault, product_id, hour)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS x_links (
  trader TEXT PRIMARY KEY,
  handle TEXT NOT NULL,
  handle_key TEXT UNIQUE,
  x_id TEXT,
  tweet_id TEXT NOT NULL UNIQUE,
  verified_ms INTEGER NOT NULL,
  checked_ms INTEGER NOT NULL,
  misses INTEGER NOT NULL DEFAULT 0,
  conflict INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS x_history (
  id INTEGER PRIMARY KEY,
  trader TEXT NOT NULL,
  handle TEXT NOT NULL,
  x_id TEXT,
  tweet_id TEXT NOT NULL,
  what TEXT NOT NULL,
  ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS x_history_trader ON x_history (trader);
CREATE TABLE IF NOT EXISTS trader_data (
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  data TEXT NOT NULL,
  ms INTEGER NOT NULL,
  PRIMARY KEY (kind, key)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS trader_decisions (
  trader TEXT PRIMARY KEY,
  decision TEXT NOT NULL,
  ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS vault_approvals (
  trading_key TEXT PRIMARY KEY,
  trader TEXT NOT NULL,
  origin TEXT NOT NULL,
  rules TEXT NOT NULL,
  ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_log (
  id INTEGER PRIMARY KEY,
  ms INTEGER NOT NULL,
  action TEXT NOT NULL,
  subject TEXT,
  params TEXT,
  reason TEXT NOT NULL,
  owner TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  block INTEGER NOT NULL,
  log_index INTEGER NOT NULL,
  address TEXT NOT NULL,
  vault TEXT,
  name TEXT NOT NULL,
  args TEXT NOT NULL,
  tx TEXT NOT NULL,
  time INTEGER NOT NULL,
  account TEXT,
  epoch INTEGER,
  PRIMARY KEY (block, log_index)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS events_vault ON events (vault, name, block, log_index);
CREATE INDEX IF NOT EXISTS events_name ON events (name, time);
CREATE TABLE IF NOT EXISTS sessions (
  vault TEXT NOT NULL,
  key TEXT NOT NULL,
  owner TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  expires INTEGER NOT NULL,
  used_ms INTEGER,
  ended_ms INTEGER,
  ended TEXT,
  PRIMARY KEY (vault, key)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS triggers (
  id TEXT PRIMARY KEY,
  vault TEXT NOT NULL,
  product_id INTEGER NOT NULL,
  is_buy INTEGER NOT NULL,
  price TEXT NOT NULL,
  above INTEGER NOT NULL,
  amount TEXT NOT NULL,
  slippage INTEGER NOT NULL,
  expiration INTEGER NOT NULL,
  author TEXT NOT NULL,
  session TEXT,
  status TEXT NOT NULL,
  reason TEXT,
  created_ms INTEGER NOT NULL,
  triggered_ms INTEGER,
  target TEXT
);
CREATE TABLE IF NOT EXISTS funding_paid (
  vault TEXT NOT NULL,
  product_id INTEGER NOT NULL,
  idx INTEGER NOT NULL,
  time INTEGER NOT NULL,
  amount TEXT NOT NULL,
  PRIMARY KEY (vault, product_id, idx)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS standing (
  id TEXT PRIMARY KEY,
  vault TEXT NOT NULL,
  product_id INTEGER NOT NULL,
  is_buy INTEGER NOT NULL,
  price TEXT NOT NULL,
  amount TEXT NOT NULL,
  order_type INTEGER NOT NULL,
  expiration INTEGER NOT NULL,
  author TEXT NOT NULL,
  session TEXT,
  status TEXT NOT NULL,
  reason TEXT,
  digest TEXT,
  created_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS standing_vault ON standing (vault, created_ms);
CREATE INDEX IF NOT EXISTS standing_live ON standing (vault) WHERE status IN ('live','waiting');
CREATE INDEX IF NOT EXISTS triggers_vault ON triggers (vault, created_ms);
CREATE INDEX IF NOT EXISTS triggers_live ON triggers (vault) WHERE status IN ('armed','working');
CREATE TABLE IF NOT EXISTS spot_sales (
  digest TEXT PRIMARY KEY,
  vault TEXT NOT NULL,
  product_id INTEGER NOT NULL,
  amount TEXT NOT NULL,
  price TEXT NOT NULL,
  created_ms INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS spot_sales_vault ON spot_sales (vault, product_id, created_ms);
CREATE TABLE IF NOT EXISTS spot_fills (
  vault TEXT NOT NULL,
  idx INTEGER NOT NULL,
  digest TEXT NOT NULL,
  product_id INTEGER NOT NULL,
  time INTEGER NOT NULL,
  base TEXT NOT NULL,
  quote TEXT NOT NULL,
  fee TEXT NOT NULL,
  PRIMARY KEY (vault, idx, digest)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS boosts (
  block INTEGER NOT NULL,
  log_index INTEGER NOT NULL,
  manager TEXT NOT NULL,
  vault TEXT NOT NULL,
  power INTEGER NOT NULL,
  started INTEGER NOT NULL,
  ends INTEGER NOT NULL,
  PRIMARY KEY (block, log_index)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS boosts_ends ON boosts (manager, ends);
`;

/** Columns added after the first version; a database made by it is upgraded in place. */
const ADDED: readonly [table: string, column: string, type: string][] = [
  ["equity", "net", "TEXT"],
  ["orders", "ref", "TEXT"],
  ["orders", "standing", "TEXT"],
  ["orders", "told", "TEXT"],
  ["orders", "told_filled", "TEXT"],
  ["triggers", "opts", "TEXT"],
  ["orders", "author", "TEXT"],
  ["orders", "session", "TEXT"],
  ["orders", "kind", "TEXT"],
  ["orders", "trigger_id", "TEXT"],
  ["rejections", "author", "TEXT"],
  ["rejections", "kind", "TEXT"],
  ["fills", "ref", "TEXT"],
  ["fills", "equity", "TEXT"],
  ["orders", "equity", "TEXT"],
  ["orders", "asked", "TEXT"],
  ["prices", "mid", "TEXT"],
  ["vaults", "rebase", "INTEGER NOT NULL DEFAULT 0"],
  ["vaults", "widen_at", "INTEGER NOT NULL DEFAULT 0"],
  ["vaults", "funding_ms", "INTEGER NOT NULL DEFAULT 0"],
];

export type OrderStatus = "submitting" | "open" | "filled" | "cancelled" | "failed" | "dry_run";

export interface OrderRowDb {
  digest: Hex;
  id: string;
  vault: Address;
  productId: number;
  isBuy: boolean;
  priceX18: bigint;
  amountX18: bigint;
  filledX18: bigint;
  orderType: number;
  reduceOnly: boolean;
  source: "trader" | "relay";
  status: OrderStatus;
  reason: string | null;
  createdMs: number;
  recvMs: number;
  expiration: number;
  nonce: bigint;
  appendix: bigint;
  signature: Hex | null;
  oracleX18: bigint;
  goneMs: number | null;
  /**
   * What became of it, for showing only: known sooner than `status`, which decides what still counts against
   * the limits.
   */
  told?: { status: "filled" | "cancelled"; filledX18: bigint } | null;
  /** The reference its band and cost were measured from. */
  refX18: bigint | null;
  /** The account's equity it was judged by; null in rows from before it was recorded. */
  madeWithX18?: bigint | null;
  /**
   * The size that was asked for, where the budgets for bad prices did not pay for the order as signed and it
   * went at a better price or for a part.
   */
  askedX18?: bigint | null;
  /** The wallet behind it. Null for the relay's own, and for a trader's from before authors were recorded. */
  author: Address | null;
  /** The session key that signed, if one did. */
  session: Address | null;
  /** How it came about; null in old rows. */
  kind: OrderKind | null;
  triggerId: string | null;
  /** The standing order that this one keeps at Nado. */
  standingId: string | null;
}

export type OrderKind =
  | "order"
  | "replace"
  | "close"
  | "trigger"
  | "relay"
  | "reverse"
  | "ladder"
  | "renewal";

export type StandingStatus = "live" | "waiting" | "done" | "cancelled" | "expired";

export interface StandingRow {
  id: Hex;
  vault: Address;
  productId: number;
  isBuy: boolean;
  priceX18: bigint;
  amountX18: bigint;
  orderType: number;
  expiration: number;
  author: Address;
  session: Address | null;
  status: StandingStatus;
  reason: string | null;
  /** Its order at Nado. */
  digest: Hex | null;
  createdMs: number;
}

/** What a conditional order has beyond a plain take profit or stop loss. */
export interface TriggerOpts {
  reduceOnly: boolean;
  /** 0: at the market. */
  limitX18: bigint;
  shareBps: number;
  trailBps: number;
  trailX18: bigint;
  /** Best price since a trailing stop began to trail. */
  peakX18: bigint | null;
  attachedTo: Hex | null;
  /** Its entry has fills, its trailing has begun. */
  active: boolean;
  /** What it closes at most, known once it fires. Null: whatever there is. */
  sizeX18: bigint | null;
  /** Resting order that a fired stop entry became. */
  standingId: Hex | null;
  /** Orders it had sent when it was last edited: they count for nothing any more. */
  skip: number;
  /** Time in which it could really try, see WORK_MS. Written about once a minute. */
  workedMs: number;
}

export const PLAIN: TriggerOpts = {
  reduceOnly: true,
  limitX18: 0n,
  shareBps: 0,
  trailBps: 0,
  trailX18: 0n,
  peakX18: null,
  attachedTo: null,
  active: true,
  sizeX18: null,
  standingId: null,
  skip: 0,
  workedMs: 0,
};

export interface SessionRow {
  vault: Address;
  key: Address;
  owner: Address;
  createdMs: number;
  /** sec */
  expires: number;
  usedMs: number | null;
  endedMs: number | null;
  ended: string | null;
}

export type TriggerStatus = "armed" | "working" | "done" | "cancelled" | "expired" | "failed";

/**
 * A take profit or stop loss held by the relay. `target`: size the position should shrink to, fixed when it
 * fires.
 */
export interface TriggerRow extends TriggerOpts {
  id: Hex;
  vault: Address;
  productId: number;
  isBuy: boolean;
  priceX18: bigint;
  above: boolean;
  amountX18: bigint;
  slippageBps: number;
  expiration: number;
  author: Address;
  session: Address | null;
  status: TriggerStatus;
  reason: string | null;
  createdMs: number;
  triggeredMs: number | null;
  targetX18: bigint | null;
}

export interface VaultRow {
  address: Address;
  trader: Address;
  tradingKey: Address;
  setupKey: Address;
  keyIndex: number;
  createdBlock: number;
  createdAt: number;
  status: string;
  setupStep: string;
  setupDetail: string | null;
  adminHalt: boolean;
  unwind: boolean;
  cpFlag: boolean;
  foreignFlag: boolean;
  flagsClearedAt: number;
  lastError: string | null;
  /** Take Nado's position as it is at the next look: the owner has reviewed the difference. */
  rebase: boolean;
  /** When the owner last allowed a wider forced unwind, ms. */
  widenAt: number;
  fundingMs: number;
}

export interface FillRow {
  idx: number;
  digest: string;
  counterparty: string | null;
  productId: number;
  time: number;
  baseX18: bigint;
  quoteX18: bigint;
  feeX18: bigint;
  notionalX18: bigint;
  costX18: bigint;
  isTaker: boolean;
  /** Price the cost is measured from. */
  refX18?: bigint | null;
  /** The account's equity it was made with; null in rows from before it was recorded. */
  madeWithX18?: bigint | null;
}

export interface PriceRow {
  ms: number;
  oracle: bigint;
  mid: bigint | null;
}

/**
 * A trader's X account. `handleKey` is the lower-case handle, unique; null while another wallet has the
 * better claim.
 */
export interface XLinkRow {
  trader: Address;
  handle: string;
  handleKey: string | null;
  xId: string | null;
  tweetId: string;
  verifiedMs: number;
  checkedMs: number;
  /** Looks in a row that did not find the tweet. */
  misses: number;
  conflict: boolean;
}

export interface AdminLogRow {
  ms: number;
  action: string;
  subject: string | null;
  params: string | null;
  reason: string;
  owner: string;
}

export interface EventRow {
  block: number;
  logIndex: number;
  address: string;
  vault: string | null;
  name: string;
  args: Record<string, unknown>;
  tx: string;
  time: number;
  account: string | null;
  epoch: number | null;
}

type Row = Record<string, SQLInputValue>;

const toOrder = (r: Row): OrderRowDb => ({
  digest: r.digest as Hex,
  id: r.id as string,
  vault: r.vault as Address,
  productId: r.product_id as number,
  isBuy: r.is_buy === 1,
  priceX18: BigInt(r.price as string),
  amountX18: BigInt(r.amount as string),
  told: r.told
    ? { status: r.told as "filled" | "cancelled", filledX18: BigInt(r.told_filled as string) }
    : null,
  filledX18: BigInt(r.filled as string),
  orderType: r.order_type as number,
  reduceOnly: r.reduce_only === 1,
  source: r.source as "trader" | "relay",
  status: r.status as OrderStatus,
  reason: r.reason as string | null,
  createdMs: r.created_ms as number,
  recvMs: r.recv_ms as number,
  expiration: r.expiration as number,
  nonce: BigInt(r.nonce as string),
  appendix: BigInt(r.appendix as string),
  signature: r.signature as Hex | null,
  oracleX18: BigInt(r.oracle as string),
  goneMs: r.gone_ms as number | null,
  refX18: r.ref ? BigInt(r.ref as string) : null,
  author: r.author as Address | null,
  session: r.session as Address | null,
  kind: r.kind as OrderKind | null,
  triggerId: r.trigger_id as string | null,
  standingId: r.standing as string | null,
  madeWithX18: r.equity ? BigInt(r.equity as string) : null,
  askedX18: r.asked ? BigInt(r.asked as string) : null,
});

const toStanding = (r: Row): StandingRow => ({
  id: r.id as Hex,
  vault: r.vault as Address,
  productId: r.product_id as number,
  isBuy: r.is_buy === 1,
  priceX18: BigInt(r.price as string),
  amountX18: BigInt(r.amount as string),
  orderType: r.order_type as number,
  expiration: r.expiration as number,
  author: r.author as Address,
  session: r.session as Address | null,
  status: r.status as StandingStatus,
  reason: r.reason as string | null,
  digest: r.digest as Hex | null,
  createdMs: r.created_ms as number,
});

const toOpts = (t: string | null): TriggerOpts =>
  t
    ? {
        ...PLAIN,
        ...(JSON.parse(t, (k, x: unknown) =>
          k.endsWith("X18") && typeof x === "string" ? BigInt(x) : x,
        ) as TriggerOpts),
      }
    : PLAIN;

const optsText = (o: TriggerOpts): string =>
  JSON.stringify(o, (_, x: unknown) => (typeof x === "bigint" ? x.toString() : x));

const toSession = (r: Row): SessionRow => ({
  vault: r.vault as Address,
  key: r.key as Address,
  owner: r.owner as Address,
  createdMs: r.created_ms as number,
  expires: r.expires as number,
  usedMs: r.used_ms as number | null,
  endedMs: r.ended_ms as number | null,
  ended: r.ended as string | null,
});

const toTrigger = (r: Row): TriggerRow => ({
  id: r.id as Hex,
  vault: r.vault as Address,
  productId: r.product_id as number,
  isBuy: r.is_buy === 1,
  priceX18: BigInt(r.price as string),
  above: r.above === 1,
  amountX18: BigInt(r.amount as string),
  slippageBps: r.slippage as number,
  expiration: r.expiration as number,
  author: r.author as Address,
  session: r.session as Address | null,
  status: r.status as TriggerStatus,
  reason: r.reason as string | null,
  createdMs: r.created_ms as number,
  triggeredMs: r.triggered_ms as number | null,
  targetX18: r.target ? BigInt(r.target as string) : null,
  ...toOpts(r.opts as string | null),
});

const toVault = (r: Row): VaultRow => ({
  address: r.address as Address,
  trader: r.trader as Address,
  tradingKey: r.trading_key as Address,
  setupKey: r.setup_key as Address,
  keyIndex: r.key_index as number,
  createdBlock: r.created_block as number,
  createdAt: r.created_at as number,
  status: r.status as string,
  setupStep: r.setup_step as string,
  setupDetail: r.setup_detail as string | null,
  adminHalt: r.admin_halt === 1,
  unwind: r.unwind === 1,
  cpFlag: r.cp_flag === 1,
  foreignFlag: r.foreign_flag === 1,
  flagsClearedAt: r.flags_cleared_at as number,
  lastError: r.last_error as string | null,
  rebase: r.rebase === 1,
  widenAt: r.widen_at as number,
  fundingMs: r.funding_ms as number,
});

const toFill = (r: Row): FillRow => ({
  idx: r.idx as number,
  digest: r.digest as string,
  counterparty: (r.counterparty as string) || null,
  productId: r.product_id as number,
  time: r.time as number,
  baseX18: BigInt(r.base as string),
  quoteX18: BigInt(r.quote as string),
  feeX18: BigInt(r.fee as string),
  notionalX18: BigInt(r.notional as string),
  costX18: BigInt(r.cost as string),
  isTaker: r.is_taker === 1,
  refX18: r.ref ? BigInt(r.ref as string) : null,
  madeWithX18: r.equity ? BigInt(r.equity as string) : null,
});

const toEvent = (r: Row): EventRow => ({
  block: r.block as number,
  logIndex: r.log_index as number,
  address: r.address as string,
  vault: r.vault as string | null,
  name: r.name as string,
  args: JSON.parse(r.args as string) as Record<string, unknown>,
  tx: r.tx as string,
  time: r.time as number,
  account: r.account as string | null,
  epoch: r.epoch as number | null,
});

export class Db {
  readonly sql: DatabaseSync;

  /**
   * Told about every change that a trader's screen shows. Called inside transactions: look the row up later,
   * it may be rolled back.
   */
  changed:
    | ((
        what: "order" | "fill" | "refusal" | "session" | "trigger" | "standing",
        vault: string,
        key: string,
      ) => void)
    | null = null;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.sql = new DatabaseSync(path);
    // A damaged file may have lost orders and budgets without a word. Better no relay than one that has
    // forgotten what it sent.
    const sound = path === ":memory:" ? "ok" : this.integrity();
    if (sound !== "ok") {
      this.sql.close();
      throw new Error(
        `Database ${path} is damaged (${sound}). Restore a copy; do not start with an empty one while vaults have orders or positions`,
      );
    }
    // FULL: an order must be on disk before it is sent, or a crash could forget it.
    this.sql.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;");
    this.sql.exec(SCHEMA);
    for (const [t, c, type] of ADDED)
      if (!this.all(`PRAGMA table_info(${t})`).some((x) => x.name === c))
        this.sql.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${type}`);
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS orders_standing ON orders (standing) WHERE standing IS NOT NULL",
    );
    if (!this.kv("positions_ready"))
      this.tx(() => {
        for (const f of this.all("SELECT vault, product_id, base FROM fills"))
          this.addToPosition(f.vault as string, f.product_id as number, BigInt(f.base as string));
        this.setKv("positions_ready", "1");
      });
  }

  /**
   * Pages and rows, not whether every index agrees with its table: no stop works until this has ended. The
   * full check belongs to the backups (README.md).
   */
  private integrity(): string {
    try {
      return this.all("PRAGMA quick_check(3)")
        .map((r) => String(r.quick_check))
        .join("; ");
    } catch (e) {
      return errText(e);
    }
  }

  close = (): void => this.sql.close();
  run = (q: string, ...p: SQLInputValue[]): number => Number(this.sql.prepare(q).run(...p).changes);

  get = (q: string, ...p: SQLInputValue[]): Row | undefined =>
    this.sql.prepare(q).get(...p) as Row | undefined;

  all = (q: string, ...p: SQLInputValue[]): Row[] => this.sql.prepare(q).all(...p) as Row[];

  tx<T>(f: () => T): T {
    this.sql.exec("BEGIN IMMEDIATE");
    try {
      const r = f();
      this.sql.exec("COMMIT");
      return r;
    } catch (e) {
      try {
        this.sql.exec("ROLLBACK");
      } catch {
        /* a full disk has ended it already */
      }
      throw e;
    }
  }

  kv = (k: string): string | null =>
    (this.get("SELECT value FROM kv WHERE key=?", k)?.value as string) ?? null;

  setKv = (k: string, v: string | null): void => {
    v === null
      ? this.run("DELETE FROM kv WHERE key=?", k)
      : this.run("INSERT INTO kv VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", k, v);
  };

  vault = (a: string): VaultRow | null => {
    const r = this.get("SELECT * FROM vaults WHERE address=?", a.toLowerCase());
    return r ? toVault(r) : null;
  };

  vaults = (): VaultRow[] => this.all("SELECT * FROM vaults ORDER BY created_block, address").map(toVault);

  addVault = (v: {
    address: string;
    trader: string;
    tradingKey: string;
    setupKey: string;
    keyIndex: number;
    createdBlock: number;
    createdAt: number;
  }): void => {
    this.run(
      "INSERT OR IGNORE INTO vaults (address,trader,trading_key,setup_key,key_index,created_block,created_at) VALUES (?,?,?,?,?,?,?)",
      v.address,
      v.trader,
      v.tradingKey,
      v.setupKey,
      v.keyIndex,
      v.createdBlock,
      v.createdAt,
    );
  };

  patchVault = (
    a: string,
    p: Partial<{
      status: string;
      setup_step: string;
      setup_detail: string | null;
      admin_halt: number;
      unwind: number;
      cp_flag: number;
      foreign_flag: number;
      flags_cleared_at: number;
      last_error: string | null;
      rebase: number;
      widen_at: number;
      funding_ms: number;
    }>,
  ): void => {
    const k = Object.keys(p);
    if (k.length)
      this.run(
        `UPDATE vaults SET ${k.map((x) => `${x}=?`).join(",")} WHERE address=?`,
        ...(Object.values(p) as SQLInputValue[]),
        a,
      );
  };

  nonce = (scope: string, nonce: bigint): { hash: string; outcome: string | null } | null =>
    (this.get("SELECT hash, outcome FROM nonces WHERE scope=? AND nonce=?", scope, nonce.toString()) as
      | { hash: string; outcome: string | null }
      | undefined) ?? null;

  useNonce = (scope: string, nonce: bigint, hash: string, outcome: string | null, ms: number): void => {
    this.run("INSERT INTO nonces VALUES (?,?,?,?,?)", scope, nonce.toString(), hash, outcome, ms);
  };

  // --- sessions
  session = (vault: string, key: string): SessionRow | null => {
    const r = this.get("SELECT * FROM sessions WHERE vault=? AND key=?", vault, key);
    return r ? toSession(r) : null;
  };

  sessions = (vault: string, limit = 50): SessionRow[] =>
    this.all("SELECT * FROM sessions WHERE vault=? ORDER BY created_ms DESC LIMIT ?", vault, limit).map(
      toSession,
    );

  openSessions = (sec: number, owner: string, vault?: string): SessionRow[] =>
    this.all(
      `SELECT * FROM sessions WHERE owner=? AND ended_ms IS NULL AND expires>? ${vault ? "AND vault=?" : ""}`,
      owner,
      sec,
      ...(vault ? [vault] : []),
    ).map(toSession);

  addSession = (s: SessionRow): void => {
    this.run(
      "INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?)",
      s.vault,
      s.key,
      s.owner,
      s.createdMs,
      s.expires,
      s.usedMs,
      s.endedMs,
      s.ended,
    );
    this.changed?.("session", s.vault, s.key);
  };

  useSession = (vault: string, key: string, ms: number): void => {
    this.run(
      "UPDATE sessions SET used_ms=? WHERE vault=? AND key=? AND (used_ms IS NULL OR used_ms<?)",
      ms,
      vault,
      key,
      ms - 10_000,
    );
  };

  endSession = (vault: string, key: string, why: string, ms: number): void => {
    this.run(
      "UPDATE sessions SET ended_ms=?, ended=? WHERE vault=? AND key=? AND ended_ms IS NULL",
      ms,
      why,
      vault,
      key,
    );
    this.changed?.("session", vault, key);
  };

  // --- triggers
  trigger = (id: string): TriggerRow | null => {
    const r = this.get("SELECT * FROM triggers WHERE id=?", id);
    return r ? toTrigger(r) : null;
  };

  liveTriggers = (vault?: string): TriggerRow[] =>
    this.all(
      `SELECT * FROM triggers WHERE status IN ('armed','working') ${vault ? "AND vault=?" : ""} ORDER BY created_ms`,
      ...(vault ? [vault] : []),
    ).map(toTrigger);

  pastTriggers = (vault: string, limit: number): TriggerRow[] =>
    this.all(
      "SELECT * FROM triggers WHERE vault=? AND status NOT IN ('armed','working') ORDER BY created_ms DESC LIMIT ?",
      vault,
      limit,
    ).map(toTrigger);

  addTrigger = (t: TriggerRow): void => {
    this.run(
      "INSERT INTO triggers (id,vault,product_id,is_buy,price,above,amount,slippage,expiration,author,session,status,reason,created_ms,triggered_ms,target,opts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      t.id,
      t.vault,
      t.productId,
      +t.isBuy,
      t.priceX18.toString(),
      +t.above,
      t.amountX18.toString(),
      t.slippageBps,
      t.expiration,
      t.author,
      t.session,
      t.status,
      t.reason,
      t.createdMs,
      t.triggeredMs,
      t.targetX18?.toString() ?? null,
      this.opts(t),
    );
    this.changed?.("trigger", t.vault, t.id);
  };

  private opts = (t: TriggerRow): string =>
    optsText({
      reduceOnly: t.reduceOnly,
      limitX18: t.limitX18,
      shareBps: t.shareBps,
      trailBps: t.trailBps,
      trailX18: t.trailX18,
      peakX18: t.peakX18,
      attachedTo: t.attachedTo,
      active: t.active,
      sizeX18: t.sizeX18,
      standingId: t.standingId,
      skip: t.skip,
      workedMs: t.workedMs,
    });

  /**
   * Changes `p` and nothing else, in the row as it is now: `t` may have been read before something was
   * awaited, and a cancel, a revoke or an edit does not wait for the vault's turn. One that has ended stays
   * as it ended; only the order it sent may still be noted. Returns the row as it is afterwards.
   */
  patchTrigger = (
    old: TriggerRow,
    p: Partial<Omit<TriggerRow, "id" | "vault" | "productId" | "isBuy" | "author" | "session" | "createdMs">>,
  ): TriggerRow => {
    const t = this.trigger(old.id);
    if (!t) return old;
    if (t.status !== "armed" && t.status !== "working") {
      if (!p.standingId) return t;
      p = { standingId: p.standingId };
    }
    const n = { ...t, ...p };
    this.run(
      "UPDATE triggers SET status=?, reason=?, triggered_ms=?, target=?, price=?, above=?, amount=?, slippage=?, expiration=?, opts=? WHERE id=?",
      n.status,
      n.reason,
      n.triggeredMs,
      n.targetX18?.toString() ?? null,
      n.priceX18.toString(),
      +n.above,
      n.amountX18.toString(),
      n.slippageBps,
      n.expiration,
      this.opts(n),
      n.id,
    );
    if (
      Object.keys(p).some(
        (k) =>
          k !== "targetX18" &&
          k !== "sizeX18" &&
          k !== "workedMs" &&
          k !== "skip" &&
          n[k as keyof TriggerRow] !== t[k as keyof TriggerRow],
      )
    )
      this.changed?.("trigger", t.vault, t.id);
    return n;
  };

  /** All that were ever attached to this entry. */
  triggersOf = (vault: string, entry: string): TriggerRow[] =>
    this.all(
      "SELECT * FROM triggers WHERE vault=? AND json_extract(opts,'$.attachedTo')=?",
      vault,
      entry,
    ).map(toTrigger);

  ordersOfTrigger = (id: string): OrderRowDb[] =>
    this.all("SELECT * FROM orders WHERE trigger_id=? ORDER BY created_ms, rowid", id).map(toOrder);

  /** Orders of stop entries that were taken back while the order was on its way to Nado. */
  strayOrders = (): OrderRowDb[] =>
    this.all(
      "SELECT o.* FROM orders o JOIN triggers t ON t.id=o.trigger_id WHERE o.status IN ('submitting','open') AND o.reduce_only=0 AND t.status='cancelled'",
    ).map(toOrder);

  // --- standing orders
  standing = (id: string): StandingRow | null => {
    const r = this.get("SELECT * FROM standing WHERE id=?", id);
    return r ? toStanding(r) : null;
  };

  liveStanding = (vault?: string): StandingRow[] =>
    this.all(
      `SELECT * FROM standing WHERE status IN ('live','waiting') ${vault ? "AND vault=?" : ""} ORDER BY created_ms`,
      ...(vault ? [vault] : []),
    ).map(toStanding);

  pastStanding = (vault: string, limit: number): StandingRow[] =>
    this.all(
      "SELECT * FROM standing WHERE vault=? AND status NOT IN ('live','waiting') ORDER BY created_ms DESC LIMIT ?",
      vault,
      limit,
    ).map(toStanding);

  addStanding = (t: StandingRow): void => {
    this.run(
      "INSERT INTO standing VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      t.id,
      t.vault,
      t.productId,
      +t.isBuy,
      t.priceX18.toString(),
      t.amountX18.toString(),
      t.orderType,
      t.expiration,
      t.author,
      t.session,
      t.status,
      t.reason,
      t.digest,
      t.createdMs,
    );
    this.changed?.("standing", t.vault, t.id);
  };

  patchStanding = (id: string, p: Partial<Pick<StandingRow, "status" | "reason" | "digest">>): void => {
    const t = this.standing(id);
    if (!t) return;
    // One that has ended stays as it ended.
    if (t.status !== "live" && t.status !== "waiting") {
      if (!p.digest) return;
      p = { digest: p.digest };
    }
    const n = { ...t, ...p };
    if (n.status === t.status && n.reason === t.reason && n.digest === t.digest) return;
    this.run("UPDATE standing SET status=?, reason=?, digest=? WHERE id=?", n.status, n.reason, n.digest, id);
    this.changed?.("standing", t.vault, id);
  };

  ordersOfStanding = (id: string): OrderRowDb[] =>
    this.all("SELECT * FROM orders WHERE standing=? ORDER BY created_ms, rowid", id).map(toOrder);

  addOrder = (o: OrderRowDb): void => {
    this.run(
      "INSERT INTO orders (digest,id,vault,product_id,is_buy,price,amount,filled,order_type,reduce_only,source,status,reason,created_ms,recv_ms,expiration,nonce,appendix,signature,oracle,gone_ms,ref,author,session,kind,trigger_id,standing,equity,asked) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      o.digest,
      o.id,
      o.vault,
      o.productId,
      +o.isBuy,
      o.priceX18.toString(),
      o.amountX18.toString(),
      o.filledX18.toString(),
      o.orderType,
      +o.reduceOnly,
      o.source,
      o.status,
      o.reason,
      o.createdMs,
      o.recvMs,
      o.expiration,
      o.nonce.toString(),
      o.appendix.toString(),
      o.signature,
      o.oracleX18.toString(),
      o.goneMs,
      o.refX18?.toString() ?? null,
      o.author,
      o.session,
      o.kind,
      o.triggerId,
      o.standingId,
      o.madeWithX18?.toString() ?? null,
      o.askedX18?.toString() ?? null,
    );
    this.changed?.("order", o.vault, o.digest);
  };

  order = (digest: string): OrderRowDb | null => {
    const r = this.get("SELECT * FROM orders WHERE digest=?", digest);
    return r ? toOrder(r) : null;
  };

  orderById = (id: string): OrderRowDb | null => {
    const r = this.get("SELECT * FROM orders WHERE id=? AND source='trader'", id);
    return r ? toOrder(r) : null;
  };

  ordersWithIds = (ids: string[]): OrderRowDb[] => ids.flatMap((id) => this.orderById(id) ?? []);

  liveOrders = (vault: string): OrderRowDb[] =>
    this.all(
      "SELECT * FROM orders WHERE vault=? AND status IN ('submitting','open') ORDER BY created_ms",
      vault,
    ).map(toOrder);

  orders = (vault: string, limit: number): OrderRowDb[] =>
    this.all("SELECT * FROM orders WHERE vault=? ORDER BY created_ms DESC LIMIT ?", vault, limit).map(
      toOrder,
    );

  setOrder = (digest: string, status: OrderStatus, filled?: bigint, reason?: string | null): void => {
    this.run(
      "UPDATE orders SET status=?, filled=COALESCE(?,filled), reason=COALESCE(?,reason) WHERE digest=?",
      status,
      filled?.toString() ?? null,
      reason ?? null,
      digest,
    );
    if (this.changed) {
      const o = this.order(digest);
      if (o) this.changed("order", o.vault, digest);
    }
  };

  /** Nado has taken it. Its fate may have been learned before that answer was: then nothing changes. */
  opened = (digest: string): void => {
    if (this.run("UPDATE orders SET status='open' WHERE digest=? AND status='submitting'", digest)) {
      const o = this.order(digest)!;
      this.changed?.("order", o.vault, digest);
    }
  };

  /** The outcome of an order as it is shown; its status stays. */
  tellOrder = (vault: string, digest: string, status: "filled" | "cancelled", filled: bigint): void => {
    if (
      this.run(
        "UPDATE orders SET told=?, told_filled=? WHERE digest=? AND (told IS NOT ? OR told_filled IS NOT ?)",
        status,
        filled.toString(),
        digest,
        status,
        filled.toString(),
      )
    )
      this.changed?.("order", vault, digest);
  };

  setGone = (digest: string, ms: number | null): void => {
    this.run("UPDATE orders SET gone_ms=? WHERE digest=?", ms, digest);
  };

  /**
   * Every signer has a scope of their own, `vault:<vault>` or `vault:<vault>:<signer>`; together they are the
   * vault's. Intents count whether accepted or not, so hammering the engine is throttled too.
   */
  attemptsSince = (vault: string, ms: number): number =>
    this.get(
      "SELECT COUNT(*) n FROM nonces WHERE (scope=? OR (scope>? AND scope<?)) AND created_ms > ?",
      `vault:${vault}`,
      `vault:${vault}:`,
      `vault:${vault};`,
      ms,
    )!.n as number;

  addRejection = (
    vault: string,
    hash: string,
    productId: number,
    isBuy: boolean,
    violations: unknown,
    ms: number,
    author: string | null = null,
    kind: OrderKind = "order",
  ): void => {
    this.run(
      "INSERT INTO rejections (vault,hash,product_id,is_buy,violations,created_ms,author,kind) VALUES (?,?,?,?,?,?,?,?)",
      vault,
      hash,
      productId,
      +isBuy,
      JSON.stringify(violations),
      ms,
      author,
      kind,
    );
    this.changed?.("refusal", vault, hash);
  };

  rejections = (
    vault: string,
    limit: number,
    hash?: string,
  ): {
    intentHash: string;
    productId: number;
    isBuy: boolean;
    kind: string;
    author: string | null;
    ms: number;
    violations: unknown;
  }[] =>
    this.all(
      `SELECT * FROM rejections WHERE vault=? ${hash ? "AND hash=?" : ""} ORDER BY id DESC LIMIT ?`,
      vault,
      ...(hash ? [hash] : []),
      limit,
    ).map((r) => ({
      intentHash: r.hash as string,
      productId: r.product_id as number,
      isBuy: r.is_buy === 1,
      kind: (r.kind as string) ?? "order",
      author: r.author as string | null,
      ms: r.created_ms as number,
      violations: JSON.parse(r.violations as string) as unknown,
    }));

  /** Call inside tx(): the fill and the position it adds to belong together. */
  addFill = (vault: string, f: FillRow): boolean => {
    const added = this.insertFill(vault, f);
    if (added) {
      this.addToPosition(vault, f.productId, f.baseX18);
      this.changed?.("fill", vault, `${f.idx}:${f.digest}`);
    }
    return added;
  };

  private insertFill = (vault: string, f: FillRow): boolean =>
    this.run(
      "INSERT OR IGNORE INTO fills (vault,idx,digest,counterparty,product_id,time,base,quote,fee,notional,cost,is_taker,ref,equity) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      vault,
      f.idx,
      f.digest,
      f.counterparty ?? "",
      f.productId,
      f.time,
      f.baseX18.toString(),
      f.quoteX18.toString(),
      f.feeX18.toString(),
      f.notionalX18.toString(),
      f.costX18.toString(),
      +f.isTaker,
      f.refX18?.toString() ?? null,
      f.madeWithX18?.toString() ?? null,
    ) > 0;

  /** Sales of tokens that somebody sent to a vault's account; see spot.ts. */
  addSpotSale = (o: {
    digest: string;
    vault: string;
    productId: number;
    amountX18: bigint;
    priceX18: bigint;
    createdMs: number;
  }): void => {
    this.run(
      "INSERT INTO spot_sales VALUES (?,?,?,?,?,?)",
      o.digest,
      o.vault,
      o.productId,
      o.amountX18.toString(),
      o.priceX18.toString(),
      o.createdMs,
    );
  };

  isSpotSale = (digest: string): boolean =>
    this.get("SELECT 1 x FROM spot_sales WHERE digest=?", digest) !== undefined;

  lastSpotSale = (vault: string, productId: number): number | null =>
    this.get("SELECT MAX(created_ms) t FROM spot_sales WHERE vault=? AND product_id=?", vault, productId)!
      .t as number | null;

  addSpotFill = (
    vault: string,
    f: {
      idx: number;
      digest: string;
      productId: number;
      time: number;
      baseX18: bigint;
      quoteX18: bigint;
      feeX18: bigint;
    },
  ): boolean =>
    this.run(
      "INSERT OR IGNORE INTO spot_fills VALUES (?,?,?,?,?,?,?,?)",
      vault,
      f.idx,
      f.digest,
      f.productId,
      f.time,
      f.baseX18.toString(),
      f.quoteX18.toString(),
      f.feeX18.toString(),
    ) > 0;

  hasSpotFill = (vault: string, idx: number, digest: string): boolean =>
    this.get("SELECT 1 x FROM spot_fills WHERE vault=? AND idx=? AND digest=?", vault, idx, digest) !==
    undefined;

  /** Positions as the known fills add up, for comparison with Nado's. */
  positions = (vault: string): Map<number, bigint> =>
    new Map(
      this.all("SELECT product_id, amount FROM positions WHERE vault=?", vault).map((r) => [
        r.product_id as number,
        BigInt(r.amount as string),
      ]),
    );

  setPosition = (vault: string, productId: number, amount: bigint): void => {
    this.run(
      "INSERT INTO positions VALUES (?,?,?) ON CONFLICT(vault,product_id) DO UPDATE SET amount=excluded.amount",
      vault,
      productId,
      amount.toString(),
    );
  };

  private addToPosition(vault: string, productId: number, base: bigint): void {
    this.setPosition(vault, productId, (this.positions(vault).get(productId) ?? 0n) + base);
  }

  /** What fills of the relay's own reductions have cost since `sec`. */
  relayCostSince = (vault: string, sec: number): bigint =>
    this.all(
      "SELECT f.cost FROM fills f JOIN orders o ON o.digest=f.digest WHERE f.vault=? AND f.time>=? AND o.source='relay'",
      vault,
      sec,
    ).reduce((t, r) => {
      const c = BigInt(r.cost as string);
      return c > 0n ? t + c : t;
    }, 0n);

  addFunding = (vault: string, productId: number, sec: number, paid: bigint): void => {
    const hour = Math.floor(sec / 3600),
      old = this.get(
        "SELECT paid FROM funding WHERE vault=? AND product_id=? AND hour=?",
        vault,
        productId,
        hour,
      );
    this.run(
      "INSERT INTO funding VALUES (?,?,?,?) ON CONFLICT(vault,product_id,hour) DO UPDATE SET paid=excluded.paid",
      vault,
      productId,
      hour,
      (BigInt((old?.paid as string) ?? "0") + paid).toString(),
    );
  };

  /** Funding paid per product since `sec`; under EARNED, negative, what all products received. */
  fundingSince = (vault: string, sec: number): Map<number, bigint> => {
    const out = new Map<number, bigint>();
    for (const r of this.all(
      "SELECT product_id, paid FROM funding WHERE vault=? AND hour>?",
      vault,
      Math.floor(sec / 3600),
    ))
      out.set(r.product_id as number, (out.get(r.product_id as number) ?? 0n) + BigInt(r.paid as string));
    return out;
  };

  fillsAfter = (vault: string, idx: number): FillRow[] =>
    this.all("SELECT * FROM fills WHERE vault=? AND idx>? ORDER BY idx, digest", vault, idx).map(toFill);

  fillCount = (vault: string): number =>
    this.get("SELECT COUNT(*) n FROM fills WHERE vault=?", vault)!.n as number;

  /** Newest first. `before`: the last one of the page before. */
  fillPage = (
    vault: string,
    limit: number,
    before?: { idx: number; digest: string },
    productId?: number,
  ): FillRow[] =>
    this.all(
      `SELECT * FROM fills WHERE vault=? ${before ? "AND (idx<? OR (idx=? AND digest<?))" : ""} ${productId === undefined ? "" : "AND product_id=?"} ORDER BY idx DESC, digest DESC LIMIT ?`,
      vault,
      ...(before ? [before.idx, before.idx, before.digest] : []),
      ...(productId === undefined ? [] : [productId]),
      limit,
    ).map(toFill);

  /** Funding as Nado booked it: positive when the vault received it. */
  addFundingPaid = (
    vault: string,
    productId: number,
    idx: number,
    time: number,
    amountX18: bigint,
  ): boolean =>
    this.run(
      "INSERT OR IGNORE INTO funding_paid VALUES (?,?,?,?,?)",
      vault,
      productId,
      idx,
      time,
      amountX18.toString(),
    ) > 0;

  fundingPaidSince = (vault: string, productId: number, sec: number): bigint =>
    this.all(
      "SELECT amount FROM funding_paid WHERE vault=? AND product_id=? AND time>=?",
      vault,
      productId,
      sec,
    ).reduce((t, r) => t - BigInt(r.amount as string), 0n);

  fillsSince = (vault: string, sec: number): FillRow[] =>
    this.all("SELECT * FROM fills WHERE vault=? AND time>=? ORDER BY idx", vault, sec).map(toFill);

  fill = (vault: string, idx: number, digest: string): FillRow | null => {
    const r = this.get("SELECT * FROM fills WHERE vault=? AND idx=? AND digest=?", vault, idx, digest);
    return r ? toFill(r) : null;
  };

  hasFill = (vault: string, idx: number, digest: string): boolean =>
    this.get("SELECT 1 x FROM fills WHERE vault=? AND idx=? AND digest=?", vault, idx, digest) !== undefined;

  filledOf = (vault: string, digest: string): bigint =>
    this.all("SELECT base FROM fills WHERE vault=? AND digest=?", vault, digest).reduce(
      (t, r) => t + BigInt(r.base as string),
      0n,
    );

  addPrice = (productId: number, ms: number, oracle: bigint, mid: bigint | null = null): void => {
    this.run(
      "INSERT INTO prices (product_id,ms,oracle,mid) VALUES (?,?,?,?) ON CONFLICT(product_id,ms) DO UPDATE SET mid=COALESCE(excluded.mid,mid)",
      productId,
      ms,
      oracle.toString(),
      mid?.toString() ?? null,
    );
  };

  prices = (productId: number, fromMs: number, toMs: number): PriceRow[] =>
    this.all(
      "SELECT ms, oracle, mid FROM prices WHERE product_id=? AND ms BETWEEN ? AND ? ORDER BY ms",
      productId,
      fromMs,
      toMs,
    ).map((r) => ({
      ms: r.ms as number,
      oracle: BigInt(r.oracle as string),
      mid: r.mid ? BigInt(r.mid as string) : null,
    }));

  /**
   * `perf`: as the contract judges it, with the fee not charged yet still in it. `net`: without; null in rows
   * from before it was recorded.
   */
  addEquity = (
    vault: string,
    time: number,
    equity: bigint,
    sharePrice: bigint,
    perf: bigint,
    net = perf,
  ): void => {
    this.run(
      "INSERT OR IGNORE INTO equity (vault,time,equity,share_price,perf,net) VALUES (?,?,?,?,?,?)",
      vault,
      time,
      equity.toString(),
      sharePrice.toString(),
      perf.toString(),
      net.toString(),
    );
  };

  /** The last record up to `time`, else the first after it. */
  equityAt = (vault: string, time: number): bigint | null => {
    const r =
      this.get(
        "SELECT equity FROM equity WHERE vault=? AND time<=? ORDER BY time DESC LIMIT 1",
        vault,
        time,
      ) ?? this.get("SELECT equity FROM equity WHERE vault=? AND time>? ORDER BY time LIMIT 1", vault, time);
    return r ? BigInt(r.equity as string) : null;
  };

  /** The last record up to `time`, and when it was made. */
  equityRecord = (vault: string, time: number): { time: number; equity: bigint } | null => {
    const r = this.get(
      "SELECT time, equity FROM equity WHERE vault=? AND time<=? ORDER BY time DESC LIMIT 1",
      vault,
      time,
    );
    return r ? { time: r.time as number, equity: BigInt(r.equity as string) } : null;
  };

  equitySince = (
    vault: string,
    from: number,
    to = 2 ** 40,
  ): { time: number; equity: bigint; sharePrice: bigint; perf: bigint; net: bigint | null }[] =>
    this.all(
      "SELECT * FROM equity WHERE vault=? AND time BETWEEN ? AND ? ORDER BY time",
      vault,
      from,
      to,
    ).map((r) => ({
      time: r.time as number,
      equity: BigInt(r.equity as string),
      sharePrice: BigInt(r.share_price as string),
      perf: BigInt(r.perf as string),
      net: r.net ? BigInt(r.net as string) : null,
    }));

  /** Never throws: what it tells about matters more than the telling. */
  alert = (time: number, vault: string | null, code: string, message: string): boolean => {
    try {
      return this.addAlert(time, vault, code, message);
    } catch (e) {
      log.error("an alert could not be stored", { vault, code, message, error: errText(e) });
      return true;
    }
  };

  private addAlert = (time: number, vault: string | null, code: string, message: string): boolean => {
    // the same alert once an hour is enough
    if (
      this.get(
        "SELECT 1 x FROM alerts WHERE vault IS ? AND code=? AND message=? AND time>?",
        vault,
        code,
        message,
        time - 3600,
      )
    )
      return false;
    this.run("INSERT INTO alerts (time,vault,code,message) VALUES (?,?,?,?)", time, vault, code, message);
    return true;
  };

  /** `without`: codes to leave out. */
  alerts = (
    vault: string | null,
    limit: number,
    without: readonly string[] = [],
  ): { time: number; vault: string | null; code: string; message: string }[] =>
    this.all(
      `SELECT time,vault,code,message FROM alerts WHERE ${vault ? "vault=?" : "1"} AND code NOT IN (${without.map(() => "?")}) ORDER BY id DESC LIMIT ?`,
      ...(vault ? [vault] : []),
      ...without,
      limit,
    ) as { time: number; vault: string | null; code: string; message: string }[];

  /**
   * Fees the keeper has allowed vaults to take from it. Counted when allowed, not when taken, so a crash
   * cannot hide any.
   */
  addFeeSpend = (vault: string, ms: number, amount: bigint): void => {
    this.run("INSERT INTO fee_spend (vault,ms,amount) VALUES (?,?,?)", vault, ms, amount.toString());
  };

  dropLastFeeSpend = (vault: string): void => {
    this.run("DELETE FROM fee_spend WHERE id=(SELECT MAX(id) FROM fee_spend WHERE vault=?)", vault);
  };

  feeSpent = (sinceMs: number, vault?: string): bigint =>
    this.all(
      `SELECT amount FROM fee_spend WHERE ms>? ${vault ? "AND vault=?" : ""}`,
      sinceMs,
      ...(vault ? [vault] : []),
    ).reduce((t, r) => t + BigInt(r.amount as string), 0n);

  addEvent = (e: EventRow): void => {
    this.run(
      "INSERT OR IGNORE INTO events VALUES (?,?,?,?,?,?,?,?,?,?)",
      e.block,
      e.logIndex,
      e.address,
      e.vault,
      e.name,
      JSON.stringify(e.args),
      e.tx,
      e.time,
      e.account,
      e.epoch,
    );
  };

  events = (f: {
    vault?: string;
    address?: string;
    names?: string[];
    account?: string;
    limit: number;
    before?: { block: number; logIndex: number };
    asc?: boolean;
  }): EventRow[] => {
    const w: string[] = ["1=1"],
      p: SQLInputValue[] = [];
    if (f.vault) {
      w.push("vault=?");
      p.push(f.vault);
    }
    if (f.address) {
      w.push("address=?");
      p.push(f.address);
    }
    if (f.names) {
      w.push(`name IN (${f.names.map(() => "?").join(",")})`);
      p.push(...f.names);
    }
    if (f.account) {
      w.push("account=?");
      p.push(f.account);
    }
    if (f.before) {
      w.push(`(block,log_index) ${f.asc ? ">" : "<"} (?,?)`);
      p.push(f.before.block, f.before.logIndex);
    }
    const dir = f.asc ? "ASC" : "DESC";
    return this.all(
      `SELECT * FROM events WHERE ${w.join(" AND ")} ORDER BY block ${dir}, log_index ${dir} LIMIT ?`,
      ...p,
      f.limit,
    ).map(toEvent);
  };

  /** Newest first. */
  recentEvents = (names: string[], fromSec: number): EventRow[] =>
    this.all(
      `SELECT * FROM events WHERE name IN (${names.map(() => "?").join(",")}) AND time>=? ORDER BY block DESC, log_index DESC`,
      ...names,
      fromSec,
    ).map(toEvent);

  addBoost = (b: {
    block: number;
    logIndex: number;
    manager: string;
    vault: string;
    power: number;
    startedAt: number;
    endsAt: number;
  }): void => {
    this.run(
      "INSERT OR IGNORE INTO boosts VALUES (?,?,?,?,?,?,?)",
      b.block,
      b.logIndex,
      b.manager,
      b.vault,
      b.power,
      b.startedAt,
      b.endsAt,
    );
  };

  /** Boosts that run at this second, oldest first. */
  boostsAt = (
    manager: string,
    sec: number,
  ): { vault: string; power: number; startedAt: number; endsAt: number }[] =>
    this.all(
      "SELECT * FROM boosts WHERE manager=? AND ends>? AND started<=? ORDER BY block, log_index",
      manager,
      sec,
      sec,
    ).map((r) => ({
      vault: r.vault as string,
      power: r.power as number,
      startedAt: r.started as number,
      endsAt: r.ends as number,
    }));

  // --- traders
  private toLink = (r: Row | undefined): XLinkRow | null =>
    r
      ? {
          trader: r.trader as Address,
          handle: r.handle as string,
          handleKey: r.handle_key as string | null,
          xId: r.x_id as string | null,
          tweetId: r.tweet_id as string,
          verifiedMs: r.verified_ms as number,
          checkedMs: r.checked_ms as number,
          misses: r.misses as number,
          conflict: r.conflict === 1,
        }
      : null;

  xLink = (trader: string): XLinkRow | null =>
    this.toLink(this.get("SELECT * FROM x_links WHERE trader=?", trader));

  xLinkByHandle = (key: string, except: string): XLinkRow | null =>
    this.toLink(this.get("SELECT * FROM x_links WHERE handle_key=? AND trader<>?", key, except));

  xLinkByTweet = (id: string, except: string): XLinkRow | null =>
    this.toLink(this.get("SELECT * FROM x_links WHERE tweet_id=? AND trader<>?", id, except));

  xLinksById = (xId: string): XLinkRow[] =>
    this.all("SELECT * FROM x_links WHERE x_id=?", xId).map((r) => this.toLink(r)!);

  /**
   * Not looked at since `beforeMs`; those missing once since `missedMs`, so that it is soon known whether
   * they are gone.
   */
  xLinksDue = (beforeMs: number, missedMs: number, limit: number): XLinkRow[] =>
    this.all(
      "SELECT * FROM x_links WHERE checked_ms<? OR (misses=1 AND checked_ms<?) ORDER BY checked_ms LIMIT ?",
      beforeMs,
      missedMs,
      limit,
    ).map((r) => this.toLink(r)!);

  /** `what` goes into the history when something changed that people should be able to look up. */
  saveXLink = (l: XLinkRow, what: string | null): void => {
    this.run(
      "INSERT INTO x_links VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(trader) DO UPDATE SET handle=excluded.handle, handle_key=excluded.handle_key, x_id=excluded.x_id, tweet_id=excluded.tweet_id, verified_ms=excluded.verified_ms, checked_ms=excluded.checked_ms, misses=excluded.misses, conflict=excluded.conflict",
      l.trader,
      l.handle,
      l.handleKey,
      l.xId,
      l.tweetId,
      l.verifiedMs,
      l.checkedMs,
      l.misses,
      +l.conflict,
    );
    if (what)
      this.run(
        "INSERT INTO x_history (trader,handle,x_id,tweet_id,what,ms) VALUES (?,?,?,?,?,?)",
        l.trader,
        l.handle,
        l.xId,
        l.tweetId,
        what,
        l.checkedMs,
      );
  };

  dropXLink = (trader: string, ms: number): void => {
    this.run(
      "INSERT INTO x_history (trader,handle,x_id,tweet_id,what,ms) SELECT trader,handle,x_id,tweet_id,'unlinked',? FROM x_links WHERE trader=?",
      ms,
      trader,
    );
    this.run("DELETE FROM x_links WHERE trader=?", trader);
  };

  previousHandles = (trader: string, current: string): string[] =>
    [
      ...new Set(
        this.all("SELECT handle FROM x_history WHERE trader=? ORDER BY id", trader).map(
          (r) => r.handle as string,
        ),
      ),
    ].filter((h) => h.toLowerCase() !== current.toLowerCase());

  /** Whether this X account has ever belonged to a wallet that is refused now. */
  refusedByX = (handleKey: string, xId: string | null, except: string): boolean =>
    this.get(
      "SELECT 1 x FROM x_history h JOIN trader_decisions d ON d.trader=h.trader AND d.decision='refuse' WHERE h.trader<>? AND (CASE WHEN h.x_id IS NOT NULL AND ? IS NOT NULL THEN h.x_id=? ELSE lower(h.handle)=? END) LIMIT 1",
      except,
      xId,
      xId,
      handleKey,
    ) !== undefined;

  traderData = <T>(kind: "nado" | "ethos" | "avatar", key: string): { data: T; at: number } | null => {
    const r = this.get("SELECT data, ms FROM trader_data WHERE kind=? AND key=?", kind, key);
    return r ? { data: JSON.parse(r.data as string) as T, at: r.ms as number } : null;
  };

  saveTraderData = (kind: "nado" | "ethos" | "avatar", key: string, data: unknown, ms: number): void => {
    this.run(
      "INSERT INTO trader_data VALUES (?,?,?,?) ON CONFLICT(kind,key) DO UPDATE SET data=excluded.data, ms=excluded.ms",
      kind,
      key,
      JSON.stringify(data),
      ms,
    );
  };

  /**
   * Anybody can ask about any wallet; what was found is kept for long only for those who linked an account or
   * have a vault.
   */
  pruneTraderData = (strangersMs: number, allMs: number): void => {
    this.run(
      "DELETE FROM trader_data WHERE ms<? OR (ms<? AND kind='nado' AND key NOT IN (SELECT trader FROM x_links UNION SELECT trader FROM vaults))",
      allMs,
      strangersMs,
    );
  };

  traderDecision = (trader: string): { decision: "approve" | "refuse"; ms: number } | null =>
    (this.get("SELECT decision, ms FROM trader_decisions WHERE trader=?", trader) as
      | { decision: "approve" | "refuse"; ms: number }
      | undefined) ?? null;

  setTraderDecision = (trader: string, d: "approve" | "refuse" | null, ms: number): void => {
    d
      ? this.run(
          "INSERT INTO trader_decisions VALUES (?,?,?) ON CONFLICT(trader) DO UPDATE SET decision=excluded.decision, ms=excluded.ms",
          trader,
          d,
          ms,
        )
      : this.run("DELETE FROM trader_decisions WHERE trader=?", trader);
  };

  addVaultApproval = (
    tradingKey: string,
    trader: string,
    origin: string,
    rules: unknown,
    ms: number,
  ): void => {
    this.run(
      "INSERT INTO vault_approvals VALUES (?,?,?,?,?) ON CONFLICT(trading_key) DO UPDATE SET origin=excluded.origin, rules=excluded.rules, ms=excluded.ms",
      tradingKey,
      trader,
      origin,
      JSON.stringify(rules),
      ms,
    );
  };

  vaultApproval = (tradingKey: string): { origin: string; ms: number } | null =>
    (this.get("SELECT origin, ms FROM vault_approvals WHERE trading_key=?", tradingKey) as
      | { origin: string; ms: number }
      | undefined) ?? null;

  addAdminLog = (a: AdminLogRow): void => {
    this.run(
      "INSERT INTO admin_log (ms,action,subject,params,reason,owner) VALUES (?,?,?,?,?,?)",
      a.ms,
      a.action,
      a.subject,
      a.params,
      a.reason,
      a.owner,
    );
  };

  adminLog = (limit: number): AdminLogRow[] =>
    this.all(
      "SELECT ms,action,subject,params,reason,owner FROM admin_log ORDER BY id DESC LIMIT ?",
      limit,
    ).map((r) => ({ ...r }) as unknown as AdminLogRow);

  /**
   * The share price net of the performance fee, as watched since `from`, for ranking only: plain numbers are
   * exact enough.
   */
  performance = (
    vault: string,
    from: number,
  ): {
    firstTime: number;
    lastTime: number;
    first: number;
    last: number;
    observedDays: number;
    averageEquity: number;
    hours: { hi: number; lo: number }[];
  } | null => {
    const at = (dir: string): Row | undefined =>
        this.get(
          `SELECT time, CAST(COALESCE(net, perf) AS REAL) p FROM equity WHERE vault=? AND time>=? ORDER BY time ${dir} LIMIT 1`,
          vault,
          from,
        ),
      a = at("ASC"),
      b = at("DESC");
    if (!a || !b) return null;
    const hours = this.all(
      "SELECT time/3600 h, MAX(CAST(COALESCE(net, perf) AS REAL)) hi, MIN(CAST(COALESCE(net, perf) AS REAL)) lo, AVG(CAST(equity AS REAL)) e FROM equity WHERE vault=? AND time>=? GROUP BY h ORDER BY h",
      vault,
      from,
    );
    return {
      firstTime: a.time as number,
      lastTime: b.time as number,
      first: a.p as number,
      last: b.p as number,
      observedDays: new Set(hours.map((x) => Math.floor((x.h as number) / 24))).size,
      averageEquity: hours.reduce((t, x) => t + (x.e as number), 0) / hours.length,
      hours: hours.map((x) => ({ hi: x.hi as number, lo: x.lo as number })),
    };
  };

  tradingDays = (vault: string, from: number): number =>
    this.get("SELECT COUNT(DISTINCT time/86400) n FROM fills WHERE vault=? AND time>=?", vault, from)!
      .n as number;

  prune = (nowMs: number): void => {
    this.run("DELETE FROM prices WHERE ms<?", nowMs - 2 * 86400_000);
    this.run("DELETE FROM funding WHERE hour<?", Math.floor(nowMs / 3600_000) - 31 * 24);
    this.run("DELETE FROM rejections WHERE created_ms<?", nowMs - 30 * 86400_000);
    // These guard messages that are valid for minutes at most.
    this.run(
      "DELETE FROM nonces WHERE scope>='access:' AND scope<'access;' AND created_ms<?",
      nowMs - 86400_000,
    );
    this.run("DELETE FROM fee_spend WHERE ms<?", nowMs - 30 * 86400_000);
  };
}
