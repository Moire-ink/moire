# Vault contracts

Trader vaults on the Nado perp exchange, Ink mainnet (57073). Not audited.

| Contract | Role |
|---|---|
| `TraderVault` | One vault: share token, epochs, NAV, fees, redemptions. EIP-1167 clone, not upgradeable. |
| `VaultFactory` | Creates vaults; needs the relay's EIP-712 approval of the two keys. |
| `LevelManager` | Deposit caps, paid upgrades and announced fee raises. Caps are append-only; the token can be replaced. |
| `BoostManager` | Paid, time-limited promotion of a vault. Vaults do not know about it. |
| `TokenShop`, `TokenCollector` | Shared code for selling something for the platform token. |
| `PlatformAdmin` | Owner, treasury, guardian, keepers. Every contract reads roles from here. |
| `nado/NadoLib`, `RedemptionQueue`, `VaultProfile` | Linked libraries, only to fit the 24 KB limit. Stateless. |

## Commands

```
npm install
npm run build
npm run test:unit   # mocked Nado, no network
# test files in parallel: build once, then `npx hardhat test --no-compile <file>`; parallel builds break each other's cache
npm run test:fork   # deployed Nado bytecode on a fork; needs an RPC (INK_RPC_URL to override)
SEEDS=100,101 STEPS=300 npx hardhat test test/Invariant.test.ts
```

There are no exported ABI files: other packages read `artifacts/contracts/**/*.json` after `npm run build`.

Deployment (sends real transactions; environment variables are listed at the top of each script):

```
npx hardhat run scripts/deploy.ts --network ink --build-profile production
npx hardhat run scripts/handover.ts --network ink --build-profile production
```

Addresses go to `deployments/ink.json`, each one as soon as its contract exists. If a script stops half way, run it again with the same settings: it continues with what is there. It refuses other settings or other compiled code, and never overwrites a finished deployment. Empty variables (`PLATFORM_FEE_BPS=`) are errors.

To rehearse, run `npx hardhat node --network inkFork`, set `INK_RPC_URL=http://127.0.0.1:8545` and `DEPLOYMENT_FILE` to a new file. The scripts recognise a local address or a test node and refuse to use the live file for it. A remote fork that hides what it is would not be recognised: they print `LIVE NETWORK` or `Rehearsal on a fork` before sending anything.

## How an epoch works

1. An epoch lasts 30 minutes. Requests in its last 15 minutes, or later, join the next one. From that cutoff until the settlement a request is final: it can be neither cancelled nor added to (`RequestLocked`). Once the settlement is a day late it can be cancelled again. An open redemption never moves to another epoch; adding to it works only while its own epoch takes requests. `epochPending()` returns the requests of the current epoch, `totalPending()` also counts later ones, which can still be cancelled. If nobody is waiting, the first request starts a fresh epoch.
2. After those 30 minutes a keeper calls `settle`; six hours later anyone can. It reverts while one of our entries is in Nado's queue, or while Nado's onchain clock is behind the end of the epoch (`StalePrice`). Nado's prices were up to 7 minutes older than its clock when measured, so with 15 minutes no request should have seen the price it gets. Products whose market is closed (stocks at weekends) can have much older prices. Nado posts batches every 2 to 25 minutes, so expect to retry.
3. `settle` reads equity, charges the performance fee, mints deposits, pays redemptions first in, first out, then moves the difference to or from Nado.
4. Redemptions are priced when they are paid. If the cash is not here yet, `settle` queues a Nado withdrawal and the shares wait (and keep earning or losing) until the next `settle`. So a normal exit takes two settlements. The vault never owes a fixed amount it may not have.
5. `claim(account)` delivers shares and money. Anyone can call it; everything goes to `account`.

Useful views beyond `ITraderVault`: `epochTimes()`, `oldestRedemption()`, `reservedAssets()`.

## NAV

`nav = max(Clearinghouse.getHealth(sub, PNL), 0) + the same for isolated subaccounts + own free cash + receivable`.
`getHealth` emits events and cannot run in a view, so `nav()` recomputes it from the engines; the fork test checks that both agree on live accounts.
`nav()` walks every Nado product (about 100): use it through `eth_call`, not from another contract. `capacity()` calls it. A contract that needs the value cheaply can do what `settle` does: `NadoLib.readAccount` plus the vault's own cash (`balanceOf` less `reservedAssets()`) is `balances`, and `balances + receivable(balances)` is the value.

`receivable(balances)` is what is in no balance:

- **A deposit travelling to Nado.** If Nado ever dropped a deposit silently, that money would be lost and NAV would fall by its size.
- **Nado's withdrawal fees that leavers still owe.** The vault pays 1 USDT0 when it asks Nado for money, and the oldest unpaid batch gives it back out of its payment. Counted from the start, the fee moves the price of nobody: a lone leaver gets the value of the shares less exactly 1 USDT0 per withdrawal, those who stay lose nothing, a deposit made in between neither gains nor loses, and neither the performance fee nor the drawdown stop notices it.

**A loss deeper than the whole account.** `nav()` never goes below zero for a subaccount: what a vault owes Nado beyond its collateral is not subtracted from its cash. Should that ever happen, a batch settled meanwhile is paid without its part of the debt, and the next cash that `settle` sends to Nado repays the debt at the cost of those who stay. Nado liquidates an account while it still has collateral, and the vaults' leverage limits keep them far from that point, so it takes a price gap that jumps over the whole liquidation range. It is a known limit and not a protected case.

A batch gives back at most a tenth of its payment. `receivable` applies the same limit at the current value of the waiting shares, so the part of a fee above it lowers the price at once, for everybody. That happens with exits below 10 USDT0, or after many dropped withdrawals. With a very large `balances` the limit does not bind and the answer is the whole amount owed. Three kinds of fees are not charged to leavers: one that the caller of `retryWithdrawal` paid, because the vault had too little cash; the withdrawal that empties a closing vault while nobody waits; and those of the guardian's and operators' calls.

## Markets

A vault is created for all perp markets of Nado (`allMarkets: true`, `allowedProducts: []`) or for a fixed list of 1 to 128 existing ones (`allMarkets: false`, ascending). Any other combination reverts with `BadProducts`, so a forgotten list never means "all". Spot markets are refused.

- `config().allMarkets` says which kind it is. `allowedProducts()` returns what the vault may trade *now*: for "all" that is Nado's current list, new listings included, so read it again rather than storing it. An empty answer means no market at all.
- `tightenRisk(maxLeverageX100, allMarkets, allowedProducts)`: "all" can stay "all" (`true, []`) or become a list (`false, [...]`); leverage can go down to 1x (100), not below; a list can only shrink, `false, []` ends trading for good. A list never becomes "all" (`CannotLoosen`).
- **The contract cannot stop an order in another market.** Nado knows nothing of the list; the relay enforces it. What the contract does: when it takes margin out for an exit, it counts the vault's exposure in every market, on the list or not, spot included.
- That count reads Nado's own total of haircuts first and walks the markets only until every position is found, at most 256 markets and 100 positions. Whatever is not found by then is counted as if it had the smallest haircut (1%), so exposure is never too low; it may be too high, and then an exit gets less at first. **3 days after its settlement that estimate no longer limits it. This bounds the overestimate, not the payment**: from then on an exit can take 90% of the free initial margin, and if the open positions use all of it, that is nothing. It then waits until positions are closed; after 7 days the guardian can link an emergency signer to close them.
- **If Nado changes the functions the vault reads, `settle` can revert, and the vault cannot be upgraded.** Without `getHealthContribution`, `getProductIds`, `getBalance` or `getRisk` it reverts while an exit needs money from Nado and positions are open. The 3 and 7 day clocks start when a settlement accepts the exit, so for a new exit they do not start and the emergency path stays shut. The way out is to close all positions: a flat account needs no exposure count. Without `getHealth` nothing can settle at all, and there is no way out in the contract. Watch Nado's upgrades.
- Settlement gas grows with the positions a vault has open, about 40,000 each, more than with the markets Nado lists. Measured for a `settle` that also asks Nado for money: 2.1M with one position and 5.4M with 84 (84 markets listed), 3.7M and 10.9M with 200 listed, 4.4M with one position and 300 listed. **Ink refuses a transaction with a gas limit above 16,777,216** (its blocks hold 30M). At this rate a vault with somewhat over 300 open positions could no longer settle such an exit; the relay's cap of 50 open markets keeps it far below.

## Performance fee

The trader sets 0 to 25% at creation. The rate in force is stored in the vault (`config().performanceFeeBps`); `LevelManager.feeOf(vault)` adds the pending raise.

- **Lowering** (`vault.lowerPerformanceFee`) is free and immediate, and cancels a pending raise.
- **Raising** (`LevelManager.scheduleFeeRaise`) costs `feeRaisePrice` in the platform token and needs a notice of `feeRaiseDelay`: 3 days by default, the owner can set 1 to 7 for later raises. Paying again replaces the raise and restarts the notice. `cancelFeeRaise` refunds nothing. If the vault starts closing, the raise is dead.
- **A raise applies at the end of a settlement**, after that settlement has charged the old rate and paid redemptions, once both are true:
  1. the settled epoch stopped taking requests at or after `effectiveAt`. So its price is newer than `effectiveAt`, and every exit requested before that is in it or in an earlier epoch;
  2. redemptions of that epoch and all earlier ones are fully paid.

  Until it applies the old rate is charged, so an exit requested before `effectiveAt` never pays the new one. If `effectiveAt` finds the vault without recent settlements, it takes two.
- **What can delay a raise.** Exits from before the cutoff in 1, until they are paid. Later exits cannot, once that epoch is settled, because the queue is first in, first out. But the settlement itself can be postponed while nobody waits: the first request in an idle vault starts a fresh epoch, so requesting 1 wei and cancelling it every 15 minutes keeps the epoch from ending, and with it the fee and the raise. It costs only gas and takes nothing from anybody. An open redemption of 1 wei, by the trader or any holder, stops it: with a request waiting the epoch does not start afresh. It is paid at the settlement, so each epoch needs a new one.
- **Only settlements set the high-water mark.** A peak between two settlements is not recorded: no fee is taken on it, and if the price falls and climbs back, the climb is profit again, charged at the rate in force then. After a raise that is the new rate. So a vault with a pending raise should be settled regularly during the notice.
- The vault does not trust the answer of `LevelManager`: anything above 25% or not above the current rate is ignored, and a failing call leaves the old rate and lets the settlement go on. No owner function reaches a vault's rate or an announced raise.
- `setToken` with a different token sets `feeRaisePrice` to 0, which takes raises off sale until `setFeeRaisePrice(token, price)`, which reverts unless `token` is the current one. Raises already paid for stand.

An open exit keeps its epoch whatever happens, so neither a top-up nor a stranger calling `triggerAutoExit` can move it behind a raise. Only its owner can give the place up, by cancelling and asking again. While an exit is locked in an epoch, more shares of the same account have to wait for that settlement; an armed auto-exit waits too and stays armed.

## Boosts

`BoostManager.boost(vault, power, hours, expectedToken, maxPrice)` lets the trader of an Active vault promote it for a while, paid in the platform token. The trader approves the token to `BoostManager`, not to `LevelManager`.

- Price: `unitPrice * power * hours`, less a discount of `maxDiscountBps * hours / maxHours`, rounded up. `quote` returns it; 0 means not on sale. Splitting a boost never saves anything.
- At launch: power 10 to 500, 6 to 168 hours, 30% off at 168 hours. Hard bounds: power 10,000, 720 hours, 30%.
- Boosts add up, at most 16 at a time per vault, and each ends on its own. No refund, no early end; the owner cannot remove or change one.
- After deployment nothing is on sale until `setUnitPrice(token, price)`.
- `powerOf` counts time only. A vault that starts closing keeps its power until the boost ends: check `status()` before promoting it.

## Prices in the platform token

Every owner function that takes a price also takes the token it is meant for and reverts with `TokenChangedMeanwhile` if that is not the current one: `setPrice(token, level, price)`, `addLevel(token, cap, price)`, `setFeeRaisePrice`, `setUnitPrice`. While no token is set, `addLevel` takes address(0).

`BoostManager` reads token, burn share and factory from `LevelManager`, and owner and treasury from `PlatformAdmin`, so a handover covers it too. Its prices belong to the token they were set for: after `LevelManager.setToken` with another token nothing is on sale until the owner sets new prices. Going back to the earlier token also brings its last prices back, unless others were set in between.

## Constants worth knowing

| | |
|---|---|
| Epoch / request cutoff / public settle | 30 min / 15 min / +6 h |
| Locked request can be cancelled again | epoch 1 day overdue |
| Nado state this old closes the vault | 3 days |
| Redemption may ignore the vault's leverage limit | 3 days after the settlement that accepted it, still only free margin |
| Guardian may link an emergency signer | redemption unpaid 7 days after that settlement, and positions open |
| Guardian/keeper interventions (`linkEmergencySigner`, `removeEmergencySigner`, `recoverSubaccount`, `redepositToken`) | the first two share one turn per vault per day, the last two another |
| `retryWithdrawal` | 1 h after the last withdrawal, for everyone |
| Smallest deposit | 10 USDT0 |
| Cash kept for Nado's fees | topped up to 12 USDT0, redemptions never use the last 10 while the vault is open |
| Withdrawals while positions are open | at most 90% of the free initial margin |
| Remainder treated as flat | haircut up to 1 USDT0 (about 20 USDT0 of WETH, 50 of a BTC perp) |
| Withdrawals below 10 USDT0 | wait up to a day |
| Written off when a vault closes | what is left on Nado, if it is 2 USDT0 or less, or no more than Nado's fee should that ever be higher; never above 10 USDT0. With more than that, but less than the fee, the vault waits for a lower fee |
| Withdrawal fee (1 USDT0) | borne by the redeemers of the batch that is first in line, at most 10% of their payout; in `nav()` until they are paid, so the price does not dip |

If a vault has less free cash than Nado's fee, `retryWithdrawal`, `finishSetup`, `linkEmergencySigner`, `removeEmergencySigner` and `recoverSubaccount` take the fee from their caller (approve the vault first). `settle` cannot: it succeeds without asking Nado for money, and somebody has to call `retryWithdrawal`. Keep some USDT0 on the keeper.

If everybody asks to leave an open vault without positions and more than 2 but less than 10 USDT0 (or not more than Nado's fee) are left on Nado, that rest is not fetched, and the last 10 in cash are not paid out. Nothing is lost; it is paid when the trader closes the vault or when more money arrives on Nado. Apart from the trader, only the drawdown stop or a halt of Nado closes such a vault.

## Who can take money

No function sends a vault's money to an address chosen by the caller. That does not mean nobody can take it:

- **The holder of a trading key** (the relay) can lose it on purpose to an accomplice on the exchange.
- **The guardian, during an emergency, has full economic control of the vault.** An emergency exists once a matured redemption is unpaid for 7 days while positions are open. The guardian can then link a signer of its choice. That signer can trade against an accomplice, or move quote to a sibling subaccount (Nado's TransferQuote). `nav()` cannot see siblings, because Nado has no list of them, so `settle` then pays redeemers far too little and burns their shares; the money later returns to whoever still holds shares. There is no onchain check for this: hiding money and losing it look the same, and a check would also stop exits after a real loss. The owner can appoint itself guardian at any time, without delay.
- An honest guardian must bring all quote back to the main subaccount or the vault (`recoverSubaccount`, `redepositToken`) **before** the next `settle`.
- Outside an emergency the guardian can only pause deposits and return stray money. `emergencyLinked()` shows whether a signer was ever linked.
