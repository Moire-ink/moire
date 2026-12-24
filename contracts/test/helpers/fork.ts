import {
  concatHex, encodeAbiParameters, getAddress, pad, parseAbi, parseAbiParameters, parseEventLogs, toHex, type Address, type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount, privateKeyToAddress } from "viem/accounts";
import { INK } from "../../scripts/lib/addresses.js";
import { subaccountOf, U } from "./fixture.js";

export const GAS = 16_000_000n;
const VERIFIER_SLOT = toHex(175, { size: 32 });
const ZERO32 = pad("0x", { size: 32 });
export const nadoAbi = parseAbi([
  "function getSequencer() view returns (address)",
  "function getNonce(address) view returns (uint64)",
  "function nSubmissions() view returns (uint64)",
  "function getSlowModeTx(uint64) view returns ((uint64 executableAt,address sender,bytes tx),uint64,uint64)",
  "function submitTransactionsChecked(uint64,bytes[],bytes32,bytes32,uint8)",
  "function getRisk(uint32) returns ((int128 li,int128 si,int128 lm,int128 sm,int128 price))",
  "function updateBalance(uint32,bytes32,int128,int128)",
  "function getOffchainExchange() view returns (address)",
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address,uint256) returns (bool)",
  "function approve(address,uint256) returns (bool)",
]);

/** The deployed Nado on a local fork (in process, or a local Hardhat node), with this process as its sequencer. */
export async function forkNado(connection: any) {
  const { viem, provider } = connection;
  const client = await viem.getPublicClient();
  const rpc = (method: string, params: any[]) => provider.request({ method, params });
  const read = (address: Address, functionName: any, args: any[] = []): Promise<any> => client.readContract({ address, abi: nadoAbi, functionName, args } as any);
  const impersonate = async (address: Address) => {
    await rpc("hardhat_impersonateAccount", [address]);
    await rpc("hardhat_setBalance", [address, "0x56bc75e2d63100000"]);
    return viem.getWalletClient(address);
  };
  const real = getAddress(`0x${(await client.getStorageAt({ address: INK.endpoint, slot: VERIFIER_SLOT })).slice(26)}`);
  const shim = await viem.deployContract("VerifierShim", [real]);
  await rpc("hardhat_setStorageAt", [INK.endpoint, VERIFIER_SLOT, pad(shim.address, { size: 32 })]);
  const sequencer = await impersonate(await read(INK.endpoint, "getSequencer"));
  const bank = await impersonate(INK.clearinghouse);

  const now = async () => BigInt((await client.getBlock()).timestamp);
  const increaseTo = async (t: bigint) => { if ((await now()) < t) { await rpc("evm_setNextBlockTimestamp", [toHex(t)]); await rpc("evm_mine", []); } };
  const submit = async (transactions: Hex[]) => sequencer.writeContract({
    address: INK.endpoint, abi: nadoAbi, functionName: "submitTransactionsChecked",
    args: [await read(INK.endpoint, "nSubmissions"), transactions, ZERO32, ZERO32, 0], gas: GAS,
  });
  const tick = async () => submit([concatHex([toHex(3, { size: 1 }), encodeAbiParameters([{ type: "uint128" }], [(await now()) + 1n])])]);
  const drain = async () => {
    const [, a, b] = await read(INK.endpoint, "getSlowModeTx", [0n]);
    for (let n = Number(b - a); n > 0; n--) await submit([toHex(8, { size: 1 })]);
  };
  const fund = (to: Address, assets: bigint) => bank.writeContract({ address: INK.usdt0, abi: nadoAbi, functionName: "transfer", args: [to, assets] });

  /** An active vault, set up the way the relay does it, with the setup key's real signature. */
  async function activeVault(factory: any, relay: any, trader: any, overrides: any = {}) {
    const setup = privateKeyToAccount(generatePrivateKey());
    const tradingKey = privateKeyToAddress(generatePrivateKey());
    const deadline = (await now()) + 3600n;
    const signature = await relay.signTypedData({
      domain: { name: "InkVaults", version: "1", chainId: 57073, verifyingContract: factory.address },
      types: { VaultApproval: [{ name: "trader", type: "address" }, { name: "tradingKey", type: "address" }, { name: "setupKey", type: "address" }, { name: "deadline", type: "uint256" }] },
      primaryType: "VaultApproval", message: { trader: trader.account.address, tradingKey, setupKey: setup.address, deadline },
    });
    const params = { name: "Fork", symbol: "vFORK", metadataURI: "", performanceFeeBps: 2000, maxDrawdownBps: 5000, minTraderShareBps: 0, maxLeverageX100: 500, allMarkets: false, allowedProducts: [2, 4], isPrivate: false, seedAssets: 1005n * U, ...overrides };
    await trader.writeContract({ address: INK.usdt0, abi: nadoAbi, functionName: "approve", args: [factory.address, 2n ** 200n] });
    const hash = await factory.write.createVault([params, tradingKey, setup.address, deadline, signature], { account: trader.account, gas: GAS });
    const receipt = await client.waitForTransactionReceipt({ hash });
    const [log]: any = parseEventLogs({ abi: factory.abi, logs: receipt.logs, eventName: "VaultCreated" });
    const vault = await viem.getContractAt("TraderVault", log.args.vault);
    const sub = subaccountOf(vault.address);
    await drain();
    const message = { sender: sub, signer: pad(tradingKey, { size: 32, dir: "right" as const }), nonce: await read(INK.endpoint, "getNonce", [vault.address]) };
    const signed = await setup.signTypedData({
      domain: { name: "Nado", version: "0.0.1", chainId: 57073, verifyingContract: INK.endpoint },
      types: { AddOrderSigner: [{ name: "sender", type: "bytes32" }, { name: "signer", type: "bytes32" }, { name: "nonce", type: "uint64" }] },
      primaryType: "AddOrderSigner", message,
    });
    await submit([concatHex([toHex(41, { size: 1 }), encodeAbiParameters(
      parseAbiParameters("((bytes32 sender,bytes32 signer,uint64 nonce) tx,bytes signature)"), [{ tx: message, signature: signed }])])]);
    await vault.write.finishSetup({ gas: GAS });
    await drain();
    await vault.write.activate({ gas: GAS });
    return { vault, sub };
  }
  const setStorage = (address: Address, slot: Hex, value: Hex) => rpc("hardhat_setStorageAt", [address, slot, value]);
  const snapshot = async () => { const id = await rpc("evm_snapshot", []); return { restore: () => rpc("evm_revert", [id]) }; };
  return { setStorage, snapshot, viem, client, read, impersonate, now, increaseTo, submit, tick, drain, fund, activeVault };
}
