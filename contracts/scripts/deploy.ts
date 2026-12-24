/**
 * Deploys the platform. The deployer becomes owner, treasury and guardian; hand over with handover.ts.
 *
 *   INK_DEPLOYER_KEY   Hardhat config variable (keystore or environment)
 *   RELAY_APPROVER     address that signs vault approvals (the relay's approver key)
 *   KEEPERS            comma-separated keeper addresses
 *   MIN_SEED_USDT      optional, default 100
 *   PLATFORM_FEE_BPS   optional, default 1000 (10% of the trader's fee)
 *   DEPLOYMENT_FILE    where to write the addresses, default deployments/ink.json. A rehearsal against a
 *                      local fork (INK_RPC_URL) must name a file of its own
 *   CONFIRM_MAINNET=yes  required with --network ink
 *
 * Every address is saved as soon as the contract exists. If the script stops half way, run it again with
 * the same settings: it continues with what is there. A finished deployment is never overwritten.
 */
import { artifacts, network } from "hardhat";
import { concat, getAddress, keccak256, parseAbi, toHex } from "viem";
import { INK } from "./lib/addresses.js";
import { deploymentFile, isRehearsal, optional, required, whole } from "./lib/deployment.js";
import { launch } from "./lib/launch.js";

// Read and checked before anything is sent
const keepers = required("KEEPERS").split(",").map((k) => getAddress(k.trim()));
const relaySigner = getAddress(required("RELAY_APPROVER"));
const minSeed = BigInt(whole("MIN_SEED_USDT", 100, 20, 10_000)) * 1_000_000n;
const platformFeeBps = whole("PLATFORM_FEE_BPS", 1000, 0, 2000);

const connection = await network.create();
const viem: any = connection.viem;
const client = await viem.getPublicClient();
const [deployer] = await viem.getWalletClients();
const chainId = await client.getChainId();
if (chainId !== 57073) throw new Error(`expected Ink mainnet, got chain ${chainId}`);
if (connection.networkName === "ink" && process.env.CONFIRM_MAINNET !== "yes")
  throw new Error("This sends real transactions. Set CONFIRM_MAINNET=yes to continue.");

// The implementation reads these once, forever: check them before spending anything.
const nado = parseAbi([
  "function getEngineByType(uint8) view returns (address)",
  "function getQuote() view returns (address)",
  "function clearinghouse() view returns (address)",
]);
const get = (address: any, functionName: any, args: any = []) => client.readContract({ address, abi: nado, functionName, args });
if (
  (await get(INK.endpoint, "clearinghouse")) !== INK.clearinghouse ||
  (await get(INK.clearinghouse, "getQuote")) !== INK.usdt0 ||
  (await get(INK.clearinghouse, "getEngineByType", [0])) !== INK.spotEngine ||
  (await get(INK.clearinghouse, "getEngineByType", [1])) !== INK.perpEngine
)
  throw new Error("Nado addresses on chain differ from scripts/lib/addresses.ts");

// Identifies the compiled contracts, so that an interrupted deployment is not finished with other code
const names = ["NadoLib", "RedemptionQueue", "VaultProfile", "PlatformAdmin", "LevelManager", "VaultFactory", "BoostManager"];
const code = keccak256(concat(await Promise.all(names.map(async (n) => keccak256(toHex((await artifacts.readArtifact(n)).bytecode))))));

// The in-process fork is gone when this script ends, so there is nothing to write down.
const live = connection.networkName === "ink";
const rehearsal = !live || (await isRehearsal(client, optional("INK_RPC_URL")));
const file = live ? deploymentFile(rehearsal) : undefined;
if (file) console.log(`${rehearsal ? "Rehearsal on a fork" : "LIVE NETWORK"}, addresses go to ${file}`);

const p = await launch(viem, {
  admin: getAddress(deployer.account.address),
  endpoint: INK.endpoint,
  clearinghouse: INK.clearinghouse,
  relaySigner,
  keepers,
  minSeed,
  platformFeeBps,
  code,
  file,
  rehearsal,
});
console.log(JSON.stringify({
  admin: p.admin.address,
  levelManager: p.levels.address,
  boostManager: p.boosts.address,
  factory: p.factory.address,
  vaultImplementation: p.vaultImplementation,
  libraries: { NadoLib: p.nadoLib.address, RedemptionQueue: p.redemptionQueue.address, VaultProfile: p.vaultProfile.address },
}, null, 2));
