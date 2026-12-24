// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IPlatformAdmin, IVaultFactory} from "./interfaces/IVaultFactory.sol";
import {ITraderVault} from "./interfaces/ITraderVault.sol";
import {LevelManager} from "./LevelManager.sol";
import {TokenCollector} from "./TokenCollector.sol";

/// @notice Base of the contracts that sell a vault's trader something for the platform token, next to the
/// vaults and without touching them. Token, burn share and factory are read from LevelManager, owner and
/// treasury from PlatformAdmin, so one change or one handover covers every contract.
///
/// Prices belong to `pricedToken`. Once LevelManager has another token nothing is on sale until the
/// owner sets prices again.
abstract contract TokenShop is TokenCollector, ReentrancyGuardTransient {
    LevelManager public immutable levelManager;
    IPlatformAdmin public immutable admin;
    /// @notice The token that the stored prices are meant for.
    address public pricedToken;

    error NotOwner();
    error NotTrader();
    error NotVault();
    error TokenNotSet();
    error TokenChangedMeanwhile();
    error NotOnSale();
    error PriceTooHigh();
    error BadPrice();

    modifier onlyOwner() {
        if (msg.sender != admin.owner()) revert NotOwner();
        _;
    }

    constructor(LevelManager levelManager_) {
        levelManager = levelManager_;
        admin = levelManager_.admin();
    }

    /// @notice The platform token, as set in LevelManager.
    function token() public view returns (address) {
        return levelManager.token();
    }

    function _pricesHold() internal view returns (bool) {
        address token_ = token();
        return token_ != address(0) && token_ == pricedToken;
    }

    function _checkToken(address expectedToken) internal view returns (address token_) {
        token_ = token();
        if (token_ == address(0)) revert TokenNotSet();
        if (token_ != expectedToken) revert TokenChangedMeanwhile();
    }

    function _checkPrice(uint256 price, uint256 maxPrice) internal pure {
        if (price == 0) revert NotOnSale();
        if (price > maxPrice) revert PriceTooHigh();
    }

    /// @dev The bound keeps every sum and product of prices far inside uint256.
    function _checkNewPrice(uint256 price) internal pure {
        if (price > type(uint128).max) revert BadPrice();
    }

    function _checkTrader(address vault) internal view {
        IVaultFactory factory = levelManager.factory();
        if (address(factory) == address(0) || !factory.isVault(vault)) revert NotVault();
        if (msg.sender != ITraderVault(vault).config().trader) revert NotTrader();
    }

    /// @dev Last step of a purchase: whatever was bought is already stored.
    function _pay(address token_, uint256 price) internal returns (uint256 burned) {
        return _collect(IERC20(token_), price, levelManager.burnBps(), admin.treasury());
    }
}
