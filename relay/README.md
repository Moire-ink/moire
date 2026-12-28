# moire relay

The backend of [moire](https://moiretrade.ink), trader vaults on the Nado perp exchange on Ink. The trader of a vault never holds a key to its account. They sign what they want to do; the relay checks it against the vault's limits and only then signs an order for Nado. It also runs the vaults: it settles epochs, frees money for people who leave, fires stops, and serves the HTTP API that the website uses.

One Node process, one SQLite file, one runtime dependency ([viem](https://viem.sh)). Node runs the TypeScript directly; there is no build step.

- [API.md](API.md): every endpoint, message type and error code
- [`../contracts`](../contracts): the vault contracts the relay works for

> Neither the relay nor the contracts have been audited.

## How an order travels

1. **Intent.** The trader signs an EIP-712 message (`OrderIntent`, `CloseIntent`, …) with their wallet, or with a session key that the wallet has authorised for one vault. It carries a nonce and a deadline.
2. **Admission.** `http.ts` parses it and `service.ts` checks signature, nonce and deadline. The same message sent twice gives the same answer and never a second order. Orders of one vault are handled one at a time.
3. **Judgement.** The relay looks at the account, the oracle price and the order book, and hands everything to the risk engine, a pure function in `risk/engine.ts`. A refusal comes back as a list of rule codes, and nothing is sent.
4. **Order.** The relay builds the Nado order, signs it with the vault's trading key, writes it to the database and then sends it. After a crash it looks up what became of it instead of sending again.
5. **Watching.** From then on it follows the order through Nado's event stream and archive, books fills and their cost against the vault's budgets, and takes resting orders off the book when they no longer pass the rules. Until a fill is confirmed the order counts at its worst allowed price.

The engine measures prices against the less favourable of the oracle price and the middle of the book. It bounds the price of an order (bands), its size (book depth, open interest, leverage, margin) and the running total of what bad prices have cost the vault (budgets over 24 hours, 7 and 30 days). [`risk/limits.ts`](src/risk/limits.ts) has every number with its reason, and `GET /v1/config` returns the ones in force.

## Source map

| Path in `src/` | |
|---|---|
| `main.ts`, `app.ts` | Start and stop of the process; how the parts are put together |
| `config.ts` | Environment variables, checked at start |
| `addresses.ts` | Command line helper: the public addresses that belong to a master secret |
| `keys.ts` | Derives every key from the master secret |
| `messages.ts` | The EIP-712 messages of traders and admins, and their strict parsing |
| `http.ts`, `views.ts`, `errors.ts` | The HTTP API, how rows look in it, error type |
| `service.ts` | Orders, cancels, approvals and the state of each vault, behind one lock per vault |
| `sessions.ts` | Session keys and access tokens |
| `terminal.ts` | Closing, reversing, ladders, and "how much could I send now" |
| `triggers.ts` | Take profit, stop loss, trailing stops, stop entries |
| `standing.ts` | Limit orders that last longer than an hour, renewed every hour |
| `feed.ts` | Server-sent events for a trader's screen |
| `keeper.ts` | The background loop: setup, reconciliation, margin for exits, settlement, forced reductions |
| `autoexit.ts`, `spot.ts` | Stop loss and take profit of depositors; selling tokens that somebody sent to a vault's account |
| `gate.ts` | Whether a vault should take deposits now, and why not |
| `traders.ts`, `public-apis.ts` | Who may open a vault; lookups at X and Ethos |
| `chain.ts` | Ink: several RPCs with failover, contract reads, keeper transactions |
| `indexer.ts`, `ledger.ts` | Contract events into SQLite; what can be worked out from them |
| `fees.ts`, `pnl.ts`, `showcase.ts` | Performance fee changes, position results, boosts and top vaults |
| `market.ts`, `live.ts`, `volumes.ts` | Prices and books with their age, warm state for active vaults, usual daily volume of each market |
| `risk/engine.ts`, `risk/limits.ts`, `risk/types.ts` | The rules, their numbers, their types |
| `risk/unwind.ts` | Plans the slices in which the relay reduces positions |
| `risk/detector.ts` | Looks for losses that keep going to the same counterparties |
| `risk/hours.ts` | Trading sessions of stocks, commodities and currencies |
| `nado/sign.ts` | Nado's order structs, digests, nonces and the order appendix |
| `nado/client.ts`, `nado/http.ts`, `nado/stream.ts`, `nado/history.ts` | Gateway and archive, connections, event stream, a wallet's trading history |
| `db.ts`, `log.ts`, `units.ts` | Storage, JSON logs that mask secrets, fixed-point arithmetic |

## Keys, and what the relay can do with money

All keys come from one 32-byte master secret by HKDF-SHA256 (`keys.ts`). The database never holds a key, and losing it loses none.

| Key | Used for |
|---|---|
| Trading key, one per vault | Registered as an order signer of the vault's Nado account. Places and cancels orders. Bound to chain, factory, trader and a counter, so it is of no use for another vault. |
| Setup key, one per vault | Linked to the account while a vault is being set up, to register the trading key. The contract unlinks it before the vault can take deposits. |
| Approver | Signs the approval that the factory asks for when a vault is created |
| Keeper | Sends `settle` and other keeper transactions, and pays their gas |

**The relay cannot** withdraw a vault's money to an address of its choice: withdrawals from Nado arrive at the vault contract, and the contract pays only its shareholders. It cannot change the fee or the terms of a vault, and it cannot set the price of an epoch, which the contract computes from Nado's own contracts.

**The relay can** trade a vault's account, and so it can lose its money. The limits are enforced here and not on chain. Whoever runs the relay, or gets hold of the master secret, can place orders that this code would refuse. Depositors have to trust the operator on this point.

The master secret deserves the care that follows from this:

- Keep it in a secret store and hand it to the process only: not in a file next to the code, not in shell history. The relay never logs it.
- Run the relay on a machine that does nothing else, behind a proxy, with `HOST` at `127.0.0.1`.
- Keep an offline copy. Without it nobody can sign for existing vaults, and their positions can only be closed through the guardian's emergency path in the contract.
- There is no rotation for vaults that exist. If the secret may have leaked, `KILL_SWITCH` does not help, because it stops this relay and not a copy of the key; the guardian's emergency path is the remedy.

## Running it

Node 24 or newer.

```sh
npm ci
cp .env.example .env                    # fill in the three required settings
node --env-file=.env src/addresses.ts   # the approver and keeper addresses for the contracts
node --env-file=.env src/main.ts        # DRY_RUN unless told otherwise
```

The factory has to know the approver (`setRelaySigner`), and `PlatformAdmin` the keeper. A relay looks after the vaults whose keys come from its own secret and ignores all others.

### Settings

| Variable | Default | |
|---|---|---|
| `RELAY_MASTER_SECRET` | required | see above |
| `FACTORY_ADDRESS`, `FACTORY_DEPLOY_BLOCK` | required | |
| `CHAIN_ID` | 57073 | Ink; 763373 is Ink Sepolia |
| `DRY_RUN` | `true` | nothing is sent to Nado or the chain. Live trading on mainnet also needs `CONFIRM_MAINNET`. |
| `RPC_URLS` | public ones | comma separated. **Live on mainnet: at least two different hosts, better three.** Ownership and contract-wallet signatures count only when two hosts agree; with two, one outage stops admin actions. |
| `TRUST_PROXY` | `false` | set it behind a reverse proxy, else all visitors share one rate limit. Never without one: the header could be forged. |
| `KEEPER_INTERVAL_MS`, `KEEPER_VAULT_TIMEOUT_MS` | 5000, 20000 | pause between passes; time for one vault before the others go on without it |
| `KEEPER_LATE_MS` | 45000 + twice the interval | a vault the keeper has not got through for this long takes only reduce-only orders |
| `MIN_DISK_FREE_MB` | 500 | below it the alert `DISK_LOW` is raised and `/v1/health` is not `ok` |
| `MAX_SETTLE_HOLD_SEC` | 2700 | how long a settlement may wait for margin to be freed, from the cutoff on. With 30-minute epochs and a cutoff 15 minutes before the end: at most one epoch late. |
| `RISK_LIMITS_JSON` | `{}` | overrides of `src/risk/limits.ts`; an unknown field stops the start |
| `KILL_SWITCH` | `false` | stops trading; exits go on |
| `TRADER_RULES_JSON` | `{}` | what a trader needs for a new vault, see below; an unknown field stops the start |
| `BOOST_MANAGER_ADDRESS`, `BOOST_MANAGER_BLOCK` | none | the contract that sells boosts, and the block it was deployed in. Without it `/v1/boosts` is empty and says `enabled: false`. Boosts never touch trading or eligibility. |
| `WARM_STATE` | `true` | keeps account, book and prices of vaults in use at hand through Nado's stream, so that an order needs no read first. `false`: every order reads anew; slower, the rules are the same. |
| `ETHOS_CLIENT` | `vault-relay` | the name the relay gives to Ethos' API, as Ethos asks for |
| `DEV_SKIP_TRADER_CHECKS` | `false` | every wallet may open a vault. The relay does not start with it when trading live on mainnet. |

[`.env.example`](.env.example) has the rest.

### Who may open a vault

A linked X account always. Besides that, `TRADER_RULES_JSON` (0 switches a rule off):

| Field | Default |
|---|---|
| `minDaysSinceFirstTrade` | 60 |
| `minPnlUsdt0` (all time, all accounts of the wallet; the lower of total and perps only) | 500 |
| `minVolumeUsdt0` | 100000 |
| `minActiveDays` (days with a trade) | 15 |
| `minEthosScore` (unknown to Ethos passes) | 1200 |

The owner of `PlatformAdmin` can replace these, and approve or refuse single wallets, with signed actions while the relay runs (`POST /v1/admin/trader-actions`). Those are kept in the database and win over the environment.
The relay asks `publish.x.com`, `api.ethos.network` and Nado's archive. If one is down, new approvals wait; vaults that exist do not depend on them.

### Limits by the size of a market

| Field | Default | |
|---|---|---|
| `smallVolumeX18` | $2,000,000 | a market that trades less on a usual day is small |
| `smallVolumeMarginBps` | 2000 | to become large it needs this much more |
| `smallPositionBps` | 2500 | position, orders and stop entries in one small market, of equity; 0: no limit |
| `thinMarkets` | 1 | small positions in thin markets; 0 closes them |
| `thinPositionBps`, `thinTotalBps` | 100, 300 | one thin market, and all of them together |

The usual day comes from the daily volumes in Nado's archive, read once a day and kept in the database (`volumes.ts`). [API.md](API.md), "Small markets", has the rules.

### Limits that are off by default

| Field | Example | What it adds |
|---|---|---|
| `platformMaxLeverageX100` | 500 | a platform cap below the vault's own maximum. `maxMarginUsageBps` applies in any case. |
| `turnover24hX100` | 2000 | a cap on traded volume. Without it high fees only raise the alert `FEES_HIGH`. |
| `maxDailyLossBps` | 800 | reduce-only after a bad day, before the vault's drawdown stop |
| `maxRestingX100` | 500 | a cap on the total worth of resting orders |
| `fundingCloseDayBps` | 70 | closes a position that has paid much funding, instead of only blocking new risk |

## Tests

```sh
npm run typecheck
npm test                          # offline, a few minutes
node test/fuzz.ts 1000 1          # random trading with stops: number of runs, first seed
```

Everything runs offline against in-memory stand-ins for Nado, Ink, X and Ethos (`test/fake.ts`). Signatures, digests and appendices are compared with the output of Nado's own SDK (`test/vectors`). Two tests compare the relay's ABIs with the compiled contracts and are skipped until `npm run build` has been run in `../contracts`.

## Operating it

**Supervision.** Run it under something that starts it anew when it ends, with a pause of some seconds. It ends by itself when ten passes of the keeper in a row have failed for at least a minute, for instance because the disk is full or the database is locked. Orders in flight are safe: each is on disk before it is sent and is looked up after the start.

**Watch `GET /v1/health` from outside.** Stop losses, take profits, trailing stops and stop entries live in this process and not at Nado, so a position without a running relay is unprotected.

**Backups.** At start the relay checks the database with SQLite's `quick_check` and refuses a damaged one. That finds broken pages and rows, not an index that disagrees with its table. The full check takes much longer, so do it on a copy, once a day: `sqlite3 relay.db "VACUUM INTO 'copy.db'"` (safe while the relay runs; never copy the file itself without its `-wal`), then `sqlite3 copy.db "PRAGMA integrity_check"`. Keep the copy only if it answers `ok`. If the database is lost, restore a copy; never begin with an empty one while vaults have orders or positions.

**Capacity.** Nado allows 2400 request weight a minute per IP. Half is for the keeper, 640 for traders, 420 for public pages. A vault with a position or orders costs the keeper about 10 to 20 per pass, an idle one about 30 every 30 seconds, so one IP serves some dozens of vaults at most. When it gets tight, idle vaults wait and those with money at stake go first. An open terminal costs a read after each order and one every few seconds; triggers cost one shared price read a second, however many there are.

### When something fails

| What | What happens, and what to do |
|---|---|
| The relay is down | No stop fires. Resting orders leave Nado within an hour, long ones too. After the start a stop whose price is reached at that moment fires; one whose price came back meanwhile does not. A trailing stop goes on from the best price on disk, and long orders return if they pass the rules. |
| Nado's archive is down (`ARCHIVE_DOWN`) | New risk is refused, resting orders are pulled, positions are reduced at a tight price band only. Epochs settle. |
| Position and fills do not match (`FILLS_UNCONFIRMED`) | After 15 seconds the vault may only reduce. If it does not end by itself, compare both at Nado, then send `resume_vault`. |
| `UNWIND_COST_CAP` | A forced exit found no fair price and has cost 1% of equity in 24 hours (2% in 7 days, 3% in 30). It goes on at up to 10 bps. Look at the book first; `widen_unwind_vault` allows up to 150 bps for an hour. |
| `SETTLE_FAILING` | The contract refuses to settle for a reason that does not end by itself; the alert names it. It is raised after about two minutes. After about ten, if exits wait and a second RPC confirms it, the vault may only reduce and its positions are closed in the ordinary way, since a vault without positions settles with fewer reads. An RPC that does not answer never counts. |
| `VAULT_UNREADABLE` | The RPC answers, but the vault's value cannot be computed on chain. Only closing is allowed; the last known price stands in for it. |
| `GAS_TOO_HIGH` | Ink takes no transaction above 16,777,216 gas. The call is tried again every ten minutes; a settlement becomes cheaper with fewer open markets. |
| `KEEPER_LATE`, `keeperFailures` above 0 | Nothing new is opened; closing works. The log has the reason. |
| `DISK_LOW` | Make room. On a full disk orders are refused and vaults are not looked after. |
| `COUNTERPARTY` | The detector has halted the vault, and it is flattened at the tight band. Look at the trades, then `resume_vault` if they are in order. |
| `COUNTERPARTY_LOSS`, `SMALL_MARKET_POSITION` | Information for the operator, in the log and the database. The public API does not show them. |
| `TRIGGER_UNFILLED` | A stop or take profit found no buyer within its price rule in an hour of trying. The position is still open. |
| `STOP_WAITS_FOR_FILLS` | A stop has fired, and the archive has not said for a minute how much its entry bought. What is certain has been closed; the rest follows when the archive answers. If it stays away, close by hand. |
| `SETTLEMENT_HELD` | An announced fee raise is not taking effect, or an epoch was restarted three times in a row, because the first request keeps arriving after the cutoff. The trader sees it too, with what to do. |
| `SPOT_NOT_SOLD` | Somebody sent another token to the vault's account at Nado, and it could not be sold for the reason given. Until it is gone, a closing vault does not become `Closed`. The relay tries again every hour. |

## Limits and known weaknesses

- **The rules live off chain.** The contracts know nothing of price bands, budgets or the list of markets. They hold as long as this relay, and nobody else, has the trading keys.
- **One secret for everything**, without rotation for existing vaults.
- **The rules limit losses, they do not prevent them.** A trader can lose money through bad decisions up to the vault's leverage and drawdown stop. The cost budgets put a ceiling on what bad prices can take in a period.
- **The counterparty detector works with statistics.** It can halt an honest vault, and it is no proof in either direction. It stands behind the budgets and does not replace them.
- **Stops are not orders at Nado.** They need this process, they follow the oracle price, and they keep to a price rule. After a jump, or in a thin book, a position can stay open for a while or be closed in parts.
- **One process.** There is no second instance to take over. A restart takes seconds, a lost machine as long as it takes to restore a copy.
- **Other people's services.** Prices, books and fills come from Nado. When they are missing or old, the relay refuses new risk rather than guess.

Please report vulnerabilities as described in [SECURITY.md](../SECURITY.md).

## License

[Business Source License 1.1](LICENSE).
