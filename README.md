<p align="center">
  <a href="https://moiretrade.ink"><img src="assets/banner.jpg" alt="moire: tokenized trader vaults. On Nado, built on Ink." width="100%"></a>
</p>

<p align="center">
  <a href="https://moiretrade.ink">Site</a> ·
  <a href="https://moiretrade.ink/docs">Docs</a> ·
  <a href="https://x.com/moireink">X</a> ·
  <a href="relay/API.md">API</a> ·
  <a href="mailto:support@moiretrade.ink">support@moiretrade.ink</a>
</p>

<p align="center">
  <a href="https://github.com/Moire-ink/moire/actions/workflows/ci.yml"><img src="https://github.com/Moire-ink/moire/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
</p>

# moire

A trader opens a vault, people deposit USDT0, and the vault trades perps on [Nado](https://nado.xyz) from an account of its own. Depositors hold a share token, priced at the vault's net asset value, and ask to leave whenever they want.

The trader never holds a key to the account. They sign what they want to do, and the relay checks it against the vault's limits before anything reaches the exchange. This repository has both halves: the contracts that hold the money and the backend that places the orders.

> **The contracts have not been audited.** You can lose part of a deposit or all of it. The [risk page](https://moiretrade.ink/docs/risk) says how, and whom you have to trust.

## How it works

```mermaid
flowchart LR
    D([Depositor]) -- "USDT0 in, shares out" --> V
    T([Trader]) -- "signed order intent" --> R
    subgraph Ink
        V[TraderVault<br/>shares, NAV, fees, exits]
        N[Nado contracts<br/>collateral, positions]
    end
    subgraph Backend
        R[Relay<br/>risk checks, signing]
        K[Keeper<br/>pricing, exits, stops]
    end
    X[Nado order book]
    V <-- "collateral" --> N
    R -- "signed order" --> X
    X -- "fills" --> N
    K -- "settle" --> V
    K -- "reduce to pay exits" --> X
```

- **One vault, one Nado account.** The vault contract owns the account. Withdrawals from Nado can only arrive at the vault.
- **Deposits and exits are priced in rounds** of at least 30 minutes, from the balances and prices in Nado's own contracts. Nobody can send in a price.
- **Every order is checked first**: price against oracle and book, size against depth and open interest, leverage, losses to spread and slippage, and whether losses keep going to the same counterparty.
- **Exits come first.** If a vault lacks free cash, the keeper reduces positions to pay those who leave. How long that takes depends on the market and on Nado.
- **The code of a vault cannot be changed**, by us or by anybody else.

## Repository

| Folder | What it is | Start here |
|---|---|---|
| [`contracts/`](contracts) | Vaults, factory, levels and boosts in Solidity, with deployment scripts, unit, invariant and fork tests | [contracts/README.md](contracts/README.md) |
| [`relay/`](relay) | The backend: order checks and signing, keeper, stops and the HTTP API, in TypeScript | [relay/README.md](relay/README.md) |

## Deployed on Ink

Chain ID 57073. The source of every contract is verified in the explorer.

| Contract | Address |
|---|---|
| VaultFactory | [`0x4f41917e769a9705aa5257084b105ad6264d9483`](https://explorer.inkonchain.com/address/0x4f41917e769a9705aa5257084b105ad6264d9483?tab=contract) |
| TraderVault (implementation) | [`0xf572840712f33330649906E38f25A10C6dF40f8b`](https://explorer.inkonchain.com/address/0xf572840712f33330649906E38f25A10C6dF40f8b?tab=contract) |
| LevelManager | [`0xa3df89c616b99044d5beba5126d19f636f44146f`](https://explorer.inkonchain.com/address/0xa3df89c616b99044d5beba5126d19f636f44146f?tab=contract) |
| BoostManager | [`0x9862d8e772a1518f86dba50106dc75de7db9f9f2`](https://explorer.inkonchain.com/address/0x9862d8e772a1518f86dba50106dc75de7db9f9f2?tab=contract) |
| PlatformAdmin | [`0x7fa6ee55a6dc57d2ec94c19f7b131e70c21d84cd`](https://explorer.inkonchain.com/address/0x7fa6ee55a6dc57d2ec94c19f7b131e70c21d84cd?tab=contract) |

Libraries and settings are in [`contracts/deployments/ink.json`](contracts/deployments/ink.json). A vault is genuine if `isVault(address)` on the factory says so.

## How it uses Nado

- **Account.** The vault contract owns the default subaccount, deposits collateral and asks for withdrawals through Nado's endpoint: [`contracts/contracts/nado/`](contracts/contracts/nado).
- **Trading key.** The vault links a signer that belongs to the relay. It can place and cancel orders; it cannot withdraw.
- **Builder attribution** is written into the order appendix by `makeAppendix` in [`relay/src/nado/sign.ts`](relay/src/nado/sign.ts). The tests compare signatures and appendices with the output of Nado's own SDK.

## Run it

Contracts need Node 22 or newer, the relay needs Node 24 or newer.

```sh
cd contracts && npm ci && npm run build && npm run test:unit
npm run test:fork     # against Nado's deployed code, on a local fork of Ink

cd ../relay && npm ci && npm run typecheck && npm test
```

## Security

Please report vulnerabilities privately: see [SECURITY.md](SECURITY.md).

## License

`contracts/` is under the [MIT License](LICENSE). `relay/` is under the [Business Source License 1.1](relay/LICENSE): read it, test it and build on it; running it in production needs our permission until it turns into MIT on the date in the file.
