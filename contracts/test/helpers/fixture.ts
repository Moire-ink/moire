import { network } from "hardhat";
import { getAddress, toFunctionSelector, parseEventLogs, type Address, type Hex } from "viem";
import { deployPlatform } from "../../scripts/lib/platform.js";

export const U = 1_000_000n; // 1 USDT0
export const X18 = 10n ** 18n;
export const PRICE = 10n ** 24n; // initial share price: 1 USDT0 per 1e18 shares
export const HOUR = 3600;
export const DAY = 86400;
export const BTC = 2;
export const ETH = 4;
export const WETH = 3;
export const DEAD = "0x000000000000000000000000000000000000dEaD";

export const Status = { Setup: 0, Active: 1, Closing: 2, Closed: 3 } as const;

export function subaccountOf(vault: Address): Hex {
  return `0x${vault.slice(2).toLowerCase()}64656661756c740000000000` as Hex;
}

export const defaults = {
  name: "Alpha",
  symbol: "vALPHA",
  metadataURI: "ipfs://x",
  performanceFeeBps: 2000,
  maxDrawdownBps: 5000,
  minTraderShareBps: 0,
  maxLeverageX100: 500,
  allMarkets: false,
  allowedProducts: [BTC, ETH] as number[],
  isPrivate: false,
  seedAssets: 1005n * U,
};
export type Params = typeof defaults;

/** Fresh platform on a mocked Nado. */
export async function setup() {
  const connection = await network.create();
  const { viem, networkHelpers } = connection;
  const wallets = await viem.getWalletClients();
  const [owner, trader, alice, bob, carol, keeper, guardian, treasury, relay, tradingKey, setupKey, mallory] = wallets;
  const client = await viem.getPublicClient();

  const usdt = await viem.deployContract("MockToken", ["USDT0", 6]);
  const weth = await viem.deployContract("MockToken", ["WETH", 18]);
  const nado = await viem.deployContract("MockNado", [usdt.address]);
  await nado.write.addMarket([BTC, "0x0000000000000000000000000000000000000000", true, 50_000n * X18, 95n * 10n ** 16n, 105n * 10n ** 16n]);
  await nado.write.addMarket([ETH, "0x0000000000000000000000000000000000000000", true, 2_000n * X18, 95n * 10n ** 16n, 105n * 10n ** 16n]);
  await nado.write.addMarket([WETH, weth.address, false, 2_000n * X18, 9n * 10n ** 17n, 11n * 10n ** 17n]);

  await usdt.write.mint([nado.address, 10n ** 18n]); // backs simulated profits

  const platform = await deployPlatform(viem, {
    admin: owner.account.address,
    endpoint: nado.address,
    clearinghouse: nado.address,
    relaySigner: relay.account.address,
    keepers: [keeper.account.address],
    minSeed: 100n * U,
    platformFeeBps: 1000,
  });
  await platform.admin.write.setGuardian([guardian.account.address]);
  await platform.admin.write.setTreasury([treasury.account.address]);

  for (const w of [trader, alice, bob, carol, mallory]) {
    await usdt.write.mint([w.account.address, 10_000_000n * U]);
    await usdt.write.approve([platform.factory.address, 2n ** 200n], { account: w.account });
  }

  async function approval(o: { trader?: Address; tradingKey?: Address; setupKey?: Address; deadline?: bigint; signer?: any } = {}) {
    const message = {
      trader: o.trader ?? trader.account.address,
      tradingKey: o.tradingKey ?? tradingKey.account.address,
      setupKey: o.setupKey ?? setupKey.account.address,
      deadline: o.deadline ?? BigInt(await networkHelpers.time.latest()) + 3600n,
    };
    const signature: Hex = await (o.signer ?? relay).signTypedData({
      domain: { name: "InkVaults", version: "1", chainId: await client.getChainId(), verifyingContract: platform.factory.address },
      types: {
        VaultApproval: [
          { name: "trader", type: "address" },
          { name: "tradingKey", type: "address" },
          { name: "setupKey", type: "address" },
          { name: "deadline", type: "uint256" },
        ],
      },
      primaryType: "VaultApproval",
      message,
    });
    return [message.tradingKey, message.setupKey, message.deadline, signature] as const;
  }

  async function createVault(overrides: Partial<Params> = {}, keys: any = {}) {
    const args = await approval(keys);
    const hash = await platform.factory.write.createVault([{ ...defaults, ...overrides }, ...args], { account: trader.account });
    const receipt = await client.waitForTransactionReceipt({ hash });
    const [log] = parseEventLogs({ abi: platform.factory.abi, logs: receipt.logs, eventName: "VaultCreated" }) as any;
    const vault = await viem.getContractAt("TraderVault", getAddress(log.args.vault));
    for (const w of [trader, alice, bob, carol, mallory]) {
      await usdt.write.approve([vault.address, 2n ** 200n], { account: w.account });
    }
    return { vault, sub: subaccountOf(vault.address), gas: receipt.gasUsed };
  }

  /** Vault in Active, share price exactly 1. The default seed leaves 1003 USDT0 of value after setup fees. */
  async function activeVault(overrides: Partial<Params> = {}, keys: any = {}) {
    const v = await createVault(overrides, keys);
    await nado.write.processAll();
    await nado.write.addOrderSigner([v.sub, keys.tradingKey ?? tradingKey.account.address], { account: keys.setupWallet?.account ?? setupKey.account });
    await v.vault.write.finishSetup({ account: mallory.account });
    await nado.write.processAll();
    await v.vault.write.activate({ account: mallory.account });
    return v;
  }

  const now = async () => BigInt(await networkHelpers.time.latest());

  /** Moves past the end of the epoch, refreshes Nado's clock and settles as keeper. */
  async function settle(vault: any, o: { process?: boolean } = {}) {
    const [, end] = await vault.read.epochTimes();
    if ((await now()) < end) await networkHelpers.time.increaseTo(end);
    await nado.write.tick();
    const hash = await vault.write.settle({ account: keeper.account });
    if (o.process !== false) await nado.write.processAll();
    return client.waitForTransactionReceipt({ hash });
  }

  async function deposit(vault: any, w: any, assets: bigint) {
    await vault.write.requestDeposit([assets], { account: w.account });
    await settle(vault);
    await vault.write.claim([w.account.address]);
    return vault.read.balanceOf([w.account.address]) as Promise<bigint>;
  }

  return {
    connection, viem, networkHelpers, client, now,
    owner, trader, alice, bob, carol, keeper, guardian, treasury, relay, tradingKey, setupKey, mallory, wallets,
    usdt, weth, nado, ...platform,
    approval, createVault, activeVault, settle, deposit,
  };
}
export type Env = Awaited<ReturnType<typeof setup>>;

/** Asserts a call reverts, optionally with a given error name or text. */
export async function reverts(p: Promise<unknown>, name?: string) {
  try {
    await p;
  } catch (e: any) {
    const text = `${e.message}\n${e.cause?.message ?? ""}\n${JSON.stringify(e.cause?.cause?.data ?? e.cause?.data ?? "", (_, v) => (typeof v === "bigint" ? `${v}` : v))}`;
    // Hardhat prints only the selector when it cannot attribute the error to a contract
    const selector = name && /^\w+$/.test(name) ? toFunctionSelector(`${name}()`) : undefined;
    if (name && !text.includes(name) && !(selector && text.includes(selector))) throw new Error(`expected ${name}, got: ${text.slice(0, 600)}`);
    return;
  }
  throw new Error(`expected a revert${name ? ` with ${name}` : ""}`);
}
