import { parseEventLogs } from "viem";
import { defaults, subaccountOf, U, X18, type Env } from "./fixture.js";

export const ZERO = "0x0000000000000000000000000000000000000000";
export const FAR = 2n ** 200n;
export const LEVEL_PRICES = [0n, 1n, 1n, 1n, 1n, 1n];
export const as = (w: any) => ({ account: w.account });
export const addr = (w: any) => w.account.address as `0x${string}`;
export const lower = (list: readonly string[]) => list.map((x) => x.toLowerCase()).sort();

/** Makes `t` the platform token, held by the trader and approved to `shop`. */
export async function launchToken(e: Env, t: any, shop: `0x${string}`) {
  await t.write.mint([addr(e.trader), 10n ** 30n]);
  await t.write.approve([shop, FAR], as(e.trader));
  await e.levels.write.setToken([t.address, LEVEL_PRICES]);
}

/** Arguments of the only event `name` in a transaction. */
export async function eventOf(e: Env, abi: any, hash: any, name: string): Promise<any> {
  const { logs } = await e.client.waitForTransactionReceipt({ hash });
  const found = parseEventLogs({ abi, logs, eventName: name } as any) as any[];
  if (found.length !== 1) throw new Error(`${found.length} ${name} events`);
  return found[0].args;
}

/** An active vault whose trader is the token contract, so that its callbacks come from the trader and
 * nothing but a reentrancy guard can stop them. */
export async function vaultOfToken(e: Env, token: any, shop: `0x${string}`) {
  await e.networkHelpers.impersonateAccount(token.address);
  await e.networkHelpers.setBalance(token.address, 10n ** 20n);
  const self = { account: token.address };
  await e.usdt.write.mint([token.address, 10_000n * U]);
  await e.usdt.write.approve([e.factory.address, FAR], self);
  await token.write.mint([token.address, 1_000_000n * X18]);
  await token.write.approve([shop, FAR], self);
  const [key, setupKey] = [e.wallets[14], e.wallets[15]];
  const args = await e.approval({ trader: token.address, tradingKey: addr(key), setupKey: addr(setupKey) });
  const { vault: address } = await eventOf(e, e.factory.abi, await e.factory.write.createVault([defaults, ...args], self), "VaultCreated");
  const vault: any = await e.viem.getContractAt("TraderVault", address);
  await e.nado.write.processAll();
  await e.nado.write.addOrderSigner([subaccountOf(address), addr(key)], as(setupKey));
  await vault.write.finishSetup();
  await e.nado.write.processAll();
  await vault.write.activate();
  return { vault, self };
}
