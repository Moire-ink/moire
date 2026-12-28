import { isAddressEqual, zeroAddress, type Address } from "viem";
import { settled } from "./deployment.js";

export interface PlatformOptions {
  admin: Address;
  endpoint: Address;
  clearinghouse: Address;
  relaySigner: Address;
  keepers: Address[];
  minSeed: bigint;
  platformFeeBps: number;
}
/** Contracts an earlier, interrupted run has deployed. */
export interface Saved {
  admin?: Address;
  levelManager?: Address;
  boostManager?: Address;
  factory?: Address;
  libraries?: { NadoLib?: Address; RedemptionQueue?: Address; VaultProfile?: Address };
}

/**
 * Deploys the whole platform. Used by the deploy script and by every test.
 * `save` is called as soon as each contract exists. With `saved`, continues where that run stopped:
 * every step is skipped if its result is already there.
 */
export async function deployPlatform(viem: any, o: PlatformOptions, saved: Saved = {}, save: (added: Saved) => void = () => {}) {
  const client = await viem.getPublicClient();
  const contract = async (name: string, at: Address | undefined, record: (a: Address) => Saved, ...args: any[]) => {
    if (at) {
      if (!(await client.getCode({ address: at }))) throw new Error(`the deployment file has ${name} at ${at}, but there is no code`);
      return viem.getContractAt(name, at);
    }
    const deployed = await viem.deployContract(name, ...args);
    save(record(deployed.address));
    // The next question may reach a node that does not know the contract yet
    await settled(client, async () => !!(await client.getCode({ address: deployed.address })));
    return deployed;
  };
  const library = (name: "NadoLib" | "RedemptionQueue" | "VaultProfile") =>
    contract(name, saved.libraries?.[name], (a) => ({ libraries: { [name]: a } }));

  const nadoLib = await library("NadoLib");
  const redemptionQueue = await library("RedemptionQueue");
  const vaultProfile = await library("VaultProfile");
  const admin = await contract("PlatformAdmin", saved.admin, (a) => ({ admin: a }), [o.admin]);
  const levels = await contract("LevelManager", saved.levelManager, (a) => ({ levelManager: a }), [admin.address]);
  const factory = await contract(
    "VaultFactory",
    saved.factory,
    (a) => ({ factory: a }),
    [admin.address, levels.address, o.endpoint, o.clearinghouse, o.relaySigner, o.minSeed, o.platformFeeBps],
    {
      libraries: {
        "project/contracts/nado/NadoLib.sol:NadoLib": nadoLib.address,
        "project/contracts/RedemptionQueue.sol:RedemptionQueue": redemptionQueue.address,
        "project/contracts/VaultProfile.sol:VaultProfile": vaultProfile.address,
      },
    },
  );
  // Reads token, burn share, factory and admin from LevelManager. Not on sale until setUnitPrice.
  const boosts = await contract("BoostManager", saved.boostManager, (a) => ({ boostManager: a }), [levels.address]);

  // These need the owner, which at this point is the deployer.
  const wait = async (hash: `0x${string}`) => {
    const { status } = await client.waitForTransactionReceipt({ hash });
    if (status !== "success") throw new Error(`transaction ${hash} failed`);
  };
  if (isAddressEqual(await levels.read.factory(), zeroAddress)) await wait(await levels.write.setFactory([factory.address]));
  for (const keeper of o.keepers)
    if (!(await admin.read.isKeeper([keeper]))) await wait(await admin.write.setKeeper([keeper, true]));
  return { admin, levels, boosts, factory, nadoLib, redemptionQueue, vaultProfile };
}
