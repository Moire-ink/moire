import hardhatToolboxViemPlugin from "@nomicfoundation/hardhat-toolbox-viem";
import { configVariable, defineConfig } from "hardhat/config";

const solc = {
  version: "0.8.28",
  settings: { optimizer: { enabled: true, runs: 1 }, viaIR: true, evmVersion: "cancun" },
};

export default defineConfig({
  plugins: [hardhatToolboxViemPlugin],
  // Same settings in both profiles, so tests run the bytecode that would be deployed.
  solidity: { profiles: { default: solc, production: solc } },
  networks: {
    // chainId 57073: Nado swallows slow-mode failures only when the chain id is not 31337
    inkFork: {
      type: "edr-simulated",
      chainType: "op",
      chainId: 57073,
      forking: { url: process.env.INK_RPC_URL ?? "https://rpc-gel.inkonchain.com" },
    },
    ink: {
      type: "http",
      chainType: "op",
      chainId: 57073,
      url: process.env.INK_RPC_URL ?? "https://rpc-gel.inkonchain.com",
      // Resolved only when this network is used
      accounts: [configVariable("INK_DEPLOYER_KEY")],
    },
  },
});
