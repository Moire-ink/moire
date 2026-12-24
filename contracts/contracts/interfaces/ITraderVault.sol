// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Shared interface for the relay and the web app. See SPEC.md.
/// Assets are USDT0 base units (6 decimals). `sharePrice` is assets per 1e18 shares, scaled by 1e18.
interface ITraderVault is IERC20 {
    enum Status {
        Setup,
        Active,
        Closing,
        Closed
    }

    struct Config {
        address trader;
        address tradingKey;
        uint16 performanceFeeBps;
        uint16 maxDrawdownBps;
        uint16 minTraderShareBps;
        uint32 maxLeverageX100;
        bool isPrivate;
        /// @dev Every perp market of Nado, including those listed later
        bool allMarkets;
        bool depositsPaused;
        string name;
        string symbol;
        string metadataURI;
    }

    struct AutoExit {
        uint256 stopLossPrice;
        uint256 takeProfitPrice;
    }

    event DepositRequested(address indexed account, uint256 indexed epoch, uint256 assets);
    event DepositCancelled(address indexed account, uint256 indexed epoch, uint256 assets);
    event RedeemRequested(address indexed account, uint256 indexed epoch, uint256 shares);
    event RedeemCancelled(address indexed account, uint256 indexed epoch, uint256 shares);
    event EpochSettled(uint256 indexed epoch, uint256 nav, uint256 sharePrice, uint256 feeShares);
    event WithdrawalSubmitted(uint256 indexed epoch, uint256 assets);
    event Claimed(address indexed account, uint256 shares, uint256 assets);
    event StatusChanged(Status status);
    event AutoExitSet(address indexed account, uint256 stopLossPrice, uint256 takeProfitPrice);
    event RiskTightened(uint32 maxLeverageX100, bool allMarkets, uint32[] allowedProducts);
    event PerformanceFeeLowered(uint16 newFeeBps);
    /// @notice A raise announced through LevelManager applies to profit made from now on.
    event PerformanceFeeRaised(uint16 newFeeBps);

    // --- depositor ---
    function requestDeposit(uint256 assets) external;
    function cancelDeposit() external;
    function requestRedeem(uint256 shares) external;
    function cancelRedeem() external;
    /// @notice Pays out everything claimable by `account`: shares of settled deposits, assets of paid redemptions.
    function claim(address account) external returns (uint256 shares, uint256 assets);
    function setAutoExit(uint256 stopLossPrice, uint256 takeProfitPrice) external;
    function triggerAutoExit(address account) external;

    // --- trader ---
    /// @notice Leverage and markets can only get stricter; leverage not below 1x (100).
    /// @param allMarkets keeps "all markets"; only possible while `config().allMarkets`, with an empty list
    /// @param allowedProducts otherwise the new list, a part of the old one; empty means no market at all
    function tightenRisk(uint32 maxLeverageX100, bool allMarkets, uint32[] calldata allowedProducts) external;
    /// @notice Free and immediate; cancels a pending raise. Raises: `ILevelManager.scheduleFeeRaise`.
    function lowerPerformanceFee(uint16 newFeeBps) external;
    function setDepositsPaused(bool paused) external;
    function setAllowed(address[] calldata accounts, bool allowed) external;
    function setMetadataURI(string calldata uri) external;
    function closeVault() external;

    // --- lifecycle, permissionless where safe ---
    function finishSetup() external;
    function activate() external;
    function settle() external;
    function retryWithdrawal() external;
    function triggerDrawdownStop() external;

    // --- views ---
    function config() external view returns (Config memory);
    /// @notice Never an empty list for "all": with `config().allMarkets` it returns what Nado lists now, so read it
    /// again rather than storing it. Empty means the vault may trade nothing.
    function allowedProducts() external view returns (uint32[] memory);
    function status() external view returns (Status);
    function subaccount() external view returns (bytes32);
    function nav() external view returns (uint256);
    function sharePrice() external view returns (uint256);
    function highWaterMark() external view returns (uint256);
    function capacity() external view returns (uint256 cap, uint256 remaining);
    function currentEpoch() external view returns (uint256);
    function pendingDeposit(address account) external view returns (uint256 assets);
    function pendingRedeem(address account) external view returns (uint256 shares);
    function claimable(address account) external view returns (uint256 shares, uint256 assets);
    function autoExit(address account) external view returns (AutoExit memory);
    function isAllowed(address account) external view returns (bool);
    function totalPending() external view returns (uint256 depositAssets, uint256 redeemShares);
    /// @notice True while a deposit or withdrawal of this vault is still queued on Nado.
    function nadoInFlight() external view returns (bool);
}
