# moire

Trader vaults on [Nado](https://nado.xyz), on Ink mainnet. A trader opens a vault, people deposit USDT0, and the vault trades perps on Nado from its own subaccount. Depositors hold a share token and leave at the vault's net asset value.

Site: https://moiretrade.ink · Docs: https://moiretrade.ink/docs · X: https://x.com/moireink · support@moiretrade.ink

**The contracts have not been audited.**

## What is here

| Folder | Contents |
|---|---|
| [`contracts/`](contracts) | The vault contracts deployed on Ink, their deployment scripts and tests. Start with [its README](contracts/README.md). |
| [`nado/`](nado) | How we talk to Nado: order signing, the order appendix, and the HTTP and WebSocket clients. |

The website and the order relay, with its risk rules, are not in this repository.

## How it uses Nado

- **Each vault is its own Nado account.** The vault contract owns the default subaccount, deposits collateral and asks for withdrawals through Nado's endpoint. See `contracts/contracts/nado/`.
- **Trading goes through a linked signer.** The vault links a trading key held by our relay. The trader signs an order intent; the relay checks it against the vault's limits, signs the Nado order and sends it. The trader never holds a key to the account.
- **Builder attribution is in the order appendix.** `makeAppendix` in `nado/src/nado/sign.ts` writes the builder ID (bits 48 and up) and the fee rate (from bit 38, in units of 0.1 bps). The tests compare it with output of Nado's own SDK.

## Deployed on Ink (chain 57073)

| Contract | Address |
|---|---|
| VaultFactory | `0x622ae02ebfe892b9c71d8a4c9d9d9c9b89819f17` |
| TraderVault (implementation) | `0x7E9609fD699570de686e595F45872fEa88F025Ab` |
| LevelManager | `0xb507c6ef0b9a4676dc7095dea2b01ba1ad82fe69` |
| BoostManager | `0xef7f532f6237263bb424afe4822304fdbe27fff2` |
| PlatformAdmin | `0x724204e9613e94c404c7addcf933ba99bdf28b93` |

Everything the deployment recorded is in [`contracts/deployments/ink.json`](contracts/deployments/ink.json).

## Run the tests

```
cd contracts && npm ci && npm run build && npm run test:unit
npm run test:fork     # against Nado's deployed code on a fork of Ink

cd nado && npm ci && npm test     # Node 24 or newer
```

## Security

Please report problems privately to support@moiretrade.ink.

## License

MIT
