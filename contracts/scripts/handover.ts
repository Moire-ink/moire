/**
 * Gives owner, treasury and guardian to NEW_ADMIN in one transaction. It cannot be undone from here.
 *
 *   INK_DEPLOYER_KEY  current owner
 *   PLATFORM_ADMIN    address of the PlatformAdmin contract
 *   NEW_ADMIN         address that receives everything
 *   CONFIRM_MAINNET=yes  required on the live network
 *
 * Keepers and the relay approver are service keys and stay as they are.
 */
import { network } from "hardhat";
import { getAddress } from "viem";

const required = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return getAddress(value); // also rejects a bad checksum
};

const connection = await network.create();
if (connection.networkName === "ink" && process.env.CONFIRM_MAINNET !== "yes")
  throw new Error("This sends a real, irreversible transaction. Set CONFIRM_MAINNET=yes to continue.");
const viem: any = connection.viem;
const client = await viem.getPublicClient();
const [sender] = await viem.getWalletClients();
const newAdmin = required("NEW_ADMIN");
const admin = await viem.getContractAt("PlatformAdmin", required("PLATFORM_ADMIN"));

const owner = await admin.read.owner();
if (owner !== getAddress(sender.account.address)) throw new Error(`the current owner is ${owner}, not this key`);
if (newAdmin === owner) throw new Error("NEW_ADMIN is already the owner");
const [balance, sent, code] = await Promise.all([
  client.getBalance({ address: newAdmin }),
  client.getTransactionCount({ address: newAdmin }),
  client.getCode({ address: newAdmin }),
]);
if (balance === 0n && sent === 0 && !code)
  console.warn(`Warning: ${newAdmin} has never been used on this chain. Check that you control it.`);

console.log(`Transferring owner, treasury and guardian from ${owner} to ${newAdmin}`);
const hash = await admin.write.transferEverything([newAdmin]);
const receipt = await client.waitForTransactionReceipt({ hash });
if (receipt.status !== "success") throw new Error(`transaction ${hash} failed`);
for (const role of ["owner", "treasury", "guardian"]) {
  const actual = await admin.read[role]();
  if (actual !== newAdmin) throw new Error(`${role} is ${actual}, expected ${newAdmin}`);
  console.log(`${role}: ${actual}`);
}
console.log(`Done: ${hash}`);
