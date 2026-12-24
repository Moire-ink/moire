// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {ILevelManager, IPlatformAdmin, IVaultFactory, MAX_FEE_BPS} from "./interfaces/IVaultFactory.sol";
import {ITraderVault} from "./interfaces/ITraderVault.sol";
import {TokenCollector} from "./TokenCollector.sol";

/// @notice What traders pay for in the platform token: higher deposit caps and raises of their fee.
/// Caps are append-only. The token is arbitrary: only the paying trader is exposed to it.
///
/// Fee raises: the rate itself is stored in each vault. This contract only holds the announced raise and
/// hands it to the vault when its time has come. No owner function touches an announced raise.
contract LevelManager is ILevelManager, TokenCollector, ReentrancyGuardTransient {
    struct Level {
        uint256 cap;
        uint256 price;
    }

    struct FeeRaise {
        /// @dev 0 if there is none
        uint16 feeBps;
        uint64 effectiveAt;
        /// @dev Every redemption requested before `effectiveAt` is in this epoch or an earlier one.
        /// 0 until that epoch is settled.
        uint64 lastEpoch;
    }

    uint16 public constant MIN_BURN_BPS = 5000;
    /// @dev Keeps asset amounts far inside Nado's int128 with 18 decimals. Not a product limit.
    uint256 public constant MAX_CAP = 1e24;
    uint64 public constant MIN_FEE_RAISE_DELAY = 1 days;
    uint64 public constant MAX_FEE_RAISE_DELAY = 7 days;

    IPlatformAdmin public immutable admin;
    IVaultFactory public factory;
    address public token;
    uint16 public burnBps = MIN_BURN_BPS;
    uint64 public feeRaiseDelay = 3 days;
    uint256 public feeRaisePrice;

    Level[] private _levels;
    /// @dev Zero-based, so an unknown vault is at the first level
    mapping(address => uint8) private _levelIndex;
    mapping(address => FeeRaise) private _feeRaises;

    error NotOwner();
    error NotTrader();
    error NotVault();
    error AlreadySet();
    error TokenNotSet();
    error TokenChangedMeanwhile();
    error PriceTooHigh();
    error BadPrice();
    error BadPrices();
    error BadCap();
    error BadLevel();
    error BadBurn();
    error NotAContract();
    error BadFee();
    error BadDelay();
    error VaultNotActive();
    error NoPendingRaise();

    modifier onlyOwner() {
        if (msg.sender != admin.owner()) revert NotOwner();
        _;
    }

    constructor(IPlatformAdmin admin_) {
        admin = admin_;
        _pushLevel(20_000e6, 0);
        _pushLevel(50_000e6, 0);
        _pushLevel(100_000e6, 0);
        _pushLevel(250_000e6, 0);
        _pushLevel(500_000e6, 0);
        _pushLevel(1_000_000e6, 0);
    }

    /// @notice One-time wiring at deployment.
    function setFactory(IVaultFactory factory_) external onlyOwner {
        if (address(factory) != address(0)) revert AlreadySet();
        if (address(factory_).code.length == 0) revert NotAContract();
        factory = factory_;
    }

    // --- owner ---

    /// @notice The price is in raw units of `expectedToken`, which is address(0) while there is no token.
    function addLevel(address expectedToken, uint256 cap, uint256 price) external onlyOwner {
        if (token != expectedToken) revert TokenChangedMeanwhile();
        if (cap <= _levels[_levels.length - 1].cap || cap > MAX_CAP) revert BadCap();
        if (token != address(0) && price == 0) revert BadPrice();
        _pushLevel(cap, price);
    }

    /// @notice `prices` has one entry per level; the first is level 1, which is free, so it must be 0.
    /// address(0) turns upgrades off; prices may then be empty. A different token also takes fee raises
    /// off sale until `setFeeRaisePrice`; raises already paid for stand.
    function setToken(address newToken, uint256[] calldata prices) external onlyOwner {
        uint256 count = _levels.length;
        if (newToken == address(0) && prices.length == 0) {
            for (uint256 i; i < count; ++i) _levels[i].price = 0;
        } else {
            if (newToken != address(0) && newToken.code.length == 0) revert NotAContract();
            if (prices.length != count || prices[0] != 0) revert BadPrices();
            for (uint256 i = 1; i < count; ++i) {
                if (newToken != address(0) && prices[i] == 0) revert BadPrice();
                _levels[i].price = prices[i];
            }
        }
        if (newToken != token) _setFeeRaisePrice(0);
        token = newToken;
        emit TokenChanged(newToken, prices);
    }

    /// @notice The price is in raw units of `expectedToken`.
    function setPrice(address expectedToken, uint8 level, uint256 price) external onlyOwner {
        _checkToken(expectedToken);
        if (level < 2 || level > _levels.length) revert BadLevel();
        if (price == 0) revert BadPrice();
        _levels[level - 1].price = price;
        emit PriceChanged(level, price);
    }

    function setBurnBps(uint16 newBurnBps) external onlyOwner {
        if (newBurnBps < MIN_BURN_BPS || newBurnBps > 10_000) revert BadBurn();
        burnBps = newBurnBps;
    }

    /// @notice 0 takes raises off sale. The price is in raw units of `expectedToken`.
    function setFeeRaisePrice(address expectedToken, uint256 price) external onlyOwner {
        _checkToken(expectedToken);
        _setFeeRaisePrice(price);
    }

    /// @notice For raises announced from now on.
    function setFeeRaiseDelay(uint64 delay) external onlyOwner {
        if (delay < MIN_FEE_RAISE_DELAY || delay > MAX_FEE_RAISE_DELAY) revert BadDelay();
        feeRaiseDelay = delay;
        emit FeeRaiseDelayChanged(delay);
    }

    function _setFeeRaisePrice(uint256 price) private {
        feeRaisePrice = price;
        emit FeeRaisePriceChanged(price);
    }

    // --- trader ---

    /// @notice Buys the next level for `vault`. The price is in raw units of the token.
    function upgrade(address vault, address expectedToken, uint256 maxPrice) external nonReentrant {
        address token_ = _checkToken(expectedToken);
        _checkTrader(vault);

        uint8 index = _levelIndex[vault] + 1;
        if (index >= _levels.length) revert BadLevel();
        uint256 price = _levels[index].price;
        if (price == 0) revert BadPrice();
        if (price > maxPrice) revert PriceTooHigh();
        _levelIndex[vault] = index;

        uint256 burned = _collect(IERC20(token_), price, burnBps, admin.treasury());
        emit LevelUpgraded(vault, index + 1, token_, price, burned);
    }

    /// @notice Announces a higher performance fee. It applies to profit made after the first settlement
    /// that finds the notice over and every redemption requested during it paid.
    function scheduleFeeRaise(address vault, uint16 newFeeBps, address expectedToken, uint256 maxPrice)
        external
        nonReentrant
    {
        address token_ = _checkToken(expectedToken);
        uint16 current = _checkTrader(vault);
        if (ITraderVault(vault).status() != ITraderVault.Status.Active) revert VaultNotActive();
        if (newFeeBps <= current || newFeeBps > MAX_FEE_BPS) revert BadFee();
        uint256 price = feeRaisePrice;
        if (price == 0) revert BadPrice();
        if (price > maxPrice) revert PriceTooHigh();
        uint64 effectiveAt = uint64(block.timestamp) + feeRaiseDelay;
        _feeRaises[vault] = FeeRaise(newFeeBps, effectiveAt, 0);

        uint256 burned = _collect(IERC20(token_), price, burnBps, admin.treasury());
        emit FeeRaiseScheduled(vault, current, newFeeBps, effectiveAt, token_, price, burned);
    }

    function cancelFeeRaise(address vault) external nonReentrant {
        _checkTrader(vault);
        if (!_dropFeeRaise(vault)) revert NoPendingRaise();
    }

    function _checkToken(address expectedToken) private view returns (address token_) {
        token_ = token;
        if (token_ == address(0)) revert TokenNotSet();
        if (token_ != expectedToken) revert TokenChangedMeanwhile();
    }

    function _checkTrader(address vault) private view returns (uint16 currentFeeBps) {
        if (address(factory) == address(0) || !factory.isVault(vault)) revert NotVault();
        ITraderVault.Config memory c = ITraderVault(vault).config();
        if (msg.sender != c.trader) revert NotTrader();
        return c.performanceFeeBps;
    }

    // --- vaults, each about its own raise only ---

    /// @dev Requests made before a cutoff join that epoch or an earlier one. So once an epoch with
    /// `cutoff >= effectiveAt` is settled, nobody can add to the redemptions that a raise waits for,
    /// and they are paid first in, first out: later requests cannot hold it up.
    function takeFeeRaise(uint64 epoch, uint256 cutoff, uint256 firstUnpaid) external returns (uint256 newFeeBps) {
        FeeRaise storage raise = _feeRaises[msg.sender];
        if (raise.feeBps == 0 || cutoff < raise.effectiveAt) return 0;
        if (raise.lastEpoch == 0) raise.lastEpoch = epoch;
        if (firstUnpaid <= raise.lastEpoch) return 0;
        newFeeBps = raise.feeBps;
        delete _feeRaises[msg.sender];
    }

    function dropFeeRaise() external nonReentrant {
        _dropFeeRaise(msg.sender);
    }

    function _dropFeeRaise(address vault) private returns (bool) {
        uint16 feeBps = _feeRaises[vault].feeBps;
        if (feeBps == 0) return false;
        delete _feeRaises[vault];
        emit FeeRaiseCancelled(vault, feeBps);
        return true;
    }

    // --- views ---

    function levelCount() external view returns (uint8) {
        return uint8(_levels.length);
    }

    function capOfLevel(uint8 level) external view returns (uint256) {
        return _level(level).cap;
    }

    function priceOf(uint8 level) external view returns (uint256) {
        return _level(level).price;
    }

    function levelOf(address vault) external view returns (uint8) {
        return _levelIndex[vault] + 1;
    }

    function capOf(address vault) external view returns (uint256) {
        return _levels[_levelIndex[vault]].cap;
    }

    function feeOf(address vault)
        external
        view
        returns (uint16 currentFeeBps, uint16 pendingFeeBps, uint64 effectiveAt)
    {
        currentFeeBps = ITraderVault(vault).config().performanceFeeBps;
        // A raise never applies to a vault that has started closing.
        if (ITraderVault(vault).status() == ITraderVault.Status.Active) {
            FeeRaise memory raise = _feeRaises[vault];
            (pendingFeeBps, effectiveAt) = (raise.feeBps, raise.effectiveAt);
        }
    }

    function _level(uint8 level) private view returns (Level storage) {
        if (level == 0 || level > _levels.length) revert BadLevel();
        return _levels[level - 1];
    }

    function _pushLevel(uint256 cap, uint256 price) private {
        if (_levels.length == type(uint8).max) revert BadLevel();
        _levels.push(Level(cap, price));
        emit LevelAdded(uint8(_levels.length), cap, price);
    }
}
