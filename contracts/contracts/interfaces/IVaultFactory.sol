// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @dev Highest performance fee of a trader, at creation and after any raise: 25% of the profit.
uint16 constant MAX_FEE_BPS = 2500;
/// @dev Lowest leverage limit, at creation and after any tightening: 1x. Below it the margin kept for open
/// positions would exceed their size, and exits would wait for nothing.
uint32 constant MIN_LEVERAGE = 100;

/// @notice Shared interface for the relay and the web app. See SPEC.md.
interface IVaultFactory {
    struct CreateParams {
        string name;
        string symbol;
        string metadataURI;
        uint16 performanceFeeBps;
        uint16 maxDrawdownBps;
        uint16 minTraderShareBps;
        uint32 maxLeverageX100;
        /// @dev Every perp market of Nado, including those listed later. `allowedProducts` must then be empty.
        bool allMarkets;
        /// @dev Otherwise 1 to 128 existing perp markets, strictly ascending
        uint32[] allowedProducts;
        bool isPrivate;
        /// @dev Trader's own first deposit in USDT0 base units; also covers Nado setup fees.
        uint256 seedAssets;
    }

    event VaultCreated(address indexed vault, address indexed trader, address tradingKey, address setupKey);

    /// @param tradingKey per-vault relay key, order signer only
    /// @param setupKey temporary linked signer, removed before activation
    /// @param relaySignature relay's EIP-712 approval of (trader, tradingKey, setupKey, deadline), so nobody can plug in their own key
    function createVault(
        CreateParams calldata params,
        address tradingKey,
        address setupKey,
        uint256 deadline,
        bytes calldata relaySignature
    ) external returns (address vault);

    function vaultCount() external view returns (uint256);
    function vaults(uint256 offset, uint256 limit) external view returns (address[] memory);
    function isVault(address vault) external view returns (bool);
    function levelManager() external view returns (address);
    function minSeedAssets() external view returns (uint256);
    function platformFeeBps() external view returns (uint16);
    function admin() external view returns (address);
}

interface ILevelManager {
    event LevelUpgraded(address indexed vault, uint8 level, address indexed token, uint256 paid, uint256 burned);
    event LevelAdded(uint8 indexed level, uint256 cap, uint256 price);
    event TokenChanged(address indexed token, uint256[] prices);
    event PriceChanged(uint8 indexed level, uint256 price);
    /// @notice Replaces an earlier raise of the same vault that is still pending.
    /// The vault itself emits `PerformanceFeeRaised` when the raise applies.
    event FeeRaiseScheduled(
        address indexed vault,
        uint16 currentFeeBps,
        uint16 newFeeBps,
        uint64 effectiveAt,
        address indexed token,
        uint256 paid,
        uint256 burned
    );
    event FeeRaiseCancelled(address indexed vault, uint16 newFeeBps);
    event FeeRaisePriceChanged(uint256 price);
    event FeeRaiseDelayChanged(uint64 delay);

    /// @notice Levels are 1-based. Launch set: 20K, 50K, 100K, 250K, 500K, 1M USDT0.
    /// The owner can append higher levels; existing caps never change. Read the count, don't hardcode it.
    function levelCount() external view returns (uint8);
    function capOfLevel(uint8 level) external view returns (uint256);
    function levelOf(address vault) external view returns (uint8);
    function capOf(address vault) external view returns (uint256);
    function priceOf(uint8 level) external view returns (uint256);
    /// @notice address(0) means no platform token: upgrades revert, everything else works.
    function token() external view returns (address);
    function burnBps() external view returns (uint16);
    /// @param expectedToken reverts if the owner changed the token before this transaction landed
    function upgrade(address vault, address expectedToken, uint256 maxPrice) external;

    // --- performance fee raises ---

    /// @notice Trader only, vault Active. Paid in the platform token, no refund. Paying again replaces the
    /// pending raise and restarts the notice.
    function scheduleFeeRaise(address vault, uint16 newFeeBps, address expectedToken, uint256 maxPrice) external;
    function cancelFeeRaise(address vault) external;
    /// @notice `pendingFeeBps` and `effectiveAt` are 0 when no raise is pending. A raise whose time has
    /// come stays pending until a settlement applies it; until then `currentFeeBps` is charged.
    function feeOf(address vault)
        external
        view
        returns (uint16 currentFeeBps, uint16 pendingFeeBps, uint64 effectiveAt);
    /// @notice In raw units of the token. 0 means raises are not on sale.
    function feeRaisePrice() external view returns (uint256);
    function feeRaiseDelay() external view returns (uint64);

    /// @dev Called by a vault at the end of a settlement, about its own raise only.
    /// @param epoch the epoch just settled, @param cutoff when it stopped taking requests
    /// @param firstUnpaid epoch of the oldest unpaid redemption, or the maximum if there is none
    /// @return newFeeBps the raise to apply now, 0 for none
    function takeFeeRaise(uint64 epoch, uint256 cutoff, uint256 firstUnpaid) external returns (uint256 newFeeBps);
    /// @dev Called by a vault whose trader lowers the fee.
    function dropFeeRaise() external;

    // --- owner, effective immediately ---
    /// @param expectedToken reverts if it is not the current token, so a price never lands on another one.
    /// address(0) while no token is set
    function addLevel(address expectedToken, uint256 cap, uint256 price) external;
    /// @notice Can be called any number of times. Prices are replaced together with the token, one per level.
    function setToken(address newToken, uint256[] calldata prices) external;
    /// @param expectedToken as in `addLevel`, but a token must be set
    function setPrice(address expectedToken, uint8 level, uint256 price) external;
    function setBurnBps(uint16 newBurnBps) external;
    /// @notice 0 takes raises off sale. Changing the token resets it to 0, since prices are in token units.
    /// @param expectedToken reverts if it is not the current token, so a price never lands on another one
    function setFeeRaisePrice(address expectedToken, uint256 price) external;
    /// @notice Between 1 and 7 days, 3 at launch. Pending raises keep the time they were announced with.
    function setFeeRaiseDelay(uint64 delay) external;
}

/// @notice Single source of admin rights for every platform contract, so one transaction hands over everything.
interface IPlatformAdmin {
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event TreasuryChanged(address indexed treasury);
    event GuardianChanged(address indexed guardian);
    event KeeperChanged(address indexed keeper, bool allowed);

    function owner() external view returns (address);
    function treasury() external view returns (address);
    function guardian() external view returns (address);
    function isKeeper(address account) external view returns (bool);

    /// @notice One step, immediate, no acceptance by the new owner. Only address(0) is rejected.
    function transferOwnership(address newOwner) external;
    /// @notice Sets owner, treasury and guardian to `newAdmin` in one transaction.
    function transferEverything(address newAdmin) external;
    function setTreasury(address newTreasury) external;
    function setGuardian(address newGuardian) external;
    function setKeeper(address account, bool allowed) external;
}
