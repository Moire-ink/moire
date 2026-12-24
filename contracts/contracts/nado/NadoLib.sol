// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {
    INadoClearinghouse,
    INadoEndpoint,
    INadoEngine,
    INadoOffchainExchange,
    INadoPerpEngine,
    INadoSpotEngine
} from "./INado.sol";

/// @notice Nado addresses, passed from the vault's immutables.
struct Nado {
    INadoEndpoint endpoint;
    INadoClearinghouse clearinghouse;
    INadoSpotEngine spotEngine;
    INadoPerpEngine perpEngine;
    INadoOffchainExchange offchainExchange;
    IERC20 quote;
}

/// @dev USDT0 units, floored at zero.
/// cross: value of the main account; equity: cross plus isolated; initial: initial-margin health;
/// flat: the account holds nothing but quote, or so little else that its haircut is within TOLERANCE.
struct Account {
    uint256 cross;
    uint256 equity;
    uint256 initial;
    bool flat;
}

/// @notice Reads of, and slow-mode writes to, a Nado subaccount owned by the calling vault.
/// @dev Linked (delegatecall) only to keep the vault under the bytecode limit. Stateless.
///
/// Equity is getHealth(PNL): every weight is 1, so it is the sum of spot balances at oracle price
/// (with interest) plus perp notional and vQuote (with funding). Isolated subaccounts are separate
/// accounts on Nado and are added here, otherwise an isolated order would hide equity from the NAV.
library NadoLib {
    using SafeERC20 for IERC20;

    uint8 private constant HEALTH_INITIAL = 0;
    uint8 private constant HEALTH_PNL = 2;
    uint8 private constant TX_WITHDRAW = 2;
    uint8 private constant TX_LINK_SIGNER = 13;
    uint32 private constant QUOTE_ID = 0;
    bytes12 private constant SUBACCOUNT_NAME = "default";
    /// @dev Nado keeps 18 decimals, USDT0 has 6
    int256 private constant SCALE = 1e12;
    /// @dev Largest haircut (equity minus initial health, 18 decimals) still treated as flat, so that a
    /// few dollars of another token sent by a stranger cannot keep a vault open. A position this
    /// small is worth at most $1 / haircut: $50 of BTC or ETH. It always stays in `equity`.
    int256 private constant TOLERANCE = 1e18;
    /// @dev Bound the gas of an exit, however many markets Nado lists and a trader uses
    uint256 private constant MAX_SCAN = 256;
    uint256 private constant MAX_POSITIONS = 100;
    /// @dev Nado gives no more than 100x, a haircut of 1%
    int256 private constant MIN_HAIRCUT_INVERSE = 100;
    /// @dev 0.000001 USDT0 with 18 decimals: far above the rounding of 256 positions
    int256 private constant ROUNDING = 1e12;

    // --- writes; each returns 1 + the index of the new entry in Nado's slow-mode queue ---

    function deposit(Nado memory n, uint256 assets) external returns (uint64) {
        return _deposit(n, QUOTE_ID, n.quote, assets);
    }

    /// @notice Moves the caller's whole balance of a non-quote token into its trading account.
    function depositToken(Nado memory n, uint32 productId) external returns (uint64 tx_, uint256 amount) {
        IERC20 token = IERC20(n.spotEngine.getToken(productId));
        require(address(token) != address(0) && token != n.quote && address(token) != address(this), "bad token");
        amount = token.balanceOf(address(this));
        tx_ = _deposit(n, productId, token, amount);
    }

    /// @dev The recipient is always the subaccount owner, i.e. the vault.
    function withdraw(Nado memory n, bytes32 from, uint256 assets) external returns (uint64) {
        return _submit(n, abi.encodePacked(TX_WITHDRAW, abi.encode(from, QUOTE_ID, uint128(assets), uint64(0))));
    }

    function linkSigner(Nado memory n, bytes32 sub, address signer) external returns (uint64) {
        return _submit(
            n, abi.encodePacked(TX_LINK_SIGNER, abi.encode(sub, bytes32(bytes20(signer)), uint64(0)))
        );
    }

    function _deposit(Nado memory n, uint32 productId, IERC20 token, uint256 amount) private returns (uint64) {
        token.forceApprove(address(n.endpoint), amount);
        n.endpoint.depositCollateral(SUBACCOUNT_NAME, productId, uint128(amount));
        return _queueLength(n);
    }

    function _submit(Nado memory n, bytes memory transaction) private returns (uint64) {
        n.quote.forceApprove(address(n.endpoint), n.clearinghouse.getSlowModeFee());
        n.endpoint.submitSlowModeTransaction(transaction);
        n.quote.forceApprove(address(n.endpoint), 0);
        return _queueLength(n);
    }

    function _queueLength(Nado memory n) private view returns (uint64 txCount) {
        (,, txCount) = n.endpoint.getSlowModeTx(0);
    }

    // --- reads ---

    function readAccount(Nado memory n, bytes32 sub) external returns (Account memory a) {
        int256 pnl = n.clearinghouse.getHealth(sub, HEALTH_PNL);
        int256 init = n.clearinghouse.getHealth(sub, HEALTH_INITIAL);
        bytes32[] memory iso = n.offchainExchange.getIsolatedSubaccounts(sub);
        a.cross = toAssets(pnl);
        a.equity = a.cross;
        a.flat = pnl - init <= TOLERANCE && iso.length == 0;
        // Withdrawing next to a tolerated remainder leaves twice its haircut behind
        if (a.flat) init -= pnl - init;
        a.initial = toAssets(init);
        for (uint256 i; i < iso.length; ++i) {
            a.equity += toAssets(n.clearinghouse.getHealth(iso[i], HEALTH_PNL));
        }
    }

    /// @notice Same number as `readAccount().equity`, from view-only reads, because getHealth emits.
    /// Walks every product: meant for eth_call.
    function equityView(Nado memory n, bytes32 sub) external view returns (uint256 equity) {
        uint32[] memory spots = n.spotEngine.getProductIds();
        uint32[] memory perps = n.perpEngine.getProductIds();
        equity = toAssets(_subEquityView(n, sub, spots, perps));
        bytes32[] memory iso = n.offchainExchange.getIsolatedSubaccounts(sub);
        for (uint256 i; i < iso.length; ++i) {
            equity += toAssets(_subEquityView(n, iso[i], spots, perps));
        }
    }

    function _subEquityView(Nado memory n, bytes32 sub, uint32[] memory spots, uint32[] memory perps)
        private
        view
        returns (int256 total)
    {
        for (uint256 i; i < spots.length; ++i) {
            int256 amount = n.spotEngine.getBalance(spots[i], sub);
            if (amount != 0) total += amount * n.spotEngine.getRisk(spots[i]).priceX18 / 1e18;
        }
        for (uint256 i; i < perps.length; ++i) {
            (int128 amount, int128 vQuote,) = n.perpEngine.getBalance(perps[i], sub);
            if (amount != 0) total += int256(amount) * n.perpEngine.getRisk(perps[i]).priceX18 / 1e18;
            total += vQuote;
        }
    }

    /// @notice What can leave `sub` while the rest stays within `maxLeverageX100` and keeps a tenth of
    /// its free initial margin.
    function withdrawable(Nado memory n, bytes32 sub, Account memory a, uint256 maxLeverageX100)
        external
        returns (uint256)
    {
        uint256 margin = toAssets(_notional(n.spotEngine, sub) + _notional(n.perpEngine, sub)) * 100 / maxLeverageX100;
        return Math.min(a.initial * 9 / 10, a.cross > margin ? a.cross - margin : 0);
    }

    /// @dev Gross exposure of `sub` in one engine, 18 decimals, whatever markets it is in: allowed or not, listed
    /// today or later. Nado has no list of open positions, so this walks the markets, but it knows when to stop:
    /// every position adds |value| * |1 - weight| to the difference between unweighted and initial health, and
    /// none can take away from it. Once that is explained, nothing is left to find.
    /// Past MAX_SCAN markets or MAX_POSITIONS positions, the unexplained part is taken as positions with the
    /// smallest haircut there is: too much exposure rather than too little, and exits wait for it 3 days at most.
    function _notional(INadoEngine engine, bytes32 sub) private returns (int256 total) {
        int256 rest = int256(engine.getHealthContribution(sub, HEALTH_PNL))
            - engine.getHealthContribution(sub, HEALTH_INITIAL);
        if (rest <= ROUNDING) return 0;
        uint32[] memory ids = engine.getProductIds();
        uint256 count = Math.min(ids.length, MAX_SCAN);
        uint256 left = MAX_POSITIONS;
        for (uint256 i; i < count && left != 0 && rest > ROUNDING; ++i) {
            // Both engines return the amount first
            int256 amount = INadoSpotEngine(address(engine)).getBalance(ids[i], sub);
            if (amount == 0) continue;
            INadoEngine.Risk memory risk = engine.getRisk(ids[i]);
            int256 value = amount * risk.priceX18 / 1e18;
            int256 haircut =
                value - value * (amount > 0 ? risk.longWeightInitialX18 : risk.shortWeightInitialX18) / 1e18;
            if (haircut == 0) continue; // quote, or as good as quote
            --left;
            rest -= haircut;
            total += value < 0 ? -value : value;
        }
        if (rest > ROUNDING) total += rest * MIN_HAIRCUT_INVERSE;
    }

    function quoteBalance(Nado memory n, bytes32 sub) external view returns (uint256) {
        return toAssets(n.spotEngine.getBalance(QUOTE_ID, sub));
    }

    /// @dev Zero when negative: Nado debt cannot reach cash held by the vault.
    function toAssets(int256 x18) internal pure returns (uint256) {
        return x18 > 0 ? uint256(x18 / SCALE) : 0;
    }
}
