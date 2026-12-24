import { getAddress, isAddressEqual, zeroAddress, type Address } from "viem";
import { readDeployment, writeDeployment } from "./deployment.js";
import { deployPlatform, type PlatformOptions } from "./platform.js";

/**
 * The launch: deploys the platform, writing every address to `file` at once, then checks it.
 * Run it again after a crash with the same settings and it continues; it refuses to touch the file of
 * a finished launch, or one made with other settings or other code.
 */
export async function launch(viem: any, o: PlatformOptions & { code: string; file?: string; rehearsal: boolean }) {
  const client = await viem.getPublicClient();
  if (o.keepers.length === 0 || [o.relaySigner, ...o.keepers].some((a) => isAddressEqual(a, zeroAddress)))
    throw new Error("relay signer and keepers must be real addresses");
  const saved = o.file ? readDeployment(o.file, o.rehearsal) : undefined;
  if (saved && saved.complete !== false)
    throw new Error(`${o.file} describes a finished deployment. It is not overwritten; move it away to deploy another platform`);
  const save = (added: Record<string, unknown>) => { if (o.file) writeDeployment(o.file, added); };

  // Before anything is sent. On a second run this also proves that nothing differs from the first.
  save({
    chainId: await client.getChainId(),
    rehearsal: o.rehearsal,
    complete: false,
    startBlock: saved?.startBlock ?? Number(await client.getBlockNumber()),
    deployer: o.admin,
    relaySigner: o.relaySigner,
    keepers: o.keepers,
    minSeed: String(o.minSeed),
    platformFeeBps: o.platformFeeBps,
    endpoint: o.endpoint,
    clearinghouse: o.clearinghouse,
    code: o.code,
  });
  const p = await deployPlatform(viem, o, saved, (added) => save({ ...added }));
  const vaultImplementation: Address = await p.factory.read.implementation();
  save({ vaultImplementation });

  const same = (a: unknown, b: unknown) => getAddress(a as Address) === getAddress(b as Address);
  const checks: [string, boolean][] = [
    ["levels wired to factory", same(await p.levels.read.factory(), p.factory.address)],
    ["levels use admin", same(await p.levels.read.admin(), p.admin.address)],
    ["factory wired to levels", same(await p.factory.read.levelManager(), p.levels.address)],
    ["factory uses admin", same(await p.factory.read.admin(), p.admin.address)],
    ["factory uses this relay signer", same(await p.factory.read.relaySigner(), o.relaySigner)],
    ["factory uses this minimum seed", (await p.factory.read.minSeedAssets()) === o.minSeed],
    ["factory uses this platform fee", Number(await p.factory.read.platformFeeBps()) === o.platformFeeBps],
    ["owner is the deployer", same(await p.admin.read.owner(), o.admin)],
    ["keepers set", (await Promise.all(o.keepers.map((k) => p.admin.read.isKeeper([k])))).every(Boolean)],
    ["boosts wired to levels", same(await p.boosts.read.levelManager(), p.levels.address)],
    ["boosts use admin", same(await p.boosts.read.admin(), p.admin.address)],
    ["boosts not on sale", (await p.boosts.read.unitPrice()) === 0n],
    ["platform token unset", BigInt(await p.levels.read.token()) === 0n],
  ];
  for (const [what, ok] of checks) if (!ok) throw new Error(`check failed: ${what}`);
  save({ complete: true });
  return { ...p, vaultImplementation };
}
