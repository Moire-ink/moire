// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {INadoClearinghouse, INadoEngine} from "./nado/INado.sol";
import {ITraderVault} from "./interfaces/ITraderVault.sol";
import {ILevelManager, IVaultFactory, MAX_FEE_BPS, MIN_LEVERAGE} from "./interfaces/IVaultFactory.sol";
import {RedemptionQueue} from "./RedemptionQueue.sol";

/// @notice What a vault promises its depositors: names, fees, risk limits, access.
/// Risk limits can only get stricter. The fee can be lowered at once, and raised after a notice.
/// @dev Linked (delegatecall) only to keep the vault under the bytecode limit.
library VaultProfile {
    struct Data {
        /// @dev `depositsPaused` is computed from the two switches below when read
        ITraderVault.Config config;
        bool pausedByTrader;
        bool pausedByGuardian;
        /// @dev Empty and without meaning while `config.allMarkets`
        uint32[] products;
        mapping(address => bool) allowed;
    }

    event RiskTightened(uint32 maxLeverageX100, bool allMarkets, uint32[] allowedProducts);
    event PerformanceFeeLowered(uint16 newFeeBps);
    event PerformanceFeeRaised(uint16 newFeeBps);
    event MetadataURIChanged(string uri);
    event AllowedChanged(address indexed account, bool allowed);

    error CannotLoosen();
    error TooLong();
    error BadProducts();

    uint256 private constant MAX_PRODUCTS = 128;

    function init(
        Data storage d,
        IVaultFactory.CreateParams memory p,
        address trader,
        address tradingKey,
        INadoClearinghouse clearinghouse
    ) external {
        // An empty list is never taken for "all", and a list next to "all" would mislead
        if (p.allMarkets != (p.allowedProducts.length == 0)) revert BadProducts();
        _checkList(p.allowedProducts, clearinghouse);
        d.config = ITraderVault.Config({
            trader: trader,
            tradingKey: tradingKey,
            performanceFeeBps: p.performanceFeeBps,
            maxDrawdownBps: p.maxDrawdownBps,
            minTraderShareBps: p.minTraderShareBps,
            maxLeverageX100: p.maxLeverageX100,
            isPrivate: p.isPrivate,
            allMarkets: p.allMarkets,
            depositsPaused: false,
            name: p.name,
            symbol: p.symbol,
            metadataURI: p.metadataURI
        });
        d.products = p.allowedProducts;
    }

    /// @dev Perp markets that exist now, strictly ascending. Spot markets are not for vaults.
    function _checkList(uint32[] memory list, INadoClearinghouse clearinghouse) private view {
        if (list.length > MAX_PRODUCTS) revert BadProducts();
        address perps = clearinghouse.getEngineByType(1);
        uint256 previous; // 0 is quote, not a market
        for (uint256 i; i < list.length; ++i) {
            if (list[i] <= previous || clearinghouse.getEngineByProduct(list[i]) != perps) revert BadProducts();
            previous = list[i];
        }
    }

    /// @notice The markets this vault may trade now; with `allMarkets`, every perp market Nado lists now.
    function markets(Data storage d, INadoClearinghouse clearinghouse) external view returns (uint32[] memory) {
        return d.config.allMarkets ? INadoEngine(clearinghouse.getEngineByType(1)).getProductIds() : d.products;
    }

    /// @notice `allMarkets` keeps a vault that has all markets that way; a list never becomes "all" again.
    /// Otherwise `products` is the new list; empty means no market at all. The leverage limit stops at 1x.
    function tightenRisk(
        Data storage d,
        uint32 maxLeverageX100,
        bool allMarkets,
        uint32[] calldata products,
        INadoClearinghouse clearinghouse
    ) external {
        if (maxLeverageX100 < MIN_LEVERAGE || maxLeverageX100 > d.config.maxLeverageX100) revert CannotLoosen();
        if (allMarkets) {
            if (!d.config.allMarkets || products.length != 0) revert CannotLoosen();
        } else if (d.config.allMarkets) {
            _checkList(products, clearinghouse);
            d.config.allMarkets = false;
        } else {
            // Both lists are strictly ascending, so one pass proves the subset.
            uint256 j;
            uint256 count = d.products.length;
            for (uint256 i; i < products.length; ++i) {
                while (j < count && d.products[j] != products[i]) ++j;
                if (j == count) revert CannotLoosen();
                ++j;
            }
        }
        d.config.maxLeverageX100 = maxLeverageX100;
        d.products = products;
        emit RiskTightened(maxLeverageX100, allMarkets, products);
    }

    /// @notice Also cancels a pending raise.
    function lowerFee(Data storage d, ILevelManager levelManager, uint16 newFeeBps) external {
        if (newFeeBps >= d.config.performanceFeeBps) revert CannotLoosen();
        d.config.performanceFeeBps = newFeeBps;
        emit PerformanceFeeLowered(newFeeBps);
        levelManager.dropFeeRaise();
    }

    /// @notice Applies an announced raise if its time has come. Runs after the settlement has charged the
    /// fee and paid redemptions, so the new rate only meets profit made later.
    /// @dev LevelManager decides when; whatever it answers, the rate never passes the cap, and if the call
    /// fails the settlement goes on at the old rate.
    function raiseFee(
        Data storage d,
        RedemptionQueue.Queue storage q,
        ILevelManager levelManager,
        uint64 epoch,
        uint256 cutoff
    ) external {
        uint256 firstUnpaid = q.head < q.order.length ? q.order[q.head] : type(uint256).max;
        bytes memory data = abi.encodeCall(ILevelManager.takeFeeRaise, (epoch, cutoff, firstUnpaid));
        bool ok;
        uint256 newFeeBps;
        // Never copies more than one word of the answer, so neither its size nor its shape can revert a
        // settlement. An account without code answers nothing, which fails the size check.
        assembly ("memory-safe") {
            ok := call(gas(), levelManager, 0, add(data, 0x20), mload(data), 0, 0x20)
            ok := and(ok, eq(returndatasize(), 0x20))
            newFeeBps := mload(0)
        }
        if (!ok) return;
        if (newFeeBps <= d.config.performanceFeeBps || newFeeBps > MAX_FEE_BPS) return;
        d.config.performanceFeeBps = uint16(newFeeBps);
        emit PerformanceFeeRaised(uint16(newFeeBps));
    }

    function setMetadataURI(Data storage d, string calldata uri) external {
        if (bytes(uri).length > 512) revert TooLong();
        d.config.metadataURI = uri;
        emit MetadataURIChanged(uri);
    }

    function setAllowed(Data storage d, address[] calldata accounts, bool allowed) external {
        for (uint256 i; i < accounts.length; ++i) {
            d.allowed[accounts[i]] = allowed;
            emit AllowedChanged(accounts[i], allowed);
        }
    }
}
