// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// Minimal views of the Nado contracts used by the vaults. Written from the public ABI.

interface INadoEndpoint {
    struct SlowModeTx {
        uint64 executableAt;
        address sender;
        bytes tx;
    }

    function depositCollateral(bytes12 subaccountName, uint32 productId, uint128 amount) external;
    function submitSlowModeTransaction(bytes calldata transaction) external;
    function executeSlowModeTransaction() external;
    /// @return the entry, index of the next entry to execute, total entries ever queued
    function getSlowModeTx(uint64 idx) external view returns (SlowModeTx memory, uint64 txUpTo, uint64 txCount);
    function isOrderSigner(bytes32 subaccount, address wallet) external view returns (bool);
    function getSubaccountId(bytes32 subaccount) external view returns (uint64);
    /// @notice Timestamp of the last spot/perp tick, i.e. how fresh the onchain state is.
    function getTime() external view returns (uint128);
    function getOffchainExchange() external view returns (address);
}

interface INadoClearinghouse {
    /// @dev Not a view: it emits PriceQuery events, so STATICCALL reverts.
    /// healthType: 0 initial, 1 maintenance, 2 pnl (unweighted equity)
    function getHealth(bytes32 subaccount, uint8 healthType) external returns (int128);
    function getEngineByType(uint8 engineType) external view returns (address);
    function getEngineByProduct(uint32 productId) external view returns (address);
    function getSlowModeFee() external view returns (uint256);
    function getQuote() external view returns (address);
}

/// @dev `getRisk` is non-view in the source but writes and emits nothing, so it works under STATICCALL.
interface INadoEngine {
    struct Risk {
        int128 longWeightInitialX18;
        int128 shortWeightInitialX18;
        int128 longWeightMaintenanceX18;
        int128 shortWeightMaintenanceX18;
        int128 priceX18;
    }

    function getProductIds() external view returns (uint32[] memory);
    function getRisk(uint32 productId) external view returns (Risk memory);
    /// @dev The engine's part of `getHealth`, before spread credits. Not a view, for the same reason. Nado keeps
    /// a bitmap of open balances, so this costs gas per open position, not per listed market.
    function getHealthContribution(bytes32 subaccount, uint8 healthType) external returns (int128);
}

interface INadoSpotEngine is INadoEngine {
    function getBalance(uint32 productId, bytes32 subaccount) external view returns (int128 amount);
    function getToken(uint32 productId) external view returns (address);
}

interface INadoPerpEngine is INadoEngine {
    function getBalance(uint32 productId, bytes32 subaccount)
        external
        view
        returns (int128 amount, int128 vQuoteBalance, int128 lastCumulativeFundingX18);
}

interface INadoOffchainExchange {
    function getIsolatedSubaccounts(bytes32 subaccount) external view returns (bytes32[] memory);
}
