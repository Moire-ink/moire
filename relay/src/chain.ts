/**
 * Ink access: several free RPCs with failover, typed reads of the platform contracts, and simulated-then-sent
 * keeper transactions.
 */
import {
  createPublicClient,
  decodeErrorResult,
  defineChain,
  encodeFunctionData,
  erc20Abi,
  fallback,
  http,
  keccak256,
  parseAbi,
  parseEventLogs,
  type Address,
  type Hex,
  type Log,
  type PublicClient,
  type Transport,
} from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import type { Db } from "./db.ts";
import { errText, log } from "./log.ts";
import { min, pos } from "./units.ts";

export const vaultAbi = parseAbi([
  "struct Config { address trader; address tradingKey; uint16 performanceFeeBps; uint16 maxDrawdownBps; uint16 minTraderShareBps; uint32 maxLeverageX100; bool isPrivate; bool allMarkets; bool depositsPaused; string name; string symbol; string metadataURI; }",
  "event DepositRequested(address indexed account, uint256 indexed epoch, uint256 assets)",
  "event DepositCancelled(address indexed account, uint256 indexed epoch, uint256 assets)",
  "event RedeemRequested(address indexed account, uint256 indexed epoch, uint256 shares)",
  "event RedeemCancelled(address indexed account, uint256 indexed epoch, uint256 shares)",
  "event EpochSettled(uint256 indexed epoch, uint256 nav, uint256 sharePrice, uint256 feeShares)",
  "event WithdrawalSubmitted(uint256 indexed epoch, uint256 assets)",
  "event Claimed(address indexed account, uint256 shares, uint256 assets)",
  "event StatusChanged(uint8 status)",
  "event RedemptionPaid(uint256 indexed epoch, uint256 shares, uint256 assets, uint256 fees)",
  "event EmergencySignerLinked(address indexed signer)",
  "event EmergencySignerRemoved()",
  "event DepositsPausedChanged(address indexed by, bool paused)",
  "event PerformanceFeeLowered(uint16 newFeeBps)",
  "event PerformanceFeeRaised(uint16 newFeeBps)",
  "event AutoExitSet(address indexed account, uint256 stopLossPrice, uint256 takeProfitPrice)",
  "event RiskTightened(uint32 maxLeverageX100, bool allMarkets, uint32[] allowedProducts)",
  "function finishSetup()",
  "function activate()",
  "function settle()",
  "function retryWithdrawal()",
  "function triggerDrawdownStop()",
  "function triggerAutoExit(address account)",
  "function config() view returns (Config)",
  "function allowedProducts() view returns (uint32[])",
  "function status() view returns (uint8)",
  "function subaccount() view returns (bytes32)",
  "function nav() view returns (uint256)",
  "function sharePrice() view returns (uint256)",
  "function highWaterMark() view returns (uint256)",
  "function capacity() view returns (uint256 cap, uint256 remaining)",
  "function currentEpoch() view returns (uint256)",
  "function totalPending() view returns (uint256 depositAssets, uint256 redeemShares)",
  "function nadoInFlight() view returns (bool)",
  "function epochTimes() view returns (uint256 cutoff, uint256 end, uint256 publicFrom)",
  "function oldestRedemption() view returns (uint256 epoch, uint256 unpaidShares, uint256 maturedAt)",
  "function reservedAssets() view returns (uint256)",
  "function receivable(uint256 balances) view returns (uint256)",
  "function claimable(address account) view returns (uint256 shares, uint256 assets)",
  "function pendingDeposit(address account) view returns (uint256)",
  "function pendingRedeem(address account) view returns (uint256 shares)",
]);

/** Reverts of the vault itself. Anything else (e.g. from USDT0) is reported as text. */
const vaultErrors = parseAbi([
  "error Unauthorized()",
  "error WrongStatus()",
  "error InFlight()",
  "error NotReady()",
  "error StalePrice()",
  "error ZeroAmount()",
  "error RequestLocked()",
  "error NotTriggered()",
  "error NothingToWithdraw()",
  "error TraderShareTooLow()",
]);

export const VAULT_ERRORS: ReadonlySet<string> = new Set(vaultErrors.map((e) => e.name));

export const factoryAbi = parseAbi([
  "event VaultCreated(address indexed vault, address indexed trader, address tradingKey, address setupKey)",
  "function levelManager() view returns (address)",
  "function admin() view returns (address)",
  "function quote() view returns (address)",
  "function relaySigner() view returns (address)",
  "function clearinghouse() view returns (address)",
]);

export const levelAbi = parseAbi([
  "event LevelUpgraded(address indexed vault, uint8 level, address indexed token, uint256 paid, uint256 burned)",
  "event LevelAdded(uint8 indexed level, uint256 cap, uint256 price)",
  "event TokenChanged(address indexed token, uint256[] prices)",
  "event PriceChanged(uint8 indexed level, uint256 price)",
  "event FeeRaiseScheduled(address indexed vault, uint16 currentFeeBps, uint16 newFeeBps, uint64 effectiveAt, address indexed token, uint256 paid, uint256 burned)",
  "event FeeRaiseCancelled(address indexed vault, uint16 newFeeBps)",
  "event FeeRaisePriceChanged(uint256 price)",
  "event FeeRaiseDelayChanged(uint64 delay)",
  "function feeOf(address vault) view returns (uint16 currentFeeBps, uint16 pendingFeeBps, uint64 effectiveAt)",
  "function levelOf(address vault) view returns (uint8)",
  "function levelCount() view returns (uint8)",
  "function capOfLevel(uint8 level) view returns (uint256)",
]);

/** Paid places in the showcase. Nothing in the relay but the public list reads them. */
export const boostAbi = parseAbi([
  "event Boosted(address indexed vault, address indexed trader, uint32 power, uint64 startedAt, uint64 endsAt, address indexed token, uint256 paid, uint256 burned)",
]);

export const adminAbi = parseAbi([
  "function owner() view returns (address)",
  "function isKeeper(address account) view returns (bool)",
]);

/** Nado's Endpoint has no usable getter for the linked signer: getLinkedSigner() reverts on mainnet. */
export const endpointAbi = parseAbi([
  "function isOrderSigner(bytes32 subaccount, address signer) view returns (bool)",
]);

const erc1271Abi = parseAbi([
  "function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)",
]);

const clearinghouseAbi = parseAbi(["function getSlowModeFee() view returns (uint256)"]);

export const eventAbi = [...vaultAbi, ...factoryAbi, ...levelAbi, ...boostAbi].filter(
  (x) => x.type === "event",
);

export const STATUS = ["Setup", "Active", "Closing", "Closed"] as const;
export type VaultStatus = (typeof STATUS)[number];

export type KeeperCall =
  | { fn: "finishSetup" | "activate" | "settle" | "retryWithdrawal" | "triggerDrawdownStop" }
  | { fn: "triggerAutoExit"; account: Address }
  /**
   * USDT0.approve(vault, amount) by the keeper, for the fee that retryWithdrawal() takes from its caller when
   * the vault has no cash.
   */
  | { fn: "approveFee"; amount: bigint };

export interface VaultSnapshot {
  timeMs: number;
  status: VaultStatus;
  trader: Address;
  tradingKey: Address;
  maxDrawdownBps: number;
  maxLeverageX100: number;
  /** What it may trade now, always spelled out: empty is nothing at all. */
  allowedProducts: number[];
  /** The list is Nado's own and grows with it. */
  allMarkets?: boolean;
  subaccount: Hex;
  nav: bigint;
  sharePrice: bigint;
  highWaterMark: bigint;
  cap: bigint;
  remaining: bigint;
  pendingDepositAssets: bigint;
  pendingRedeemShares: bigint;
  inFlight: boolean;
  level: number;
  /** Unpaid shares of the oldest settled redemption batch. */
  queuedShares: bigint;
  /** The epoch priced by the next settle. */
  currentEpoch: number;
  /** From this second on, requests of the current epoch cannot be cancelled. */
  cutoffSec: number;
  /** USDT0 inside the vault contract that belongs to the vault itself. */
  cash: bigint;
  /**
   * Nado's withdrawal fees that the oldest settled batch (`queuedShares`) has caused and not given back.
   * `nav` counts them, but at most a tenth of what those shares are worth; this is the figure without that
   * limit. While `inFlight` it may include a deposit on its way to Nado.
   */
  receivable: bigint;
  /** By the trader or the guardian. */
  depositsPaused: boolean;
  name?: string;
  isPrivate?: boolean;
  /** The performance fee in force, and an announced raise that no settlement has applied yet. */
  feeBps: number;
  raise: { bps: number; effectiveAt: number } | null | "unknown";
}

/** What a wallet has in a vault. */
export interface Holding {
  shares: bigint;
  pendingRedeemShares: bigint;
  pendingDepositAssets: bigint;
}

/**
 * A vault whose own figures cannot be computed on chain, although the RPC answers. `known`: the rest of its
 * state, with zeros in place of what is missing.
 */
export class UnreadableVault extends Error {
  readonly known: VaultSnapshot;

  constructor(what: string[], known: VaultSnapshot) {
    super(`vault.${what.join("(), vault.")}() could not be read`);
    this.known = known;
  }
}

/** Ink takes no transaction with a higher gas limit than this, although its blocks hold more. */
export const MAX_TX_GAS = 2n ** 24n;

/** The reason simulate() gives for a while after a call turned out to need more. */
export const GAS_TOO_HIGH = "GasTooHigh",
  GAS_ALERT = "GAS_TOO_HIGH";

const GAS_RETRY_MS = 600_000;

/** What the rest of the relay needs from the chain. Tests replace it. */
export interface Chain {
  snapshot(vault: Address): Promise<VaultSnapshot>;
  owner(): Promise<Address>;
  isOrderSigner(endpoint: Address, sub: Hex, key: Address): Promise<boolean>;
  /**
   * null = would succeed; otherwise the revert reason: the name of the vault's own error, or text. Throws
   * when the chain cannot be reached.
   */
  simulate(vault: Address, call: KeeperCall): Promise<string | null>;
  send(vault: Address, call: KeeperCall): Promise<Hex | null>;
  /**
   * Whether a call that simulate() refused is refused by a second RPC too, or needs more gas than allowed.
   * Throws without an answer that can be relied on.
   */
  refused(vault: Address, call: KeeperCall): Promise<boolean>;
  /**
   * Shares of each account, including settled deposits not claimed yet. Null where the vault gave no answer.
   * One request.
   */
  shareBalances(vault: Address, accounts: Address[]): Promise<(bigint | null)[]>;
  /** What one account has in each of these vaults. Null where a vault gave no answer. */
  holdings(account: Address, vaults: Address[]): Promise<(Holding | null)[]>;
  /** Nado's slow-mode fee, and the keeper's USDT0 and its allowance for this vault. */
  feeFunds(vault: Address): Promise<{ fee: bigint; balance: bigint; allowance: bigint }>;
  verify(address: Address, hash: Hex, signature: Hex): Promise<boolean>;
  keeperInfo(): Promise<{
    address: Address;
    authorised: boolean;
    balanceWei: bigint;
    quoteBalance: bigint;
    relaySigner: Address;
  }>;
  rpcHealth(): Promise<
    { url: string; ok: boolean; latencyMs: number | null; block: number | null; lastError: string | null }[]
  >;
}

/** `receivable()` of so large a vault is not limited by the worth of the waiting shares. */
const NO_LIMIT = 2n ** 200n;
/** What the vault works out from Nado's contracts at every call. */
const VALUES: ReadonlySet<string> = new Set(["nav", "sharePrice", "capacity"]);
const LOG_RANGE: Record<string, number> = { "rpc-qnd.inkonchain.com": 10_000 };

export interface RpcNode {
  url: string;
  client: PublicClient;
  logRange: number;
}

const host = (u: string): string => {
  try {
    return new URL(u).origin;
  } catch {
    return "invalid";
  }
};

const isRevert = (e: unknown): boolean => {
  for (let x = e as { name?: string; cause?: unknown } | undefined; x; x = x.cause as typeof x)
    if (
      x.name === "ExecutionRevertedError" ||
      x.name === "ContractFunctionRevertedError" ||
      x.name === "RawContractError"
    )
      return true;
  return /execution reverted/i.test(errText(e));
};

/** A node that already knows the limit says so instead of giving an estimate. */
const overLimit = (e: unknown): boolean => {
  for (let x = e as { message?: string; cause?: unknown } | undefined; x; x = x.cause as typeof x)
    if (
      /gas required exceeds allowance|exceeds (the )?(maximum|max|cap)[^.]{0,40}gas|transaction gas limit too high/i.test(
        x.message ?? "",
      )
    )
      return true;
  return false;
};

/** The vault's error name from anywhere in viem's chain of causes. */
const vaultError = (e: unknown): string | null => {
  for (let x = e as { data?: unknown; cause?: unknown } | undefined; x; x = x.cause as typeof x) {
    const d = typeof x.data === "object" && x.data !== null ? (x.data as { data?: unknown }).data : x.data;
    if (typeof d === "string" && /^0x[0-9a-f]{8}/i.test(d))
      try {
        return decodeErrorResult({ abi: vaultErrors, data: d as Hex }).errorName;
      } catch {
        /* not the vault's */
      }
  }
  return null;
};

export class InkChain implements Chain {
  readonly client: PublicClient;
  readonly nodes: RpcNode[];
  private readonly factory: Address;
  private readonly keeper: PrivateKeyAccount;
  private readonly db: Db;
  private readonly dryRun: boolean;
  private readonly chainId: number;
  private sending: Promise<unknown> = Promise.resolve();
  /** Calls that need too much gas, until when they are not tried again. */
  private readonly heavy = new Map<string, number>();

  constructor(o: {
    chainId: number;
    rpcUrls: string[];
    factory: Address;
    keeper: PrivateKeyAccount;
    db: Db;
    dryRun: boolean;
  }) {
    const chain = defineChain({
      id: o.chainId,
      name: "Ink",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: o.rpcUrls } },
      contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
    });
    const t = (u: string): Transport => http(u, { timeout: 8000, retryCount: 1 });
    this.client = createPublicClient({
      chain,
      transport: fallback(o.rpcUrls.map(t), { retryCount: 1 }),
    }) as PublicClient;
    this.nodes = o.rpcUrls.map((url) => ({
      url,
      client: createPublicClient({ chain, transport: t(url) }) as PublicClient,
      logRange: LOG_RANGE[new URL(url).hostname] ?? 1000,
    }));
    this.factory = o.factory;
    this.keeper = o.keeper;
    this.db = o.db;
    this.dryRun = o.dryRun;
    this.chainId = o.chainId;
  }

  levelManager = (): Promise<Address> =>
    this.client.readContract({ address: this.factory, abi: factoryAbi, functionName: "levelManager" });

  private quote = (): Promise<Address> =>
    this.client.readContract({ address: this.factory, abi: factoryAbi, functionName: "quote" });

  private admin = (): Promise<Address> =>
    this.client.readContract({ address: this.factory, abi: factoryAbi, functionName: "admin" });

  /**
   * Asks every RPC on its own and returns what two of them (from different hosts) agree on. Used where a
   * single lying RPC could hand somebody else's rights to an attacker. No agreement is an error, never a
   * guess. With one RPC configured there is nobody to compare with.
   */
  private async agreed<T extends string>(what: string, read: (c: PublicClient) => Promise<T>): Promise<T> {
    const origin = (n: RpcNode): string => new URL(n.url).host,
      need = Math.min(2, new Set(this.nodes.map(origin)).size);
    return new Promise<T>((resolve, reject) => {
      const votes = new Map<T, Set<string>>();
      let left = this.nodes.length,
        last = "";
      for (const n of this.nodes)
        read(n.client)
          .then(
            (v) => {
              const hosts = votes.get(v) ?? new Set<string>();
              hosts.add(origin(n));
              votes.set(v, hosts);
              if (hosts.size >= need) resolve(v);
            },
            (e: unknown) => {
              last = errText(e).slice(0, 200);
            },
          )
          .finally(() => {
            if (--left === 0) reject(new Error(`the RPCs do not agree on ${what}${last ? `: ${last}` : ""}`));
          });
    });
  }

  /** Never cached: ownership can move in any block. */
  owner = (): Promise<Address> =>
    this.agreed("the owner", async (c) => {
      const admin = await c.readContract({ address: this.factory, abi: factoryAbi, functionName: "admin" });
      return (
        await c.readContract({ address: admin, abi: adminAbi, functionName: "owner" })
      ).toLowerCase() as Address;
    });

  async snapshot(vault: Address): Promise<VaultSnapshot> {
    const v = { address: vault, abi: vaultAbi } as const;
    const [lm, quote] = await Promise.all([this.levelManager(), this.quote()]);
    const [
      config,
      products,
      status,
      sub,
      nav,
      price,
      hwm,
      cap,
      pend,
      fly,
      level,
      times,
      oldest,
      reserved,
      balance,
      epoch,
      fee,
      receivable,
    ] = await this.client.multicall({
      allowFailure: true,
      contracts: [
        { ...v, functionName: "config" },
        { ...v, functionName: "allowedProducts" },
        { ...v, functionName: "status" },
        { ...v, functionName: "subaccount" },
        { ...v, functionName: "nav" },
        { ...v, functionName: "sharePrice" },
        { ...v, functionName: "highWaterMark" },
        { ...v, functionName: "capacity" },
        { ...v, functionName: "totalPending" },
        { ...v, functionName: "nadoInFlight" },
        { address: lm, abi: levelAbi, functionName: "levelOf", args: [vault] },
        { ...v, functionName: "epochTimes" },
        { ...v, functionName: "oldestRedemption" },
        { ...v, functionName: "reservedAssets" },
        { address: quote, abi: erc20Abi, functionName: "balanceOf", args: [vault] },
        { ...v, functionName: "currentEpoch" },
        { address: lm, abi: levelAbi, functionName: "feeOf", args: [vault] },
        { ...v, functionName: "receivable", args: [NO_LIMIT] },
      ],
    });
    const st = STATUS[status.status === "success" ? status.result : -1];
    if (!st || config.status !== "success" || products.status !== "success" || sub.status !== "success")
      throw new Error("vault state could not be read");
    // Before activation the money views may revert; afterwards missing numbers must stop us.
    // A revert is an answer: the vault's value cannot be computed. Anything else is the RPC's fault.
    const broken: string[] = [];
    const n = <T>(
      x: { status: "success"; result: T } | { status: "failure"; error: Error },
      name: string,
      d: T,
    ): T => {
      if (x.status === "success") return x.result;
      if (st === "Setup") return d;
      if (VALUES.has(name) && isRevert(x.error)) {
        broken.push(name);
        return d;
      }
      throw new Error(`vault.${name}() could not be read`);
    };
    const [c, r] = n(cap, "capacity", [0n, 0n] as const),
      [pd, pr] = n(pend, "totalPending", [0n, 0n] as const);
    const snap: VaultSnapshot = {
      timeMs: Date.now(),
      status: st,
      trader: config.result.trader.toLowerCase() as Address,
      tradingKey: config.result.tradingKey.toLowerCase() as Address,
      maxDrawdownBps: config.result.maxDrawdownBps,
      maxLeverageX100: config.result.maxLeverageX100,
      allowedProducts: [...products.result],
      allMarkets: config.result.allMarkets,
      subaccount: sub.result,
      nav: n(nav, "nav", 0n),
      sharePrice: n(price, "sharePrice", 0n),
      highWaterMark: n(hwm, "highWaterMark", 0n),
      cap: c,
      remaining: r,
      pendingDepositAssets: pd,
      pendingRedeemShares: pr,
      inFlight: n(fly, "nadoInFlight", true),
      level: level.status === "success" ? level.result : 0,
      depositsPaused: config.result.depositsPaused,
      name: config.result.name,
      isPrivate: config.result.isPrivate,
      feeBps: config.result.performanceFeeBps,
      raise:
        fee.status !== "success"
          ? "unknown"
          : fee.result[1]
            ? { bps: fee.result[1], effectiveAt: Number(fee.result[2]) }
            : null,
      currentEpoch: Number(n(epoch, "currentEpoch", 0n)),
      cutoffSec: Number(n(times, "epochTimes", [0n, 0n, 0n] as const)[0]),
      queuedShares: n(oldest, "oldestRedemption", [0n, 0n, 0n] as const)[1],
      cash: pos(n(balance, "cash", 0n) - n(reserved, "reservedAssets", 0n)),
      receivable: n(receivable, "receivable", 0n),
    };
    if (broken.length) throw new UnreadableVault(broken, snap);
    return snap;
  }

  isOrderSigner = (endpoint: Address, sub: Hex, key: Address): Promise<boolean> =>
    this.client.readContract({
      address: endpoint,
      abi: endpointAbi,
      functionName: "isOrderSigner",
      args: [sub, key],
    });

  async shareBalances(vault: Address, accounts: Address[]): Promise<(bigint | null)[]> {
    const v = { address: vault, abi: vaultAbi } as const;
    const r = await this.client.multicall({
      allowFailure: true,
      batchSize: 0,
      contracts: accounts.flatMap((a) => [
        { address: vault, abi: erc20Abi, functionName: "balanceOf", args: [a] } as const,
        { ...v, functionName: "claimable", args: [a] } as const,
      ]),
    });
    // With allowFailure viem reports a dead RPC as a failure of every call.
    if (r.length && r.every((x) => x.status === "failure")) throw r[0]!.error;
    return accounts.map((_, i) => {
      const own = r[2 * i]!,
        due = r[2 * i + 1]!;
      return own.status === "success"
        ? (own.result as bigint) +
            (due.status === "success" ? (due.result as readonly [bigint, bigint])[0] : 0n)
        : null;
    });
  }

  async holdings(account: Address, vaults: Address[]): Promise<(Holding | null)[]> {
    const args = [account] as const;
    const r = await this.client.multicall({
      allowFailure: true,
      contracts: vaults.flatMap((address) => [
        { address, abi: erc20Abi, functionName: "balanceOf", args } as const,
        { address, abi: vaultAbi, functionName: "claimable", args } as const,
        { address, abi: vaultAbi, functionName: "pendingRedeem", args } as const,
        { address, abi: vaultAbi, functionName: "pendingDeposit", args } as const,
      ]),
    });
    if (r.length && r.every((x) => x.status === "failure")) throw r[0]!.error;
    return vaults.map((_, i) => {
      const [own, due, redeem, deposit] = r.slice(4 * i, 4 * i + 4);
      if (
        own!.status !== "success" ||
        due!.status !== "success" ||
        redeem!.status !== "success" ||
        deposit!.status !== "success"
      )
        return null;
      return {
        shares: (own!.result as bigint) + (due!.result as unknown as readonly [bigint, bigint])[0],
        pendingRedeemShares: redeem!.result as bigint,
        pendingDepositAssets: deposit!.result as bigint,
      };
    });
  }

  async feeFunds(vault: Address): Promise<{ fee: bigint; balance: bigint; allowance: bigint }> {
    const [quote, clearinghouse] = await Promise.all([
        this.quote(),
        this.client.readContract({ address: this.factory, abi: factoryAbi, functionName: "clearinghouse" }),
      ]),
      q = { address: quote, abi: erc20Abi } as const;
    const [fee, balance, allowance] = await this.client.multicall({
      allowFailure: false,
      contracts: [
        { address: clearinghouse, abi: clearinghouseAbi, functionName: "getSlowModeFee" },
        { ...q, functionName: "balanceOf", args: [this.keeper.address] },
        { ...q, functionName: "allowance", args: [this.keeper.address, vault] },
      ],
    });
    return { fee, balance, allowance };
  }

  /** Addresses without code, for a minute: garbage signatures must not cost three requests each. */
  private readonly plain = new Map<string, number>();

  /**
   * ERC-1271 contract wallets. An address without code has no such check; its signatures are recovered
   * locally by the caller.
   */
  async verify(address: Address, hash: Hex, signature: Hex): Promise<boolean> {
    if (Date.now() - (this.plain.get(address) ?? -Infinity) < 60_000) return false;
    const answer = await this.agreed(
      "a contract wallet's signature",
      async (c): Promise<"no code" | "valid" | "invalid"> => {
        const code = await c.getCode({ address });
        if (!code || code === "0x") return "no code";
        try {
          const { data } = await c.call({
            to: address,
            data: encodeFunctionData({
              abi: erc1271Abi,
              functionName: "isValidSignature",
              args: [hash, signature],
            }),
          });
          return data?.toLowerCase().startsWith("0x1626ba7e") && data.length === 66 ? "valid" : "invalid";
        } catch (e) {
          if (isRevert(e)) return "invalid";
          throw e;
        }
      },
    );
    if (answer === "no code") {
      if (this.plain.size > 10_000) this.plain.clear();
      this.plain.set(address, Date.now());
    }
    return answer === "valid";
  }

  private async target(vault: Address, c: KeeperCall): Promise<{ to: Address; data: Hex }> {
    if (c.fn === "approveFee")
      return {
        to: await this.quote(),
        data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [vault, c.amount] }),
      };
    return {
      to: vault,
      data:
        c.fn === "triggerAutoExit"
          ? encodeFunctionData({ abi: vaultAbi, functionName: c.fn, args: [c.account] })
          : encodeFunctionData({ abi: vaultAbi, functionName: c.fn }),
    };
  }

  async simulate(vault: Address, call: KeeperCall): Promise<string | null> {
    const tx = await this.target(vault, call);
    if ((this.heavy.get(tx.to + tx.data) ?? 0) > Date.now()) return GAS_TOO_HIGH;
    try {
      await this.client.call({ account: this.keeper.address, ...tx });
      return null;
    } catch (e) {
      const name = vaultError(e);
      if (name || isRevert(e)) return name ?? errText(e);
      throw e;
    }
  }

  async refused(vault: Address, call: KeeperCall): Promise<boolean> {
    const tx = { account: this.keeper.address, ...(await this.target(vault, call)) };
    return (
      (await this.agreed("whether a call is refused", async (c): Promise<"yes" | "no"> => {
        try {
          await c.call(tx);
          return (await c.estimateGas(tx)) > MAX_TX_GAS ? "yes" : "no";
        } catch (e) {
          if (vaultError(e) || isRevert(e) || overLimit(e)) return "yes";
          throw e;
        }
      })) === "yes"
    );
  }

  /**
   * Simulates, then sends. Returns the hash, or null when nothing was sent (dry run, revert, or an earlier
   * transaction still pending).
   */
  send(vault: Address, call: KeeperCall): Promise<Hex | null> {
    const job = this.sending.then(() => this.sendNow(vault, call));
    this.sending = job.catch(() => undefined);
    return job;
  }

  private async sendNow(vault: Address, call: KeeperCall): Promise<Hex | null> {
    const why = await this.simulate(vault, call);
    if (why !== null) return null;
    if (this.dryRun) {
      log.info("dry run: would send transaction", { vault, call: call.fn });
      return null;
    }
    let bump = false;
    for (const t of this.db.all("SELECT * FROM txs WHERE status='pending'")) {
      const receipt = await this.client.getTransactionReceipt({ hash: t.hash as Hex }).catch(() => null);
      if (receipt) {
        this.db.run("UPDATE txs SET status=? WHERE hash=?", receipt.status, t.hash!);
        continue;
      }
      const used = await this.client.getTransactionCount({
        address: this.keeper.address,
        blockTag: "latest",
      });
      if (used > (t.nonce as number)) {
        this.db.run("UPDATE txs SET status='replaced' WHERE hash=?", t.hash!);
        continue;
      }
      if (Date.now() - (t.created_ms as number) < 120_000) {
        await this.client.sendRawTransaction({ serializedTransaction: t.raw as Hex }).catch(() => undefined);
        return null;
      }
      bump = true; // stuck: reuse its nonce with a higher fee, so at most one of the two can land
    }
    const { to, data } = await this.target(vault, call);
    const [nonce, fees, gas] = await Promise.all([
      this.client.getTransactionCount({ address: this.keeper.address, blockTag: "latest" }),
      this.client.estimateFeesPerGas(),
      this.client.estimateGas({ account: this.keeper.address, to, data }).catch((e: unknown) => {
        if (overLimit(e)) return null;
        throw e;
      }),
    ]);
    // It would be refused every time. Not tried again for a while; what it needs may shrink, for a settlement
    // with the number of open markets.
    if (gas === null || gas > MAX_TX_GAS) {
      if (this.heavy.size > 1000) this.heavy.clear();
      this.heavy.set(to + data, Date.now() + GAS_RETRY_MS);
      const text = `${call.fn} needs more gas than Ink allows in one transaction (${MAX_TX_GAS}); it was not sent and is tried again every ${GAS_RETRY_MS / 60_000} minutes`;
      if (this.db.alert(Math.floor(Date.now() / 1000), vault, GAS_ALERT, text))
        log.error("a transaction needs too much gas", { vault, call: call.fn, estimate: gas });
      return null;
    }
    const f = (x: bigint): bigint => (bump ? x * 2n : x) + 1n;
    const tx = {
      chainId: this.chainId,
      type: "eip1559",
      to,
      data,
      nonce,
      gas: min((gas * 13n) / 10n, MAX_TX_GAS),
      maxFeePerGas: f(fees.maxFeePerGas),
      maxPriorityFeePerGas: f(fees.maxPriorityFeePerGas),
      value: 0n,
    } as const;
    const raw = await this.keeper.signTransaction(tx);
    const hash = keccak256(raw);
    this.db.run(
      "INSERT INTO txs VALUES (?,?,?,?,?,?,'pending')",
      hash,
      raw,
      call.fn,
      vault,
      nonce,
      Date.now(),
    );
    await this.client.sendRawTransaction({ serializedTransaction: raw });
    log.info("transaction sent", { vault, call: call.fn, hash });
    const receipt = await this.client.waitForTransactionReceipt({ hash, timeout: 30_000 }).catch(() => null);
    if (receipt) this.db.run("UPDATE txs SET status=? WHERE hash=?", receipt.status, hash);
    return hash;
  }

  async keeperInfo(): ReturnType<Chain["keeperInfo"]> {
    const address = this.keeper.address;
    const [authorised, balanceWei, quoteBalance, relaySigner] = await Promise.all([
      this.admin().then((a) =>
        this.client.readContract({ address: a, abi: adminAbi, functionName: "isKeeper", args: [address] }),
      ),
      this.client.getBalance({ address }),
      this.quote().then((q) =>
        this.client.readContract({ address: q, abi: erc20Abi, functionName: "balanceOf", args: [address] }),
      ),
      this.client.readContract({ address: this.factory, abi: factoryAbi, functionName: "relaySigner" }),
    ]);
    return { address, authorised, balanceWei, quoteBalance, relaySigner };
  }

  rpcHealth = (): ReturnType<Chain["rpcHealth"]> =>
    Promise.all(
      this.nodes.map(async ({ url, client }) => {
        const t = Date.now();
        try {
          const block = Number(await client.getBlockNumber({ cacheTime: 0 }));
          return { url: host(url), ok: true, latencyMs: Date.now() - t, block, lastError: null };
        } catch (e) {
          return {
            url: host(url),
            ok: false,
            latencyMs: null,
            block: null,
            lastError: errText(e).slice(0, 200),
          };
        }
      }),
    );
}

export const decodeLogs = (logs: Log[]) => parseEventLogs({ abi: eventAbi, logs, strict: true });
