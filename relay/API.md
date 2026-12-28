# Relay HTTP API (v1)

Base URL is configured by the website. JSON in, JSON out. CORS origins come from `CORS_ORIGINS`.

Conventions
- Prices, amounts and USD values ending in `X18` are **decimal strings** holding an integer scaled by 1e18.
- `...Assets` values are strings in USDT0 base units (6 decimals), as in the contracts.
- Times are unix **seconds**. Addresses are lowercase in responses; any valid casing is accepted.
- Errors: `{"error":{"code":"...","message":"..."}}` with a 4xx/5xx status. A `5xx`/timeout on an intent is **not** a rejection: send the same signed intent again (it is idempotent) or read the order.
- Two refusals mean "later", not "no": `429` (`RATE_LIMITED`, `VAULT_BUSY`) and `503 BUSY`. The nonce is not spent; the same signed intent can be sent again. New codes may be added: show `message` for a code you do not know.
- Public reads that need Nado are shared between visitors, limited per visitor (an IPv6 /64 counts as one) and have their own share of Nado's quota. When it is used up, pages get figures up to a minute old (see `updatedAt`), or `503 BUSY`.
- The relay fails closed. If prices, the book or on-chain state cannot be read, new orders are rejected with `DATA_UNAVAILABLE` or a `STALE_*` rule.

## Signing (EIP-712)

Domain for every message a trader signs:

```ts
{ name: "moire", version: "1", chainId, verifyingContract: factory }
```

`chainId`, `factory`, the domain and the types are also returned by `GET /v1/config`; read them from there.

```ts
OrderIntent: [
  { name: "vault",      type: "address" },
  { name: "productId",  type: "uint32"  }, // Nado perp product id
  { name: "isBuy",      type: "bool"    },
  { name: "priceX18",   type: "uint128" }, // limit price, multiple of priceIncrementX18
  { name: "amountX18",  type: "uint128" }, // base size, multiple of sizeIncrementX18
  { name: "orderType",  type: "uint8"   }, // 0 limit, 1 IOC, 2 FOK, 3 post-only
  { name: "reduceOnly", type: "bool"    }, // only with orderType 1 or 2 (Nado rule)
  { name: "expiration", type: "uint64"  }, // seconds; when a resting order lapses, max `maxOrderTtlSec` ahead
  { name: "nonce",      type: "uint64"  }, // any value unused for this vault, e.g. Date.now()
  { name: "deadline",   type: "uint64"  }, // seconds; relay refuses the intent after this, max `maxIntentAgeSec` ahead
]
CancelIntent: [
  { name: "vault",      type: "address"   },
  { name: "digests",    type: "bytes32[]" }, // empty = cancel everything
  { name: "nonce",      type: "uint64"    },
  { name: "deadline",   type: "uint64"    },
]
```

Must be signed by `config().trader` of the vault (a normal wallet, or an ERC-1271 contract wallet) or by one of its session keys, see "Trading terminal".
There is no "market" type: use IOC with a limit price. The limit price is what caps the loss, so the risk engine charges by it.

**The id of an order** can be worked out before sending, so that a page can match the answer, the stream and `/rejections` with what it sent:

```ts
const hash = hashTypedData({ domain, types, primaryType, message });                  // what was signed
const id = signer ? keccak256(encodePacked(["bytes32", "address"], [hash, signer]))   // signed by a session key: `signer` is its address
                  : hash;                                                             // signed by the trader's wallet
```
The same goes for every message that places something (orders, replaces, closes, reverses, ladders, close-all, triggers). What one message makes several of has ids of its own:
rung `k` (from 0) of a ladder `keccak256(encodePacked(["bytes32","uint32"], [id, k]))`; the order for market `p` of a close-all `keccak256(encodePacked(["bytes32","uint32"], [id, p]))`; orders fired by a trigger `"<trigger id>:<n>"` and renewals of a long order `"<standing id>:<n>"`, `n` from 1. The order of a stop entry has the trigger's id. These are the relay's ids; `digest` is Nado's.

## Public reads

### `GET /v1/health`
`{ ok, dryRun, killSwitch, chainId, gateway: "active"|"failed"|"unreachable", lastKeeperTick, keeperFailures, diskLow, diskFreeMb, time }`
`keeperFailures`: passes of the keeper in a row that did not come to their end; anything but 0 needs a look, and nothing new is opened meanwhile. `diskLow` and `diskFreeMb`: the disk with the relay's database, `null` when unknown. `ok` is false for either.

### `GET /v1/config`
`{ chainId, factory, dryRun, domain, types, limits, builder: { id, feeRate } | null, traderRules: { rules, source }, features: { boosts }, boostManager, sessions, nado: { gateway, archive } }`. `traderRules`: see "Traders". `features`: what is switched on. More names may appear; one that is missing is off, and its pages must not be shown.
`limits` are the platform risk limits (basis points unless named otherwise); see `src/risk/limits.ts` for every field.
Three limits are **off by default and then `null`, which means "no such limit", not zero**: `platformMaxLeverageX100`, `turnover24hX100`, `maxDailyLossBps`. `maxRestingX100` and `fundingCloseDayBps` are off when `0`. `thinMarkets` `1`: thin markets are open for small positions; `0`: they are closed and all other `thin...` fields mean nothing. `smallPositionBps` `0`: no limit in small markets. See "Small markets".
In `dryRun` nothing is sent to Nado or the chain. The website must show that clearly.

### `GET /v1/markets`
`{ markets: [{ productId, symbol, assetClass, category, status: "open"|"reduce_only"|"closed", reasons: [{code,message}], oraclePriceX18, bidX18, askX18, priceIncrementX18, sizeIncrementX18, minNotionalX18, volume24hX18, openInterestX18, fundingRate24h, maxLeverageX100, thin, class: "large"|"small"|"thin", maxPositionBps, volumeDayX18 }] }`
`assetClass` (`crypto|us_equity|commodity|fx|unsupported`) is the class whose rules and trading hours apply. `category` (`crypto|equity|commodity|fx|null`) says what the market is about and is only for grouping: XAUT is `commodity` but trades by the rules of `crypto`, and an `unsupported` market can have a category and still cannot be traded. `null`: not known.
Every perp Nado lists, also those that cannot be traded now. `status` is the relay's own view (liquidity, trading hours). A vault can trade a market only if it is also in the vault's own list (`markets` in `GET /v1/vaults/:vault`).
`thin: true`: the market is too small for the ordinary rules (volume, open interest, depth or spread). With `limits.thinMarkets` off it is then `reduce_only` and `reasons` say why; with it on it is `open` for small positions.
`class`: how much a vault may hold there, see "Small markets"; `maxPositionBps` is that limit in basis points of equity, `null` without one. `volumeDayX18`: the median of the last seven whole days, `null` when not known.
`maxLeverageX100` is the platform's own cap, `null` when there is none (default): then only the vault's `maxLeverageX100` and the margin rule (`MARGIN_BUFFER`) apply. The list is up to 20 seconds old.
`openInterestX18` is one-sided USD (Nado reports both sides summed). `fundingRate24h` is a number, a fraction per 24h.

### `GET /v1/vaults/:vault`
```json
{ "vault":"0x..","trader":"0x..","tradingKey":"0x..","subaccount":"0x..","status":"Setup|Active|Closing|Closed",
  "markets":{ "all":false,"products":[2,4] },
  "setup": { "step":"awaiting_deposit|awaiting_link|adding_signer|awaiting_signer|unlinking|activating|done|error", "detail":null },
  "mode":"normal|reduce_only|halted", "reasons":[{"code":"PENDING_REDEMPTION","message":"..."}],
  "level":1, "capAssets":"20000000000", "remainingAssets":"0", "fee": Fee,
  "refuseDeposits":false, "refuseDepositsReasons":[{"code":"UNEXPECTED_SIGNER","message":"..."}],
  "traderProfile": TraderProfile, "approval":{ "origin":"rules|manual|dev_bypass", "at":0 },
  "exitFunding":{ "state":"none", "failed":false, "reason":null, "unpaidShares":"0", "since":null },
  "forcedUnwind":{ "atCostCap":false, "widenedUntil":null }, "updatedAt":0 }
```
**`Fee`**: the trader's share of profits.
```json
{ "currentBps":1000, "pending":{ "newBps":2000, "effectiveAt":1790000000, "announcedAt":1789740800, "state":"announced|due", "held":null } }
```
`pending` is `null` when no raise is announced. A raise is announced at least three days ahead (the contract's delay) and applies **at a coming settlement** after `effectiveAt`, not at that very second: `state` `due` means the time has passed and the old fee is still in force. Word it "applies at a coming settlement after <date>". `pending.held` is `null` or `{ "since":0, "restarts":3, "remedy":"KEEP_REDEMPTION_OPEN", "message":".." }`: somebody keeps making and cancelling requests, which starts the idle vault's epoch anew each time, so it cannot be settled (seen three times in a row, or once while the raise has been due for over two hours). **Show it to the vault's trader** with the remedy: request a redemption of a very small amount and leave it open until the vault has settled; repeat if a second settlement is needed. The relay cannot do this for them. While a raise is announced the keeper settles the vault once a day, on a new high (0.5% above the high-water mark, at most every 4 hours) and right before the date, so that earlier profit is charged at the old rate. `currentBps` `null`: not read yet. A lower fee applies at once and is only an event.

`markets`: what the vault may trade. `products` is always the full list, also when `all` is true: then it is what Nado lists now and grows by itself with every new market. An empty list means no market at all, never "all". `null`: not read yet; allow nothing then.
`traderProfile`: see "Traders". `approval`: how this vault came to be allowed; `null` for vaults older than this rule.

**`refuseDeposits`: while true, the website must not offer deposits into this vault** and should show the reasons. Treat a missing field or a failed request as true. Codes:
`UNEXPECTED_SIGNER` (somebody other than the relay may trade or move this vault's Nado account; show it as a serious warning, also to existing holders),
`STATE_UNKNOWN` (the relay could not check the vault in the last 2 minutes), `VAULT_NOT_ACTIVE`, `KILL_SWITCH`, `ADMIN_HALT`, `COUNTERPARTY` (halted because losses went to a small group of wallets), `NOT_TRADED_FROM_RELAY`, `ISOLATED_POSITION`. It is a warning by the relay: the contract itself does not know about it and still accepts deposits.
For a vault with `UNEXPECTED_SIGNER` the relay signs no orders and approves no USDT0; it still settles, so exits go on.

`forcedUnwind.atCostCap`: closing this vault's positions has cost as much as allowed, so the relay goes on at a tight price only and the exit takes longer. `widenedUntil`: the owner has allowed more until then.

`exitFunding` tells how redemptions that are settled but not paid yet stand:

| `state` | meaning | `failed` |
|---|---|---|
| `none` | nothing is waiting | false |
| `in_flight` | Nado is processing a deposit or withdrawal | false |
| `arrived` | the money is in the vault; the next settle pays it | false |
| `retry_wait` | money is missing and nothing is on its way; the contract allows the next try an hour after the last one (two epochs of 30 minutes) | true |
| `retry_ready` | the same, and a retry is possible now | true |
| `no_fee_cash` | the same, and the vault cannot pay Nado's fee itself; the keeper pays within its daily limits, or anyone can by calling `retryWithdrawal()` with 1 USDT0 approved to the vault | true |
| `blocked` | the contract refuses a retry for `reason`, usually because margin is still in use (`NothingToWithdraw`) or Nado's on-chain state is old (`StalePrice`) | false |

`reason` is the contract's error name or text from the last check, `since` the time this state began (as seen since the relay started).
`level`/`capAssets` are read from `ILevelManager`; the number of levels is never assumed.

### `GET /v1/vaults/:vault/equity`
`?from=&to=` (seconds, optional). `{ equityX18, effectiveEquityX18, navAssets, sharePrice, grossSharePrice, highWaterMark, updatedAt, history:[{ time, equityX18, sharePrice }] }`
`sharePrice`, here and in `history`, is **net**: what a share is worth after the performance fee earned but not charged yet, `highWaterMark + (gross - highWaterMark) * (1 - fee)` above the mark and the plain price below it. It is what depositors should see. `grossSharePrice` is the contract's `sharePrice()`, live NAV over supply **without** that deduction: a page that reads `sharePrice()` from the chain itself has to make the same correction. A settlement charges the fee and moves the mark, and then both are equal. `navAssets` and `equityX18` are gross.
`equityX18` is live Nado equity. `navAssets` is the on-chain figure used for epochs and can lag it slightly. It also counts the vault's own cash, a deposit on its way to Nado and the withdrawal fees that leavers still give back.
`effectiveEquityX18` is equity minus everything requested for redemption; leverage is measured against it.
Nado's exchange takes a withdrawal out of the account within seconds, the chain shows it only up to 40 minutes later. In between `equityX18` is already without that money, so the relay no longer counts it in `withdrawals.owedX18` and `requestedX18`: nothing is subtracted twice, no position is closed for it, and the trader can go on with what is left.
History only contains what this relay actually observed; it is empty for a new vault.

### `GET /v1/vaults/:vault/positions`
`{ positions:[Position], updatedAt }`
```json
{ "productId":2,"symbol":"BTC-PERP","amountX18":"-500000000000000000","notionalX18":"..","entryPriceX18":"..","oraclePriceX18":"..","unrealizedPnlX18":"..",
  "avgEntryPriceX18":"..","realizedPnlX18":"..","feesX18":"..","fundingPaidX18":"..","openedAt":1766440000 }
```
`amountX18` negative = short. **Show `avgEntryPriceX18` as the entry price**: the average price of what is open, without fees and funding, worked out from the vault's own trades. `entryPriceX18` comes from Nado's balance and mixes in fees, funding and profit already taken; it is the price at which closing now would leave nothing (before the closing fee), and `unrealizedPnlX18` belongs to it: it already contains those three.
`realizedPnlX18` (without fees), `feesX18` (negative: a net rebate) and `fundingPaidX18` (negative: received) count since `openedAt`, when the position was last at zero or turned round. So price profit alone is `amount * (oracle - avgEntry)`, and `realized + that - fees - funding` is about `unrealizedPnlX18`.
All five are `null` while the trades known to the relay do not add up to the position (some seconds after a trade). Funding is booked by Nado every hour and read every ten minutes.

### `GET /v1/vaults/:vault/fills`
Past trades, newest first. Needs the access token (see "Trading terminal"). `?limit=` (default 50, at most 200), `productId=`, `before=<next of the page before>`.
`{ "fills":[Fill], "next":"4711-0x.." }`, `next` `null` on the last page. `Fill` is the `fill` event of the stream plus
`{ symbol, realizedPnlX18, orderId, kind, triggerId, standingId }`: `realizedPnlX18` without the fee, `null` for a trade that only opened; `kind` and the ids as in `Order`, `null` when the trade came from no order of this relay.
A page never shifts when new trades come in. `idx` + `digest` is unique, also across the stream and this list.

### `GET /v1/vaults/:vault/fee-rates`
`{ "tier":0, "updatedAt":0, "builderFee":{ "id":1,"feeRate":10 }, "markets":[{ "productId":2,"symbol":"BTC-PERP","takerX18":"150000000000000","makerX18":"-80000000000000" }] }`
What Nado charges this vault now, as a share of the traded value (1.5e14 = 1.5 bps; negative: a rebate). It follows the vault's volume; the answer is at most ten minutes old. `tier` may be `null`. `builderFee` as in `/v1/config`: `null`, or paid on top. Public.

### `GET /v1/vaults/:vault/orders`
`?status=open|all` (default `open`), `limit` (max 200). `{ orders: [Order] }`
```json
{ "id":"0x<intent hash>","digest":"0x..","productId":2,"symbol":"BTC-PERP","isBuy":true,"priceX18":"..","amountX18":"..",
  "filledX18":"..","orderType":0,"reduceOnly":false,"source":"trader|relay","status":"..","reason":null,"createdAt":0,"expiration":0,
  "author":"0x..","viaSession":false,"kind":"order|replace|close|reverse|ladder|trigger|renewal|relay","standingId":null,"askedX18":null }
```
`askedX18`: set on a close or a reverse that the execution cost budgets did not pay for as it was signed, so that it went at a better price or for a part (see `/closes`): the size that was asked for, at most the position. What `filledX18` is short of it is still open and needs a better price. Else `null`, also on the orders of a take profit or stop loss, whose `reason` tells it.
`status`: `submitting` (sent, outcome not confirmed), `open`, `filled`, `cancelled` (also expired; may be partly filled), `failed`, `dry_run`. Rejected intents are not orders; see `/rejections`.
An IOC or FOK order gets its final `status` and `filledX18` as soon as they are known, usually within a second or two; so does a resting order that has traded whole, or that Nado has just cancelled. The limits (`/risk`, `/allowance`, preview) go on counting it as open for up to about 20 seconds, until Nado's archive has confirmed it.
`source: "relay"` marks orders the relay placed to free margin or close positions; their `author` is `null`. `author` is the wallet behind the order, also when a session key signed.

### `GET /v1/vaults/:vault/rejections`
`?limit=` `{ rejections:[{ intentHash, productId, isBuy, time, violations:[{code,message}] }] }`

### `GET /v1/vaults/:vault/risk`
```json
{ "mode":"normal","reasons":[],"leverageX100":150,"maxLeverageX100":300,
  "marginUsageBps":1200,"budgets":{
    "executionCost24h":{"usedX18":"..","reservedX18":"..","limitX18":".."},
    "executionCost7d":{"usedX18":"..","reservedX18":"..","limitX18":".."},
    "executionCost30d":{"usedX18":"..","reservedX18":"..","limitX18":".."},
    "turnover24h":{"usedX18":"..","limitX18":".."},
    "dailyLossBps":{"used":0,"limit":800},"drawdownBps":{"used":0,"limit":3000},
    "fundingPaid24h":{"usedX18":"..","limitX18":".."},
    "forcedUnwind24h":{"usedX18":"..","limitX18":"..","widenedUntil":null},
    "observed24h":{"turnoverX18":"..","feesX18":"..","lossBps":0}},
  "sizeLimits":[{ "productId":7,"symbol":"..","class":"small","...":"as sizeLimit in /allowance" }],
  "withdrawals":{"requestedX18":"..","owedX18":"..","withdrawableX18":"..","shortfallX18":".."},
  "alerts":[{"time":0,"code":"COUNTERPARTY","message":".."}],"updatedAt":0 }
```

`turnover24h` and `dailyLossBps` are **absent when there is no such limit** (default); do not show a missing one as zero. `observed24h` has the same figures, and fees, without a limit.
`executionCost*` counts what was lost to prices (the worse of oracle and mid), without fees. Each trade counts as the share of the equity it was made with, so `usedX18` grows when money comes in (it is `cost * max(1, equity now / equity then)`), and new deposits do not bring a used budget back; `reservedX18` is for orders still open and includes a sudden move of the price against them.
`sizeLimits`: every market with a position, an open order or an armed stop entry. Worked out without order books, so a market that is thin only by its book shows as `small` or `large` here.
`fundingPaid24h` is an estimate for all markets together, less what other positions earned, and never less than the one market that cost most. `forcedUnwind24h` is the cost of the relay's own reductions.

`requestedX18`: Nado money needed for all open redemption requests, after cash already in the vault. `owedX18`: the part that can no longer be cancelled
(settled but unpaid batches, plus requests of the current epoch from its cutoff on; requests that already belong to the next epoch do not count). The cutoff is read from the contract's `epochTimes()` (now 15 minutes before the end of a 30-minute epoch); read it there too, never assume it. Only `owedX18` makes the relay close positions and puts the vault in `PENDING_REDEMPTION`.

## Traders

A wallet may open a vault when it has linked a public X account and has a history on Nado. The wallet's own Nado accounts are its history: no extra proof is needed, because the wallet signs the link and creates the vault.
All of this concerns **new** vaults only. A deleted tweet, a lower score or a refusal never stops a vault that exists.

### Linking X

1. `POST /v1/traders/:wallet/x-challenge` with `{ "handle": "alice" }` →
```json
{ "message":{ "trader":"0x..","handle":"alice","nonce":"1234","expiry":"1790000000" }, "code":"moire-k7m2qp9xw4tz",
  "tweetText":"I am linking my wallet 0x.. to my moire trader profile. Code: moire-k7m2qp9xw4tz",
  "intentUrl":"https://x.com/intent/post?text=..", "validForSec":1800 }
```
2. The trader signs `message` (same EIP-712 domain as intents, `types.XLink` from `/v1/config`) and posts the tweet. It may be changed, but must contain the full wallet address and the code, and be public.
```ts
XLink: [ { name:"trader", type:"address" }, { name:"handle", type:"string" }, { name:"nonce", type:"uint64" }, { name:"expiry", type:"uint64" } ]
```
3. `POST /v1/traders/:wallet/x-link` with `{ "link": message, "signature":"0x..", "tweetUrl":"https://x.com/alice/status/123" }` → `TraderProfile`. Repeating it is harmless.

Errors: `400 BAD_INTENT` `BAD_CHALLENGE` `CHALLENGE_EXPIRED`, `401 BAD_SIGNATURE`, `422 X_TWEET_NOT_FOUND` (deleted, protected, or too new: try again in a few seconds) `X_WRONG_AUTHOR` `X_CODE_NOT_FOUND`, `409 X_ALREADY_LINKED` (one X account, one wallet) `X_LINKED_TO_VAULT` (a trader with vaults cannot move to another account without the platform), `503 X_UNAVAILABLE`, `503 BUSY`, `429 RATE_LIMITED`. After a `503` or `429` the same request can be sent again until the challenge expires.

### `GET /v1/traders/:wallet`
`TraderProfile`, public. Stored facts only; every part is `null` until it is known.
```json
{ "trader":"0x..",
  "x":{ "handle":"alice","url":"https://x.com/alice","tweetUrl":"https://x.com/alice/status/123","avatar":"/v1/traders/0x../avatar?v=1f3a9c02","status":"verified|tweet_missing|conflict","verifiedAt":0,"checkedAt":0,"previousHandles":[] },
  "ethos":{ "score":1450,"level":"known","url":"https://app.ethos.network/profile/x/alice","checkedAt":0 },
  "nado":{ "hasAccount":true,"accounts":1,"firstTradeAt":0,"lastTradeAt":0,"activeDays":41,"pnlX18":"..","perpPnlX18":"..","volumeX18":"..","accountValueX18":"..","maxDrawdownBps":1830,"asOf":0,"checkedAt":0,
    "pnlHistory":[ { "time":1761955200,"pnlX18":"0" }, { "time":1762041600,"pnlX18":"41250000000000000000" } ] },
  "eligibility":{ "eligible":true,"origin":"rules|manual|dev_bypass" }, "vaults":["0x.."] }
```
- `x.status`: `tweet_missing` after two looks that did not find the tweet; `conflict` when the account turned out to be linked to an older wallet too. A renamed account keeps its link; `handle` and `previousHandles` follow.
- `ethos.score` `null`: Ethos does not know or has not scored the account. Show "no score", not zero.
- `nado` sums all cross-margin accounts of the wallet with their isolated positions, without the vaults. `pnlX18` leaves out deposits and withdrawals and includes open positions. `asOf` is the time of the newest point.
- `maxDrawdownBps` is computed from daily points: falls within a day are not in it. Call it "at least".
- `nado.pnlHistory`: all-time PnL over time, oldest first, computed like `pnlX18` (no deposits or withdrawals, open positions included), so the **last point equals `pnlX18`** and has the time `asOf`. It starts just before the first trade and has at most 120 points: all there are for a young account, else evenly spread ones plus the all-time high and low. Points are a day apart or more, not always equally far: draw them by `time`. `[]`: the wallet never traded. `null`: not known yet (stored by an older version; filled in at the next check, within minutes for a trader with a vault). **Only in this answer**; `traderProfile` of a vault and `profile` of `/eligibility` leave the field out.
- `x.avatar`: path on this relay of the account's picture, or `null` (link not `verified`, or no picture known): then draw the first letter. See below.

### `GET /v1/traders/:wallet/avatar`
The picture itself (`image/jpeg` or `image/png`, up to 128 KB, about 200x200), from the relay's own copy, so visitors' browsers call no third party. Use the path from `x.avatar` behind the relay's address: `v` changes with the picture, so it may be cached for a day. `404 NOT_FOUND` when there is none. The relay learns the address of the picture from Ethos and renews its copy with the Ethos check; asking for it never causes a request to anybody.

### `GET /v1/traders/:wallet/vaults?session=0x..`
For the vault switcher: all vaults of one wallet (at most 50) in one request. Public. It asks Nado nothing: figures are what the relay saw last, a few seconds old while a terminal is open or a position exists, up to half a minute otherwise.
```json
{ "time":0, "vaults":[{ "vault":"0x..","status":"Active","mode":"normal","reasons":[],"equityX18":"..","leverageX100":150,"unrealizedPnlX18":"..",
    "positions":2,"openOrders":3,"updatedAt":0,"session":{ "active":true,"expiry":1766443600 } }] }
```
`leverageX100` counts positions, not resting orders. `mode` and the figures are `null` until the relay has looked at the vault. `session` is there only with `?session=` (the address of the session key): `null` when this key has no session in that vault.

### `GET /v1/traders/:wallet/eligibility`
Checks now what is older than an hour (Ethos: six hours). `Eligibility` plus `rulesSource` and `profile`.
```json
{ "trader":"0x..","eligible":false,"origin":"rules","rulesSource":"settings|admin","rules":[
    { "id":"x_verified","threshold":null,"value":null,"status":"pass","waived":false,"message":"@alice" },
    { "id":"days_since_first_trade","threshold":60,"value":34,"status":"fail","waived":false,"message":"Days since the first trade on Nado" },
    { "id":"pnl","threshold":500,"value":812.4,"status":"pass","waived":false,"message":".." },
    { "id":"volume","threshold":100000,"value":2400000,"status":"pass","waived":false,"message":".." },
    { "id":"ethos_score","threshold":1200,"value":null,"status":"pass","waived":false,"message":"Not known to Ethos, which counts as neutral" } ],
  "profile": TraderProfile }
```
`eligible` `null`: something is `unknown` right now, ask again later. `value` is `null` when there is none. Money is in USDT0 as a plain number here. `waived`: not met, but the owner approved the wallet by hand.
A rule that is switched off is absent. `active_days` (days with trades, at least 15) is on by default; `not_refused` only when the owner refused the wallet. `pnl` is the lower of total and perps only.

### `GET /v1/accounts/:wallet/fee-changes`
For the portfolio page: announced raises and fee changes of the last 14 days in the vaults where this wallet has shares or a request.
```json
{ "account":"0x..","vaults":[{ "vault":"0x..","trader":"0x..","traderX":{"handle":"alice","status":"verified"},"shares":"..","pendingRedeemShares":"0","pendingDepositAssets":"0",
    "fee": Fee, "changes":[{ "type":"raised|lowered|raise_cancelled","bps":2000,"time":0,"tx":"0x.." }] }],
  "unchecked":[], "time":0,"indexedToBlock":0,"indexedToTime":0 }
```
Only vaults with news are listed. `bps`: the new fee, or the raise that was cancelled. `unchecked`: vaults with news whose holdings could not be read; ask again before saying "no changes".

## Creating a vault

### `POST /v1/vault-approvals`
Body `{ "trader": "0x.." }` → `{ trader, tradingKey, setupKey, deadline, signature, factory, chainId }`

**Only for eligible traders** (see "Traders"):
- `403 NOT_ELIGIBLE` with `{ "error":{...}, "eligibility": Eligibility }` (`eligibility` is absent if the owner refused the wallet at that very moment)
- `503 ELIGIBILITY_UNKNOWN` with the same body: X, Ethos or Nado could not be asked. Not a refusal; try again later.
- `400 BAD_INTENT` when the address is itself a vault; `503 KILL_SWITCH`.

Pass these straight into `factory.createVault(params, tradingKey, setupKey, deadline, signature)`, sent **from `trader`**.
Asking again before the vault is created returns the same keys with a fresh deadline. Approval lasts `approvalTtlSec` (default 1 hour).
Nothing is reserved on chain and this call needs no signature: the keys are useless to anyone except as this trader's vault.

The signature is EIP-712, by the relay's approver key (the address the factory must be configured with):
```
domain  { name: "InkVaults", version: "1", chainId, verifyingContract: factory }
type    VaultApproval(address trader,address tradingKey,address setupKey,uint256 deadline)
```

After the transaction is mined the relay finds the vault by event and finishes setup itself. Poll `GET /v1/vaults/:vault` until `setup.step` is `done`.

## Trading

Signed by the vault's trader, or by a session key named in `signer` (see "Trading terminal").

### `POST /v1/vaults/:vault/intents`
Body `{ "intent": { ...OrderIntent, integers as decimal strings (numbers accepted when safe) }, "signature": "0x.." }`

- `200 { "accepted": true, "order": Order, "decision": Decision }`. `order.status` can be `submitting` if Nado did not answer in time.
- `422 { "accepted": false, "decision": Decision }`: refused by the risk engine. The nonce is spent; sign a new intent to retry.
- `401 BAD_SIGNATURE`, `400 BAD_INTENT` / `INTENT_EXPIRED`, `404 UNKNOWN_VAULT`, `409 NONCE_USED` (same nonce, different intent), `429 RATE_LIMITED` (tries without an answer count too), `429 VAULT_BUSY` (two intents of this vault are already being processed), `503 DATA_UNAVAILABLE`, `503 BUSY`. After a `429` or `503` the nonce is not spent.
- The same signed intent sent several times at once gives one order and the same answer to all.
- `502 NADO_REJECTED`: Nado refused it. `error.message` carries Nado's text; the order is stored as `failed`.

`Decision = { ok, mode, violations: [{code,message}], metrics: { referencePriceX18, worstCaseCostX18, expectedAvgPriceX18, leverageAfterX100, orderNotionalX18, depthX18 } }` (metric values may be null)
`worstCaseCostX18` is measured from `referencePriceX18` (the worse of oracle and mid, no longer the oracle alone). For orders that can rest it includes a sudden move of 10 to 50 bps, so it is not zero for a limit order at the market.

### `POST /v1/vaults/:vault/preview`
Body `{ "intent": {...} }`, no signature. `200 { decision }`. Same checks, nothing stored or sent. Use it for live feedback in the order form.
With a valid access token of this vault (`Authorization: Bearer <token>`, see `/access`) forecasts come from an allowance of their own, 180 at once and 8 per second, which other pages from the same address do not touch, and while the terminal's stream is open they are answered from what the relay has at hand. Without a token, or with one that has ended, the limits for visitors apply.
A forecast on shared data: the book is up to 1.5 seconds old, the account up to 5. `429 RATE_LIMITED` or `503 BUSY` only mean that there is no forecast now; the order itself can still be sent.

### `POST /v1/vaults/:vault/cancels`
Body `{ "cancel": {...CancelIntent}, "signature": "0x.." }` → `200 { "cancelled": ["0x.."] }`. Allowed in every mode, including halted. One cancel-all per 10 seconds and up to 25 single cancels besides it, else `429 RATE_LIMITED`: Nado limits each trading key, and the relay needs a part for its own cancels.

## Trading terminal

### What the browser reads from Nado itself

Nado answers any origin (CORS) and its market streams need no key. Each visitor then uses their own per-IP allowance at Nado (2400 weight a minute, 100 websocket connections), so **none of this passes through the relay**.

| For | Source (`https://api.prod.nado.xyz`) |
|---|---|
| Candles | `POST /archive/v1` `{"candlesticks":{"product_id":2,"granularity":60,"limit":500}}`, live: stream `latest_candlestick` |
| Order book | `POST /gateway/v1/query` `{"type":"market_liquidity","product_id":2,"depth":100}`, then stream `book_depth` (changes every 50 ms; when `last_max_timestamp` is not the `max_timestamp` you had, events were lost: load the book again) |
| Recent trades | `POST /archive/v1` `{"matches":{"product_ids":[2],"limit":100}}`: keep `is_taker: true` (each trade is there once per side); price = abs(`quote_filled` + `fee`) / abs(`base_filled`), a buy when `base_filled` > 0, time from `txs` with the same `submission_idx`. Live: stream `trade`. **Not** `/archive/v2/trades`: its prices include the taker's fee, so they are off by a few bps and do not match the stream or the candles |
| 24h volume, open interest, funding | `GET /archive/v2/contracts`, live: stream `funding_rate` |
| Best bid and offer of all markets | stream `all_bbo` |

Streams: `wss://api.prod.nado.xyz/gateway/v1/subscribe`, message `{"method":"subscribe","stream":{"type":"book_depth","product_id":2},"id":1}`. Subscriptions do not survive a reconnect. Take the base URL from `/v1/config` `nado`: it differs on the test network.
Whether a market is open for a vault, and why not, still comes from `GET /v1/markets`.

### Sessions: trading without a wallet popup

The browser makes a throwaway key, the wallet authorises it once for **one vault**, and from then on orders and cancels are signed by that key.

```ts
TradingSession: [
  { name: "vault",      type: "address" },
  { name: "sessionKey", type: "address" }, // address of the key the browser made
  { name: "scope",      type: "string"  }, // exactly config().sessions.scope; readable in the wallet
  { name: "expiry",     type: "uint64"  }, // seconds; at most config().sessions.maxSec from now
  { name: "nonce",      type: "uint64"  }, // unused for sessions of this vault, e.g. Date.now()
  { name: "deadline",   type: "uint64"  }, // seconds, at most 300 ahead: until when the relay accepts this message
]
SessionRevoke: [
  { name: "vault",        type: "address" },
  { name: "sessionKey",   type: "address" }, // zero address = all sessions of the vault
  { name: "cancelOrders", type: "bool"    }, // true: also cancel the take profits and stop losses made with them
  { name: "nonce", type: "uint64" }, { name: "deadline", type: "uint64" },
]
```
`GET /v1/config` has `sessions: { scope, defaultSec: 43200, maxSec: 604800, maxActive: 5 }`.

- `POST /v1/vaults/:vault/sessions` `{ "session": TradingSession, "signature": "0x.." }` (the wallet's) → `200 Session`. Sending it again is harmless.
  A vault may have `maxActive` sessions at once. One more is never refused, because the keys of closed tabs are gone and would keep their trader out until they expire: it ends **the oldest one** (`replaced`). The orders and stops of the ended session stay, as after an expiry; a request of it that is still waiting is refused.
  `409 SESSION_ENDED` (a key that was revoked, replaced or has expired is never accepted again; make a new one), `409 NONCE_USED`, `403 NOT_THE_TRADER`, `403 TRADER_REFUSED`.
- `POST /v1/vaults/:vault/sessions/revoke` `{ "revoke": SessionRevoke, "signature": "0x.." }` → `{ "revoked": ["0x<key>"], "cancelled": ["0x<digest>"] }`. Takes effect before the answer, also for orders that are still waiting. **What the session left and could still open a position is cancelled in any case**: limit orders, long ones too, and stop entries; tell the trader before they sign. Take profits and stop losses stay, unless `cancelOrders` is true. With the zero address this concerns the sessions that were running. `cancelError` is set when Nado did not confirm. A session that expires by itself cancels nothing. A session key may revoke itself (log out): add `"signer": "0x<key>"`.
- `GET /v1/vaults/:vault/sessions` with an access token (below) → `{ "sessions": [Session] }`
```json
{ "sessionKey":"0x..","owner":"0x..","createdAt":0,"expiry":0,"lastUsedAt":null,"active":true,"endedReason":null }
```
`endedReason`: `expired` `revoked` `replaced` `trader_refused`.

**Using it**: every trading request below takes `"signer": "0x<session key>"` next to `signature`. Without `signer` the vault's trader must have signed. Each signer has nonces of their own.
A session can only place, replace and cancel orders and stops of its vault. Vault settings, sessions, admin actions, X links and approvals need the wallet; a session's signature is refused there.
All limits are those of the vault: more sessions never mean more orders or a larger budget.
Errors: `403 NOT_THE_TRADER` (unknown key), `403 SESSION_ENDED` (over; `endedReason` stands beside `error` in the body), `401 BAD_SIGNATURE`.

**If a session key is stolen**: whoever has it can trade this one vault until the session expires or is revoked, and can lose money for it within the vault's limits. It cannot withdraw, change anything about the vault, or prolong itself. Keep the key in memory or in `sessionStorage`, not longer than needed; offer "end all sessions".

### `POST /v1/vaults/:vault/access`
Body `{ "access": StreamAccess, "signature": "0x..", "signer"?: "0x<session key>" }` → `{ "token": "..", "expiresAt": 0 }`. For reading the private side: the stream, `fills`, `sessions` and `triggers`. It can do nothing else.
```ts
StreamAccess: [ { name: "vault", type: "address" }, { name: "nonce", type: "uint64" }, { name: "deadline", type: "uint64" } ] // deadline at most 60 s ahead
```
Send it as `Authorization: Bearer <token>`, never in the URL. It ends with its session, at the latest after 24 hours, and when the relay restarts (`401 BAD_TOKEN`: ask for a new one; with a session key that needs no popup).

### `GET /v1/vaults/:vault/stream`
Server-sent events, with the access token. `?products=2,4` (at most 3) adds `allowance` events for these markets. `EventSource` cannot send headers, so read it with `fetch`:

```ts
const r = await fetch(`${relay}/v1/vaults/${vault}/stream?products=2`, { headers: { authorization: `Bearer ${token}`, ...(lastId && { "last-event-id": lastId }) } });
// frames are separated by an empty line: "id: <id>\nevent: <type>\ndata: <json>\n\n"; lines starting with ":" are heartbeats, every 10 s
```
While it is open the relay keeps this vault's state warm, so that orders leave without waiting for a read. Open it whenever the terminal is on screen.

Every event has an `id` with a growing number. After a disconnect send the last one as `last-event-id`: you get everything since (about the last 500 events are kept). If that is impossible, e.g. after a restart of the relay, the first event is a new `snapshot`: replace all state with it. Without `last-event-id` a `snapshot` always comes first. No heartbeat for 25 s: reconnect.

| event | data |
|---|---|
| `snapshot` | `{ timeMs, mode, reasons, account, positions, orders, triggers, standing, sessions, allowance: [Allowance] }`; `account` and `positions` are `null` until read |
| `order` | `Order`, at every change of state (`submitting` → `open` → `filled` / `cancelled` / `failed`) |
| `fill` | `{ idx, digest, productId, isBuy, sizeX18, priceX18, feeX18, isTaker, timeMs }`, usually within half a second of the trade; `idx` + `digest` is unique |
| `positions` | `{ positions: [Position], updatedAt }`, the full list, as in `/positions` |
| `account` | `{ equityX18, effectiveEquityX18, freeMarginX18, leverageX100, maxLeverageX100, marginUsageBps, maxMarginUsageBps, updatedAt }` |
| `refusal` | `{ intentHash, kind, productId, isBuy, violations, timeMs }` |
| `mode` | `{ mode, reasons }` |
| `session` | `Session` |
| `trigger` | `Trigger` |
| `standing` | `Standing`: a long limit order, see "Long orders" |
| `allowance` | `Allowance`, at most every 2 s and only when it changed |

At most 3 streams per vault and 10 per visitor: `429 TOO_MANY_STREAMS`. The stream closes when the session ends.

### `GET /v1/vaults/:vault/allowance?products=2,4&slippageBps=10`
What could be sent now, per market (at most 5), found by asking the risk engine itself. Public. `slippageBps` (default 10, at most the taker band): how far from the reference the assumed market order's limit price is.
```json
{ "vault":"0x..","mode":"normal","reasons":[],"updatedAt":0,
  "markets":[{ "productId":2,"symbol":"BTC-PERP","reasons":[],
    "oraclePriceX18":"..","positionX18":"..",
    "buy":{ "referencePriceX18":"..","worstTakerPriceX18":"..","worstMakerPriceX18":"..",
            "market":{ "priceX18":"..","maxAmountX18":"..","limitedBy":["LEVERAGE"] },
            "limit":{ "priceX18":"..","maxAmountX18":"..","limitedBy":["COST_BUDGET_24H"] },
            "away":{ "priceX18":"..","maxAmountX18":"..","limitedBy":["LEVERAGE"] } },
    "sell":{ "...":"the same" },
    "reduce":{ "isBuy":false,"maxAmountX18":"..","priceX18":"..","limitedBy":[] },
    "fundingBpsPerDay":{ "ifLong":1.2,"ifShort":-1.2,"limit":50 },
    "sizeLimit":{ "class":"small","limitBps":2500,"limitX18":"5000..","limitedBy":"equity",
                  "longX18":"1200..","shortX18":"0","leftBuyX18":"3800..","leftSellX18":"5000..","thinTotal":null,"minEquityX18":null } }],
  "margin":{ "usageBps":1200,"limitBps":4000,"freeX18":"..","leverageX100":150,"maxLeverageX100":300 },
  "budgets":{ "executionCost24h":{"usedX18":"..","reservedX18":"..","limitX18":".."}, "...":"as in /risk" },
  "orders":{ "lastMinute":2,"perMinute":20,"last24h":40,"perDay":500,"resting":3,"maxResting":20 } }
```
- `market`: an IOC order at `priceX18`. `limit`: a resting order at `priceX18` = the reference (oracle or mid, whichever is worse for the vault). `away`: a resting order at `priceX18` or further from the market, where a sudden move cannot make it a bad price, so that it sets nothing of the cost budgets aside. Between the two the amount the budget pays for is `limit.maxAmountX18 × (limit.priceX18 − away.priceX18) / (price − away.priceX18)`, at most `away.maxAmountX18`. `maxAmountX18` is a multiple of the size step, `"0"` when nothing can be sent; `limitedBy` has the rule codes that stop the next larger size.
- `worstTakerPriceX18`, `worstMakerPriceX18`: the price band; a limit price beyond it is refused.
- `reduce`: closing the position, `null` without one.
- `sizeLimit`: the limit by the size of the market, in USD, see "Small markets". `longX18` and `shortX18`: what the position could grow to each way with everything that is open or armed. `leftBuyX18`, `leftSellX18`: what this limit alone leaves for a market order; other rules may allow less, so take sizes from `maxAmountX18`. `limitedBy`: `equity|depth|volume|open_interest`. `thinTotal`: `{ usedX18, limitX18 }` of all thin markets together, only in a thin one. `limitX18`, `leftBuyX18` and `leftSellX18` are `null` in a large market. `minEquityX18`: not `null` when Nado's smallest order does not fit; the equity from which it does.
It is a forecast: sizes for other prices come from `/preview`, and the order itself is judged anew.

### `POST /v1/vaults/:vault/replaces`
Cancel a resting order and place another as one step, for dragging an order in the chart. Body `{ "replace": ReplaceIntent, "signature", "signer"? }`, answers as for `/intents`.
`ReplaceIntent` = `vault`, `replaces` (bytes32, digest of the resting order), then `productId` … `deadline` exactly as in `OrderIntent`. Same market and side as the old order, `orderType` 0 or 3.
The new order passes every check as if the old one were gone already. If it is refused (`422`) or not sent, **the old order stays**. Nado does both in one step and only if the old order still has exactly the size the relay saw: otherwise `409 ORDER_CHANGED` (it was filled or cancelled meanwhile; the new order is not placed, look at the order list). `409 ORDER_GONE`: it is not open any more. Counts as one order.

### `POST /v1/vaults/:vault/closes`
Close a position, whole or in part, at the market. Body `{ "close": CloseIntent, "signature", "signer"? }`, answers as for `/intents`.
```ts
CloseIntent: [
  { name: "vault", type: "address" }, { name: "productId", type: "uint32" },
  { name: "amountX18", type: "uint128" },  // 0 = the whole position; never more than it
  { name: "slippageBps", type: "uint16" }, // how much worse than the reference the price may be: 1 to limits.takerBandBps (30)
  { name: "nonce", type: "uint64" }, { name: "deadline", type: "uint64" },
]
```
The relay works out side, size and limit price and sends a reduce-only IOC order. What the book does not take within that price stays open: look at `order.filledX18` in the stream and ask again. `409 NO_POSITION`.

`slippageBps` is the most it may cost, not what it will. Where the vault's execution cost budgets do not pay for that much on the whole size, the order goes at the widest price they do pay for, or for the part of the size that the book takes at such a price. `order.askedX18` is then the size that was asked for, here, in the stream and in `/orders`: compare it with `order.filledX18`, and tell the trader what is still open. It is refused with `COST_BUDGET_*` only when nothing would trade. The same holds for `closeAll`, a reduce-only IOC order sent to `/intents`, and, always for the whole size, `/reverses`.

### Take profit and stop loss

`POST /v1/vaults/:vault/triggers` with `{ "trigger": TriggerIntent, "signature", "signer"? }` → `200 Trigger`. `GET /v1/vaults/:vault/triggers` (access token) → `{ "triggers": [Trigger] }`, the armed ones and the last 50 others.
```ts
TriggerIntent: [
  { name: "vault", type: "address" }, { name: "productId", type: "uint32" },
  { name: "isBuy", type: "bool" },            // false closes a long, true closes a short
  { name: "triggerPriceX18", type: "uint128" },
  { name: "triggerAbove", type: "bool" },     // true: when the oracle price is at or above it, false: at or below
  { name: "amountX18", type: "uint128" },     // 0 = the whole position at that moment
  { name: "slippageBps", type: "uint16" },    // as in CloseIntent
  { name: "expiration", type: "uint64" },     // seconds, at most 30 days ahead
  { name: "nonce", type: "uint64" }, { name: "deadline", type: "uint64" },
]
```
A long's stop loss: `isBuy: false, triggerAbove: false`; its take profit: `isBuy: false, triggerAbove: true`. A short's are the reverse (`isBuy: true`).
```json
{ "id":"0x..","productId":2,"symbol":"BTC-PERP","isBuy":false,"triggerPriceX18":"..","triggerAbove":false,"amountX18":"0","slippageBps":30,
  "status":"armed|working|done|cancelled|expired|failed","reason":null,"author":"0x..","viaSession":true,"createdAt":0,"expiration":0,"triggeredAt":null,"orders":["0x<digest>"] }
```
Cancel with `POST /cancels`, putting the `id` among `digests`. An empty `digests` ("cancel everything") cancels orders only and **leaves triggers armed**: they protect. When the position is gone, its triggers are cancelled by themselves (`position_closed`), within seconds once every order and Nado confirm that it is closed, else after a minute, so a take profit and a stop loss do not need to know of each other. A cancel, a revoke or an edit that was answered with success is final: nothing is sent after it. An order that was at Nado already at that moment may still have traded; a resting one is taken back.
Errors: `409 NO_POSITION` (needs a position on the other side, or a resting order that would open one), `409 TRIGGER_ALREADY_MET`, `409 TOO_MANY_TRIGGERS` (40 per vault), `409 OPEN_MARKET_COUNT` (stop entries, see "Risk rule codes"), `409 SMALL_MARKET_LIMIT` `THIN_POSITION` `THIN_TOTAL` `VAULT_TOO_SMALL_FOR_MARKET` (stop entries, see "Small markets"), `400 BAD_INTENT`.

**Tell the trader plainly what these are.** The relay watches the oracle price about once a second and then sends reduce-only orders. They are not orders at Nado:
- While the relay is down or cannot read prices, nothing happens. After it returns it looks at the price as it is then: still beyond the trigger, it acts; come back in between, it does not.
- The price is protected as for every other order: at most `slippageBps` worse than the reference of that moment. After a jump, or in a thin book, a part or all of the position may stay open. The relay keeps trying every few seconds (`working`), at the then current price, and gives up after an hour of trying (`failed`, alert `TRIGGER_UNFILLED`). Time in which it could not try, because the relay was down, the vault halted or the market closed, does not count. The loss can be larger than the trigger price suggests.
- The execution cost budgets apply. Orders that can only make a position smaller have half as much again, and it is a share of `equityX18 - owedX18`: money that was asked back but has no price yet bears the loss too, so a position can still be closed when nearly everybody is leaving. An order is charged at the worst price it allows, so at high leverage they may not pay for `slippageBps` on the whole position. Then it is closed at the widest price that they do pay for, or in parts if the book asks for more. When they are used up, it goes on at the reference price only, which may not trade; `reason` is then the code of that budget.
- On a halted vault (`mode: "halted"`) nothing is sent. They stay armed after the session that set them ends.

### Long orders (GTC)

A limit order (`orderType` 0 or 3, in `/intents`, `/replaces` and `/ladders`) may have an `expiration` up to **30 days** ahead (`limits.maxStandingSec`). "Good till cancelled" = 30 days. Up to an hour it is an ordinary order. Beyond that it is a **standing order**: the relay keeps the signed intent and always has an order at Nado that lives for an hour at most (`limits.maxOrderTtlSec`), renewed a few minutes before it lapses.
```json
{ "id":"0x..","productId":2,"symbol":"BTC-PERP","isBuy":true,"priceX18":"..","amountX18":"..","filledX18":"..","orderType":0,"status":"live|waiting|done|cancelled|expired","reason":null,
  "digest":"0x<order at Nado now, or null>","author":"0x..","viaSession":true,"createdAt":0,"expiration":0 }
```
`GET /v1/vaults/:vault/standing` → `{ "standing": [Standing] }` (public, like orders: open ones and the last 50 others). In the stream: `standing` in the `snapshot`, and the event `standing`. An `Order` that belongs to one has `standingId`, else `null`; renewals have `kind: "renewal"`. Show one line per standing order, not one per renewal.
- Cancel with its `id` or the `digest` of its present order in `/cancels`, or with cancel-all. `/replaces` takes either as `replaces` and ends it; the new order stands for as long as its own `expiration` says.
- **Every renewal is judged by all rules anew**, and the keeper looks at every open order all the time as before. It ends for good (`cancelled`, `reason` has the rule codes) when the price has passed it, or when leverage, margin, budget or the list of markets no longer allow it, and when the vault is halted. It becomes `waiting` (nothing at Nado) while the vault may only reduce, the market is closed, or prices or the book are not usable, and returns by itself when they are.
- **Tell the trader**: a renewed order goes to the back of the queue at its price, about once an hour. While the relay is down nothing is renewed: the order leaves the book within an hour and comes back after the relay does, if it still passes.
- Renewals do not count towards `ordersPerMinute` and `ordersPerDay`. Standing and other resting orders together: `limits.maxOpenOrders`, waiting ones included; `409 TOO_MANY_ORDERS` beyond that.
- If Nado never confirms the very first order, the standing order ends (`cancelled`) and is not sent again by itself.
- It survives the end of the session that made it, except a revoke or the platform refusing the trader.

### Conditional orders: stop entry, levels, trailing stop, attached to an entry

`POST /v1/vaults/:vault/triggers` also takes `{ "conditional": ConditionalIntent, "signature", "signer"? }` → `Trigger`. The simple `trigger` above stays as it is.
```ts
ConditionalIntent: [
  { name: "vault", type: "address" }, { name: "productId", type: "uint32" }, { name: "isBuy", type: "bool" },
  { name: "reduceOnly", type: "bool" },        // true: closes (TP, SL, trailing). false: stop entry
  { name: "triggerPriceX18", type: "uint128" },// for a trailing stop: from where it starts to trail, 0 = at once
  { name: "triggerAbove", type: "bool" },      // fires (or starts to trail) at or above / at or below that price
  { name: "trailBps", type: "uint16" },        // trailing distance in bps of the best price so far (10 to 5000), or 0
  { name: "trailX18", type: "uint128" },       // or as a price distance, or 0. Only with reduceOnly
  { name: "amountX18", type: "uint128" },      // size; 0 = all of it (only with reduceOnly)
  { name: "shareBps", type: "uint16" },        // or a share, 1 to 10000 (only with reduceOnly, then amountX18 = 0)
  { name: "limitPriceX18", type: "uint128" },  // 0 = at the market, within slippageBps
  { name: "slippageBps", type: "uint16" },     // 1 to 30; ignored with a limit price (send 1)
  { name: "attachedTo", type: "bytes32" },     // digest or standing id of the entry order, or zero. Only with reduceOnly
  { name: "expiration", type: "uint64" }, { name: "nonce", type: "uint64" }, { name: "deadline", type: "uint64" },
]
```
`Trigger` has these fields too: `reduceOnly, trailBps, trailX18, peakX18, shareBps, limitPriceX18, attachedTo, active, standingId`. For a trailing stop `triggerPriceX18` is the present stop price once `active`; before that where it starts. `limits` for all: 40 per vault, protective and entry together.

- **Stop entry** (`reduceOnly: false`): buy above or sell below the price for a breakout; the reverse (buy below, sell above) works too. When it fires, **one** order is sent and judged by every rule for new positions at that moment. At the market: an IOC; what does not fill lapses. With `limitPriceX18`: a resting order at that price, or at the edge of the maker band (10 bps from the reference) if that is better for the vault, until `expiration`, as a standing order if that is long (`standingId`). If a rule forbids it, the relay tries again for one minute (say, because of a wide spread) and then gives up: `failed`, `reason` has the codes.
- **Attached to an entry**: place the entry, then the conditionals with `attachedTo` = its digest or standing id; with a session key no popup is needed. Nothing happens until the entry has fills (`active: false`). Sizes count what the entry **has filled** when the level fires: `amountX18: 0` = all of it, `shareBps: 5000` = half. Its share is fixed by what the entry bought: what it closed itself comes off, and what the other stops of the same entry closed or are closing is never closed twice; what other stops, other entries or a close by hand do does not use it up. It ends as `done` only when its share is closed or the position is gone; while the outcome of an order of its own or of a sibling is not known yet it waits (usually about a second, at most 5) or takes only what is certainly left. If it is not known how much the entry itself has bought (it left the book together with others and Nado's archive is late), what is certain is closed at once and the rest as soon as the archive has it; the alert `STOP_WAITS_FOR_FILLS` comes after a minute of waiting. When one fires, the rest of the entry that has not traded is cancelled. The entry ends without a fill: `cancelled`, `reason: "entry_ended"`.
- **Several levels**: one conditional per level, e.g. take profit `shareBps` 5000 at one price and 5000 at the next, and one stop loss for all. Without `attachedTo` a share is taken of the position **at the moment it fires**, so two halves in a row leave a quarter: use `attachedTo` or `amountX18` there. None ever closes more than the position; when it is gone and nothing is open that would bring it back, all go.
- **No position, but an entry of this market still rests** (only without `attachedTo`): a conditional that has closed nothing yet stays `armed`, or goes back to it, and acts when the entry has traded. So does one with `amountX18` or `shareBps` of whose size a part is still open. One for the whole position (both 0) that has closed something ends as `done`: it does not act on what the entry buys later. If no other protective conditional covers that entry, `reason` is `entry_left_open`: **tell the trader that the resting entry has no stop**, and offer a new one with `attachedTo`.
- **Take profit with a limit** (`limitPriceX18`): never worse than that price. It does not rest in the book (Nado has no resting reduce-only orders): once fired, the relay takes what the book offers at that price or better, until `expiration`. It pays the taker fee. For a maker exit place an ordinary limit order on the other side instead.
- **Trailing stop**: follows the best oracle price since it became active. The best price is kept on disk; what the price does while the relay is down is not seen.
- **Edit in place**: `POST /v1/vaults/:vault/triggers/edit` `{ "edit": TriggerEdit, "signature", "signer"? }` → `Trigger`. Only while `armed` (`409 TRIGGER_FIRED`). All values are replaced; the id, the peak and what it is attached to stay. For one that has closed a part and gone back to `armed`, the new size counts from the edit.
```ts
TriggerEdit: [
  { name: "vault", type: "address" }, { name: "id", type: "bytes32" }, { name: "triggerPriceX18", type: "uint128" }, { name: "trailBps", type: "uint16" }, { name: "trailX18", type: "uint128" },
  { name: "amountX18", type: "uint128" }, { name: "shareBps", type: "uint16" }, { name: "limitPriceX18", type: "uint128" }, { name: "slippageBps", type: "uint16" },
  { name: "expiration", type: "uint64" }, { name: "nonce", type: "uint64" }, { name: "deadline", type: "uint64" },
]
```
- An attached conditional may be made while the price is already beyond its trigger price, as long as the entry has not traded. It fires as soon as the entry has.
- A stop entry whose price is reached during a halt is over (`failed`, `VAULT_HALTED`). One whose price was reached while the relay was down fires after the start if the price is still there, which may be far beyond the trigger price: say so.
- A trailing stop closes at the market and takes no `limitPriceX18`.
- **Move to break-even**: an edit with `triggerPriceX18` = the position's `entryPriceX18`. That price already contains the fees and funding paid.
- The price watched is always Nado's **oracle price**. Last and mid price are not offered: a few dollars traded or quoted in a thin book could fire everybody's stops.
- `reason` while `working`: rule codes, or `NO_LIQUIDITY_AT_PRICE` (nobody in the book takes the allowed price; it goes on).
- Revoking a session ends its stop entries; with `cancelOrders` also its protective ones, which otherwise outlive it. If the platform refuses the trader, stop entries end; protective ones stay.

### Reverse, close all, cancel all, ladder

| Request | Message | |
|---|---|---|
| `POST …/reverses` `{ "reverse" }` | `ReverseIntent: vault address, productId uint32, slippageBps uint16, nonce uint64, deadline uint64` | One IOC of twice the position, judged as a new position (so refused when only reductions are allowed). A partial fill leaves a smaller or smaller opposite position. Answers as `/intents` |
| `POST …/closes` `{ "closeAll" }` | `CloseAllIntent: vault address, slippageBps uint16, cancelOrders bool, nonce uint64, deadline uint64` | Closes every position, each by its own order. `cancelOrders`: first cancels all orders and standing orders. → `{ "results": [{ "productId", "accepted", "order"?, "decision"?, "error"? }] }`; look at each |
| `POST …/cancels` `{ "cancelAll" }` | `CancelAllIntent: vault address, productId uint32, triggers bool, nonce uint64, deadline uint64` | All orders of one market, `productId` 0 = all markets. `triggers`: also conditional orders, protective ones included → `{ "cancelled": [ids and digests] }` |
| `POST …/ladders` `{ "ladder" }` | `LadderIntent: vault address, productId uint32, isBuy bool, fromPriceX18 uint128, toPriceX18 uint128, count uint8, amountX18 uint128, sizing uint8, orderType uint8, expiration uint64, nonce uint64, deadline uint64` | 2 to 20 limit orders evenly spaced from `from` to `to`, `amountX18` in all, `sizing` 0 even, 1 growing towards `to`, 2 shrinking. All pass the rules together or none is sent (`422`, the decision of the first that fails). Counts as `count` orders. → `{ "accepted": true, "orders": [Order], "failed": 0 }`; `failed`: refused by Nado itself |

The types are in `GET /v1/config` `types` with the field order that must be signed. TWAP is not offered.

### Bots

A trader's own program uses the same endpoints with a session key: sign one `TradingSession` with the wallet, give the program only the session key. It must renew within 7 days, with the wallet.

```ts
import { privateKeyToAccount } from "viem/accounts";
const key = privateKeyToAccount(process.env.SESSION_KEY as `0x${string}`), { domain, types } = await (await fetch(`${relay}/v1/config`)).json();
const post = async (path: string, field: string, primaryType: string, message: Record<string, unknown>) => {
  const signature = await key.signTypedData({ domain, types: { [primaryType]: types[primaryType] }, primaryType, message } as never);
  const r = await fetch(`${relay}/v1/vaults/${vault}/${path}`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ [field]: message, signature, signer: key.address }, (_, v) => (typeof v === "bigint" ? v.toString() : v)) });
  return { status: r.status, body: await r.json() };
};
const now = () => Math.floor(Date.now() / 1000);
await post("intents", "intent", "OrderIntent", { vault, productId: 2, isBuy: true, priceX18: 50_000n * 10n ** 18n, amountX18: 10n ** 16n, orderType: 3, reduceOnly: false,
  expiration: BigInt(now() + 600), nonce: BigInt(Date.now()), deadline: BigInt(now() + 30) });
```
- After a timeout or `5xx` send **the same signed message** again: it is never executed twice. After `429` wait; the limits per vault are `limits.ordersPerMinute` (20) and `limits.ordersPerDay` (500), however many keys are used.
- Keep the stream open: it is the fastest way to learn of fills, and keeps orders fast. Orders lapse after `limits.maxOrderTtlSec` (an hour); send new ones or use `/replaces`.

## Showcase

### `GET /v1/boosts?limit=`
```json
{ "enabled":true,"catchingUp":false,"time":0,
  "boosts":[{ "vault":"0x..","trader":"0x..","traderX":{"handle":"alice","status":"verified"},"power":50,"endsAt":0,"boosts":[{"power":30,"startedAt":0,"endsAt":0},{"power":20,"startedAt":0,"endsAt":0}] }],
  "top":[], "formula":{ "score":"..","windowDays":90,"minHistoryDays":30,"minObservedDaysPercent":80,"minTradingDays":10,"minAverageEquityUsdt0":1000,"drawdownFloorBps":500,"maxVaults":5 },
  "indexedToBlock":0,"indexedToTime":0 }
```
- `boosts`: vaults with a paid boost running at `time`, strongest first (`power` is the sum of the running ones, `endsAt` the end of the last). Mark them "Boosted". `limit` default 50, at most 200. They end by themselves: count down to `endsAt` and ask again.
- `enabled: false`: the platform has no boost contract yet. `catchingUp`: the relay is still reading old boosts, the list may be incomplete.
- `top` ("Top vaults") is filled only while nobody is boosted: at most 5, each `{ vault, trader, traderX, historyDays, returnBps, return30dBps, maxDrawdownBps, tradingDays, averageEquityX18, score }`. **It can be empty; then show nothing instead.**
- How `top` is ranked: `score` = `ln(1 + return per 30 days) / max(-ln(1 - largest fall from a peak), 0.05)`, in words return divided by drawdown (at least about 5% is assumed), both from the vault's own share price, net of the performance fee, as seen every minute over the last 90 days. More leverage raises both alike, so it does not raise the score. A vault needs 30 days of history, seen on at least 80% of them, trades on 10 different days, an average and present size of 1000 USDT0 and a positive return.
- Never listed: vaults that are not Active, are halted, refuse deposits, or whose trader was refused. A boost changes nothing but this list.

## Small markets

How much a vault may hold in one market depends on how much that market trades. `class` in `GET /v1/markets` and in `sizeLimit`:

| class | market | most in one market | code |
|---|---|---|---|
| `large` | $2M a day or more, as a rule | no limit of this kind | |
| `small` | less than `smallVolumeX18` ($2M) a day | `smallPositionBps` of equity (25%) | `SMALL_MARKET_LIMIT` |
| `thin` | below `minVolume24hX18`, `minOpenInterestX18` or `minDepthX18`, or a spread over `maxSpreadBps`, right now; or a usual day below `minVolume24hX18` | `thinPositionBps` (1%), and `thinTotalBps` (3%) in all thin markets together | `THIN_POSITION` `THIN_TOTAL` |

- The limits are for the **value of the position** (size times oracle price, so with leverage) against the equity that is not owed to leavers.
- Counted are the position, open orders and armed stop entries, on the side they add to. An order that has just traded counts twice until its fill is confirmed, normally a second or two.
- **Reduce-only orders always pass.** Nothing is closed because a vault is over a limit (the market shrank, money was withdrawn): it only cannot add there. A resting order that would take it more than a tenth beyond the limit is taken off the book; a long ("GTC") one waits and returns when it fits.
- An order that **rests** must fit even if the position it is meant to close is gone by then: resting orders of one side together are at most the limit. To close more than that at a price, use a conditional reduce-only order.
- A stop entry that does not fit is refused when it is left (`409` with the same code), and judged again when it fires. If several fire together, the first ones that fit are sent; the others keep trying, with the code as their `reason`.
- `VAULT_TOO_SMALL_FOR_MARKET`: the limit is less than Nado's smallest order, so nothing can be opened there. Mostly thin markets and vaults under about $10,000. `sizeLimit.minEquityX18` says from which equity on it works.
- Which markets are large is decided once a day (UTC) from the volumes Nado publishes: ten of the last fourteen days at $2.4M (`smallVolumeMarginBps` above the line) make a market large, and it stays so until the median of its last seven days is below $2M. A volume that is not known makes it small.

For thin markets (`limits.thinMarkets` = 1; with 0 they take no new positions) these apply as well:

| code | rule |
|---|---|
| `THIN_POSITION` | also at most `thinDepthShareBps` of the book within `takerBandBps` (10%), `thinVolumeShareBps` of the 24h volume (5%), `thinOiShareBps` of the open interest (5%); `sizeLimit.limitedBy` says which one counts |
| `THIN_LOSS` | no new positions in thin markets after losing `thinLoss24hBps` / `7dBps` / `30dBps` of equity (0.5% / 1% / 2%) there, open positions and fees included |
| `PRICE_BAND_TAKER` `PRICE_BAND_MAKER` | `thinTakerBandBps` (15) and `thinMakerBandBps` (5) instead of the ordinary bands |

A market with less than `thinMinVolume24hX18`, `thinMinOpenInterestX18`, `thinMinDepthX18`, a wider spread than `thinMaxSpreadBps` or one empty side stays closed for new positions, and so does one that is closed for any other reason. `/allowance` already counts all this in `maxAmountX18`.

## Risk rule codes

`KILL_SWITCH` `VAULT_NOT_ACTIVE` `VAULT_HALTED` `REDUCE_ONLY_MODE` `MARKET_NOT_ALLOWED` `MARKET_NOT_PERP` `MARKET_STATUS` `MARKET_ISOLATED_ONLY` `MARKET_UNSUPPORTED` `MARKET_CLOSED` `ILLIQUID_VOLUME` `ILLIQUID_OI` `ILLIQUID_DEPTH` `SPREAD_TOO_WIDE` `PRICE_DISLOCATED` `STALE_ORACLE` `STALE_BOOK` `STALE_ACCOUNT` `BAD_PRICE_INCREMENT` `BAD_SIZE_INCREMENT` `BELOW_MIN_NOTIONAL` `BAD_EXPIRATION` `REDUCE_ONLY_TYPE` `REDUCE_ONLY_DIRECTION` `PRICE_BAND_TAKER` `PRICE_BAND_MAKER` `SLIPPAGE` `ORDER_VS_DEPTH` `POSITION_VS_DEPTH` `POSITION_VS_OI` `LEVERAGE` `MARGIN_BUFFER` `FUNDING_AGAINST` `COST_BUDGET_24H` `COST_BUDGET_7D` `COST_BUDGET_30D` `TURNOVER_24H` `ORDER_RATE_MINUTE` `ORDER_RATE_DAY` `OPEN_ORDER_COUNT` `OPEN_MARKET_COUNT` `RESTING_NOTIONAL` `SELF_CROSS` `ISOLATED_POSITION` `KEEPER_LATE` `ACCOUNT_UNHEALTHY` `SMALL_MARKET_LIMIT` `VAULT_TOO_SMALL_FOR_MARKET` `THIN_POSITION` `THIN_TOTAL` `THIN_LOSS`

Mode reasons: `KILL_SWITCH` `ADMIN_HALT` `COUNTERPARTY` `UNEXPECTED_SIGNER` `VAULT_CLOSING` `VAULT_SETUP` `PENDING_REDEMPTION` `DAILY_LOSS` `DRAWDOWN` `COST_BUDGET` `MARGIN_HIGH` `ISOLATED_POSITION` `NOT_TRADED_FROM_RELAY` `FUNDING_AGAINST` `FUNDING_PAID` `DATA_DEGRADED` `FILLS_UNCONFIRMED` `SETTLE_FAILING`

`OPEN_MARKET_COUNT`: a vault may have something in at most `limits.maxOpenMarkets` (50) markets at a time, because each position makes every settlement dearer. Counted are positions, open orders that are not reduce-only, standing orders and stop entries. An order in a further market is refused, a stop entry there with `409`; in a market that is counted already, and for closing, the limit does not apply.
In a market with any problem (closed, not live at Nado, price source not approved, book away from the oracle, `ILLIQUID_*`, `SPREAD_TOO_WIDE`) or not in the vault's list any more, every order that is not reduce-only counts as opening, also one that would only close the position: close there with `/closes`, a reduce-only order, or a take profit or stop loss. Resting orders there are taken off the book once the market is clearly below the limits.
`FUNDING_AGAINST`: at the present rates one market, or all markets together less what others earn, would cost more than `limits.maxFundingCostDayBps` a day. Open orders count as filled.
`KEEPER_LATE`: the relay's own checks of this vault are late or failing; only reduce-only orders until they are back, usually within a minute.
`LEVERAGE` refers to the vault's own maximum unless the operator set a platform cap. `TURNOVER_24H`, `DAILY_LOSS` and `RESTING_NOTIONAL` only appear when the operator switched those limits on.
`DATA_DEGRADED`: Nado's archive is down; resting orders are pulled and positions only reduced. `FILLS_UNCONFIRMED`: the position on Nado is not explained by the fills it reports; usually the archive lags and it ends by itself. `SETTLE_FAILING`: the vault's value cannot be computed on chain, or its settlements have been refused for about ten minutes while exits wait; in the second case its positions are being closed. Also a reason in `refuseDepositsReasons`.

## History (indexed from contract events)

The relay indexes factory, vault and level events in chunks and resumes after restarts, so the website never scans logs.
Every response carries `indexedToBlock` and `indexedToTime`; compare them with now to show how fresh the data is.
Lists are newest first unless noted. Paging: `?limit=` (max 500, default 100) and `?before=<cursor>`; pass the returned `next` (null at the end).
USDT0 amounts and share prices here are raw contract units (6-decimal assets; `sharePrice` = assets per 1e18 shares, scaled by 1e18: 1 USDT0 per share is 1e24).
Which prices are net of the performance fee: `sharePrice` in `/equity` and `/epochs` (the price of a settlement, after its fee) and the figures of `top`. Gross, because the contract judges by it: `grossSharePrice`, the drawdown stop, and the levels of an auto-exit (`setAutoExit`), which can therefore trigger a take profit a little before the net price gets there.

- `GET /v1/vaults?limit=&before=` → `{ vaults: [{ vault, trader, traderX: { handle, status } | null, createdAt, createdBlock, status, level, mode, fee: Fee, refuseDeposits, refuseDepositsReasons }], next }`
- `GET /v1/vaults/:vault/epochs` → `{ epochs: [{ epoch, time, nav, sharePrice, feeShares, withdrawalAssets|null, tx }], next }`. Oldest first with `?order=asc` (for charts).
- `GET /v1/vaults/:vault/flows?account=0x..` → `{ flows: [{ type, account, epoch|null, assets|null, shares|null, time, tx }], next }`,
  `type`: `deposit_requested` `deposit_cancelled` `redeem_requested` `redeem_cancelled` `claimed`
- `GET /v1/vaults/:vault/events` → `{ events: [{ name, args, time, block, tx }], next }`: everything above plus `RedemptionPaid`, `StatusChanged`, `DepositsPausedChanged`, `PerformanceFeeLowered`, `EmergencySignerLinked`, `EmergencySignerRemoved`, `RiskTightened`, `AutoExitSet`, `LevelUpgraded`. `uint256` args are strings.
- `GET /v1/levels/events` → `{ events: [...], next }`: `LevelAdded`, `TokenChanged`, `PriceChanged`, `LevelUpgraded`, `FeeRaisePriceChanged`, `FeeRaiseDelayChanged` for the whole platform.

The utility token can change at any moment. The relay never caches it and does not serve the current token: read `token()` and `priceOf()` from `ILevelManager` right before `upgrade`.

## Status for the admin panel

### `GET /v1/status`
Public, contains no secrets.
```json
{ "ok":true, "time":0, "dryRun":true, "chainId":57073, "owner":"0x..|null",
  "killSwitch":{ "active":false, "reason":null, "since":null },
  "keeper":{ "address":"0x..", "authorised":true, "balanceWei":"0", "quoteBalanceAssets":"0", "feeSpent24hAssets":"0", "feeDailyCapAssets":"10000000", "feeVaultDailyCapAssets":"3000000", "lastTick":0, "lagSec":3, "failures":0, "lastError":null },
  "disk":{ "freeMb":12000, "low":false },
  "indexer":{ "indexedToBlock":0, "headBlock":0, "lagBlocks":0, "lastError":null },
  "rpc":[{ "url":"https://..", "ok":true, "latencyMs":80, "block":0, "lastError":null }],
  "nado":{ "gateway":"active|failed|unreachable", "archive":"ok|unreachable", "latencyMs":90 },
  "approver":"0x..", "approverAuthorised":true,
  "vaults":[{ "vault":"0x..", "status":"Active", "mode":"normal", "reasons":[], "refuseDeposits":false, "refuseDepositsReasons":[], "setupStep":"done", "lastSettleAt":0, "lastSettleEpoch":0,
     "pendingDepositAssets":"0", "pendingRedeemShares":"0", "nadoInFlight":false,
     "failedWithdrawal":false, "exitFunding":{...}, "forcedUnwind":{"atCostCap":false,"widenedUntil":null}, "autoExitsWaiting":0, "lastWithdrawalAssets":null, "lastWithdrawalAt":null, "lastError":null }],
  "alerts":[{ "time":0, "vault":"0x..|null", "code":"..", "message":".." }] }
```
`failedWithdrawal` equals `exitFunding.failed` (see `GET /v1/vaults/:vault`): settled redemptions are unpaid and the money is neither here nor on its way. Nado dropped the withdrawal, or the last one covered only a part. It stays true while the contract refuses another try. The keeper retries by itself as soon as it can; each try costs 1 USDT0.
`keeper.quoteBalanceAssets` is the keeper's own USDT0, used only for Nado's fee of vaults in `no_fee_cash`; `feeSpent24hAssets` is what it allowed vaults to take in the last 24 hours. Show a warning when the balance is below 1 USDT0 or the cap is reached.
`autoExitsWaiting`: triggered auto-exits of real holders that have not been executed yet. Accounts below `AUTO_EXIT_MIN_USDT0` are not executed by the keeper.
Alert codes added by the keeper: `SETTLEMENT_HELD` (see `fee.pending.held`) `FEE_RAISE_STUCK` `TRIGGER_UNFILLED` `STOP_WAITS_FOR_FILLS` (a stop has fired and Nado does not say how much its entry has bought; what is certain is closed) `UNWIND_COST_CAP` (needs a decision, see `widen_unwind_vault`) `FEES_HIGH` (over 1% of equity in 24 hours, information only) `ARCHIVE_DOWN` `WITHDRAWAL_FAILED` `WITHDRAWAL_NO_FEE_CASH` `KEEPER_FEE_CAP` `KEEPER_NO_USDT0` `AUTO_EXIT_DELAYED` `SETTLE_FAILING` (settlements are refused, first told after about two minutes) `VAULT_UNREADABLE` `GAS_TOO_HIGH` (a transaction would need more than the 16,777,216 gas Ink allows and was not sent) `SPOT_SOLD` (somebody sent another token to the vault's account at Nado; the relay sells it, information only) `SPOT_NOT_SOLD` `DISK_LOW`, `COUNTERPARTY_LOSS` and `SMALL_MARKET_POSITION` (for the operator only: in the database and the log, not in this list; nothing is limited), besides the mode reasons above and `ADMIN` `UNKNOWN_KEYS`.
`approverAuthorised` is false when the factory's `relaySigner()` is not this relay's approver: vaults cannot be created until the owner calls `setRelaySigner`.
`ok` is false when the keeper lags or fails, the disk is almost full, the indexer is failing, the platform contracts cannot be read, the gateway or all RPCs are down, or the kill switch is on. RPC URLs are shown without path, query or credentials.

## Admin actions (signature of the current on-chain owner)

There is no admin password. The relay reads `IPlatformAdmin.owner()` live for every request, so rights move with ownership immediately.

### `POST /v1/admin/actions`
Body `{ "action": AdminAction, "signature": "0x.." }` → `200 { ok: true, killSwitch, vault: {...}|null }`. Same EIP-712 domain as intents.
```ts
AdminAction: [
  { name: "action",   type: "string"  }, // kill | resume | halt_vault | unwind_vault | widen_unwind_vault | resume_vault
  { name: "vault",    type: "address" }, // zero address for kill/resume
  { name: "reason",   type: "string"  }, // max 200 characters, shown publicly in /v1/status
  { name: "nonce",    type: "uint64"  }, // unused, e.g. Date.now()
  { name: "deadline", type: "uint64"  }, // seconds, at most 300 ahead
]
```
- `kill`: refuse all trader orders, cancel resting ones, survive restarts. The keeper keeps settling and freeing margin, so exits still work.
- `halt_vault`: the same for one vault. `unwind_vault`: halt and close its positions.
- `widen_unwind_vault`: for one hour, forced reductions of this vault may go to the widest band (150 bps) and cost up to 3% of equity more. Use it after `UNWIND_COST_CAP`, having looked at the order book.
- `resume` / `resume_vault`: lift it. `resume_vault` also clears the counterparty and foreign-activity flags, accepts the position on Nado as it is (`FILLS_UNCONFIRMED`) and ends a widened unwind.
- `401 BAD_SIGNATURE` when the signer is not the owner right now; `409 NONCE_USED`; `503 DATA_UNAVAILABLE` when the owner cannot be read (then use `KILL_SWITCH=1` and restart).

### `POST /v1/admin/trader-actions`
Body `{ "action": TraderAdminAction, "signature": "0x.." }` → `200 { ok: true, rules: { rules, source }, trader: TraderProfile|null, log? }`. Same domain, owner check and errors as above.
```ts
TraderAdminAction: [
  { name: "action",   type: "string"  }, // approve_trader | refuse_trader | clear_trader | unlink_x | set_rules | reset_rules | read_log
  { name: "trader",   type: "address" }, // zero address for set_rules, reset_rules, read_log
  { name: "params",   type: "string"  }, // set_rules: JSON, else empty
  { name: "reason",   type: "string"  }, // required except for read_log, max 200 characters, not public
  { name: "nonce",    type: "uint64"  }, // shared with AdminAction
  { name: "deadline", type: "uint64"  }, // seconds, at most 300 ahead
]
```
- `approve_trader`: history and score no longer matter for this wallet; the X account still does.
- `refuse_trader`: no new vaults, whatever else holds, also for other wallets that link the same X account. An approval handed out before (valid for an hour) cannot be recalled: a vault made with it is halted and refuses deposits.
- `clear_trader`: forget either decision. `unlink_x`: release the X account; the trader has to link again for a new vault.
- `set_rules`: e.g. `{"minDaysSinceFirstTrade":60,"minPnlUsdt0":500,"minVolumeUsdt0":100000,"minActiveDays":15,"minEthosScore":1200}` (these are the defaults). Fields left out keep the relay's settings, `0` switches a rule off. `reset_rules` returns to the settings.
- `read_log`: adds `log: [{ ms, action, subject, params, reason, owner }]`, the last 200 decisions of both admin endpoints, newest first.
