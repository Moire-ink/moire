import type { Address } from "viem";
import { parseLimits, type Limits } from "./risk/limits.ts";
import type { Builder } from "./nado/sign.ts";
import { neverLog } from "./log.ts";
import { parseRules, type TraderRules } from "./traders.ts";

export interface Config {
  masterSecret: string;
  chainId: number;
  factory: Address;
  deployBlock: bigint;
  rpcUrls: string[];
  gateway: string;
  archive: string;
  dryRun: boolean;
  killSwitch: boolean;
  dbPath: string;
  host: string;
  port: number;
  corsOrigins: string[];
  trustProxy: boolean;
  /** How long the keeper waits for one vault before it goes on with the others. */
  keeperVaultTimeoutMs: number;
  /** Less free space than this on the disk of the database is reported. */
  minDiskFreeMb: number;
  /** A vault that the keeper has not looked at for this long takes no new risk. */
  keeperLateMs: number;
  builder: Builder | null;
  limits: Limits;
  approvalTtlSec: number;
  keeperIntervalMs: number;
  maxSettleHoldSec: number;
  minEpochSec: number;
  /**
   * USDT0 base units the keeper may pay in Nado withdrawal fees within 24 hours: in total, and for one vault.
   */
  keeperFeeDailyCap: bigint;
  keeperFeeVaultDailyCap: bigint;
  /** The keeper does not trigger auto-exits of accounts holding less than this (USDT0 base units). */
  autoExitMinAssets: bigint;
  /** Conditions for a new vault; the owner can replace them while the relay runs. */
  traderRules: TraderRules;
  /** Everybody may open vaults. Only for local work. */
  devSkipTraderChecks: boolean;
  /** How the relay names itself to Ethos, which asks for it. */
  ethosClient: string;
  /**
   * Paid places in the showcase; null while the contract does not exist. `from`: a block not later than its
   * creation.
   */
  boosts: { address: Address; from: bigint } | null;
  /** Trading sessions, sec, and how many may run at once for one vault. */
  sessions: { defaultSec: number; maxSec: number; maxActive: number };
  /** Keep the state of vaults warm while their traders are at work; without it every order reads first. */
  warm: boolean;
  /** Nado's public event stream. */
  streamUrl: string;
}

const INK = 57073,
  SEPOLIA = 763373;

const NET: Record<number, { gateway: string; archive: string; rpc: string[] }> = {
  [INK]: {
    gateway: "https://api.prod.nado.xyz/gateway",
    archive: "https://api.prod.nado.xyz/archive",
    rpc: [
      "https://rpc-qnd.inkonchain.com",
      "https://rpc-gel.inkonchain.com",
      "https://57073.rpc.thirdweb.com",
    ],
  },
  [SEPOLIA]: {
    gateway: "https://api.test.nado.xyz/gateway",
    archive: "https://api.test.nado.xyz/archive",
    rpc: ["https://rpc-gel-sepolia.inkonchain.com", "https://rpc-qnd-sepolia.inkonchain.com"],
  },
};

export const MAINNET_PHRASE = "I_UNDERSTAND_REAL_MONEY";

export function loadConfig(env: Record<string, string | undefined>): Config {
  const need = (k: string): string => {
    const v = env[k]?.trim();
    if (!v) throw new Error(`${k} is required`);
    return v;
  };
  const int = (k: string, d: number, lo: number, hi: number): number => {
    const v = env[k]?.trim();
    if (!v) return d;
    const n = Number(v);
    if (!Number.isInteger(n) || n < lo || n > hi)
      throw new Error(`${k} must be an integer from ${lo} to ${hi}`);
    return n;
  };
  const flag = (k: string, d: boolean): boolean => {
    const v = env[k]?.trim().toLowerCase();
    if (!v) return d;
    if (["1", "true", "yes"].includes(v)) return true;
    if (["0", "false", "no"].includes(v)) return false;
    throw new Error(`${k} must be true or false`); // a typo in DRY_RUN must not mean "live"
  };
  const usdt = (n: number): bigint => BigInt(n) * 1_000_000n;
  const list = (k: string): string[] =>
    (env[k] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  const masterSecret = need("RELAY_MASTER_SECRET");
  neverLog(masterSecret);
  const chainId = int("CHAIN_ID", INK, 1, 2 ** 31);
  const net = NET[chainId];
  if (!net) throw new Error(`CHAIN_ID ${chainId} is not supported; use ${INK} or ${SEPOLIA}`);
  const factory = need("FACTORY_ADDRESS");
  if (!/^0x[0-9a-fA-F]{40}$/.test(factory)) throw new Error("FACTORY_ADDRESS is not an address");
  const deployBlock = need("FACTORY_DEPLOY_BLOCK");
  if (!/^\d+$/.test(deployBlock)) throw new Error("FACTORY_DEPLOY_BLOCK must be a block number");
  const dryRun = flag("DRY_RUN", true);
  if (!dryRun && chainId === INK && env.CONFIRM_MAINNET !== MAINNET_PHRASE)
    throw new Error(`Live trading on mainnet also needs CONFIRM_MAINNET=${MAINNET_PHRASE}`);
  const builderId = int("BUILDER_ID", 0, 0, 65535),
    feeRate = int("BUILDER_FEE_RATE", 0, 0, 1023);
  if (!builderId && feeRate) throw new Error("BUILDER_FEE_RATE needs BUILDER_ID");
  const devSkipTraderChecks = flag("DEV_SKIP_TRADER_CHECKS", false);
  if (devSkipTraderChecks && !dryRun && chainId === INK)
    throw new Error("DEV_SKIP_TRADER_CHECKS cannot be used for live trading on mainnet");
  const ethosClient = env.ETHOS_CLIENT?.trim() || "vault-relay";
  if (!/^[\w.@/-]{1,64}$/.test(ethosClient))
    throw new Error("ETHOS_CLIENT must be a short name, optionally with a version");
  const optional = (name: string): { address: Address; from: bigint } | null => {
    const a = env[`${name}_ADDRESS`]?.trim(),
      block = env[`${name}_BLOCK`]?.trim() || deployBlock;
    if (!a) return null;
    if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new Error(`${name}_ADDRESS is not an address`);
    if (!/^\d+$/.test(block)) throw new Error(`${name}_BLOCK must be a block number`);
    return { address: a.toLowerCase() as Address, from: BigInt(block) };
  };
  const rpcUrls = list("RPC_URLS");
  // Ownership and contract-wallet signatures need two RPCs that agree; one alone could lie.
  if (
    !dryRun &&
    chainId === INK &&
    rpcUrls.length &&
    new Set(
      rpcUrls.map((u) => {
        try {
          return new URL(u).hostname;
        } catch {
          throw new Error("RPC_URLS contains something that is not a URL");
        }
      }),
    ).size < 2
  )
    throw new Error("RPC_URLS needs at least two different hosts for live trading on mainnet");
  const keeperIntervalMs = int("KEEPER_INTERVAL_MS", 5000, 500, 600_000);
  return {
    masterSecret,
    chainId,
    factory: factory.toLowerCase() as Address,
    deployBlock: BigInt(deployBlock),
    rpcUrls: rpcUrls.length ? rpcUrls : net.rpc,
    gateway: env.NADO_GATEWAY || net.gateway,
    archive: env.NADO_ARCHIVE || net.archive,
    dryRun,
    killSwitch: flag("KILL_SWITCH", false),
    dbPath: env.DB_PATH || "./data/relay.db",
    host: env.HOST || "127.0.0.1",
    port: int("PORT", 8787, 0, 65535),
    corsOrigins: list("CORS_ORIGINS"),
    trustProxy: flag("TRUST_PROXY", false),
    builder: builderId ? { id: builderId, feeRate } : null,
    limits: parseLimits(env.RISK_LIMITS_JSON),
    approvalTtlSec: int("APPROVAL_TTL_SEC", 3600, 60, 86400),
    keeperIntervalMs,
    minDiskFreeMb: int("MIN_DISK_FREE_MB", 500, 0, 1_000_000),
    keeperLateMs: int("KEEPER_LATE_MS", 45_000 + 2 * keeperIntervalMs, 5000, 1_300_000),
    keeperVaultTimeoutMs: int("KEEPER_VAULT_TIMEOUT_MS", 20_000, 1000, 600_000),
    // Counted from the cutoff, 15 minutes before an epoch ends: at most one whole epoch of 30 minutes late.
    maxSettleHoldSec: int("MAX_SETTLE_HOLD_SEC", 2700, 0, 7 * 86400),
    minEpochSec: int("MIN_EPOCH_SEC", 600, 0, 7 * 86400),
    keeperFeeDailyCap: usdt(int("KEEPER_FEE_DAILY_CAP_USDT0", 10, 0, 10_000)),
    keeperFeeVaultDailyCap: usdt(int("KEEPER_FEE_VAULT_DAILY_CAP_USDT0", 3, 0, 24)),
    autoExitMinAssets: usdt(int("AUTO_EXIT_MIN_USDT0", 1, 0, 1000)),
    traderRules: parseRules(env.TRADER_RULES_JSON),
    devSkipTraderChecks,
    ethosClient,
    boosts: optional("BOOST_MANAGER"),
    sessions: { defaultSec: 43_200, maxSec: 604_800, maxActive: 5 },
    warm: flag("WARM_STATE", true),
    streamUrl: `${(env.NADO_GATEWAY || net.gateway).replace(/^http/, "ws").replace(/\/$/, "")}/v1/subscribe`,
  };
}
