# Security

## Reporting a vulnerability

Write to **support@moiretrade.ink** with the subject "Security". Please do not open a public issue, and do not try the problem out on vaults that hold other people's money: a local fork of Ink is enough to show it (`npm run test:fork` in `contracts/` sets one up).

Helpful to include:

- what an attacker needs, and what they gain or what others lose;
- the steps, or a failing test;
- the contract address or the commit you looked at.

We will confirm that we received the report, tell you what we found, and credit you when it is fixed if you wish.

## In scope

- The contracts in `contracts/`, as deployed at the addresses in the [README](README.md).
- The relay in `relay/` and its API at `api.moiretrade.ink`.
- The site at `moiretrade.ink`.

Not in scope: Nado, Ink, USDT0 and other third parties, denial of service by volume, and social engineering.

## What is already known

The contracts have not been audited, and vaults cannot be upgraded. The trust assumptions, such as what the relay, the guardian and the owner could do, are described on the [risk page](https://moiretrade.ink/docs/risk) and in [contracts/README.md](contracts/README.md).
