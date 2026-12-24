// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IBoostManager} from "./interfaces/IBoostManager.sol";
import {ITraderVault} from "./interfaces/ITraderVault.sol";
import {LevelManager} from "./LevelManager.sol";
import {TokenShop} from "./TokenShop.sol";

/// @notice Paid promotion of a vault for a limited time. It only records who paid for how much attention:
/// vaults do not know about it, and it never touches their money.
contract BoostManager is IBoostManager, TokenShop {
    uint32 public constant POWER_CEILING = 10_000;
    uint32 public constant HOURS_CEILING = 720;
    /// @dev Below 50% a longer boost always costs more in total than a shorter one
    uint16 public constant DISCOUNT_CEILING = 3000;
    /// @notice Boosts a vault can have running at once.
    uint256 public constant MAX_RUNNING = 16;
    uint256 private constant BPS = 10_000;

    uint32 public minPower;
    uint32 public maxPower;
    uint32 public minHours;
    uint32 public maxHours;
    uint16 public maxDiscountBps;
    uint256 private _unitPrice;

    /// @dev At most MAX_RUNNING entries; new boosts overwrite expired ones
    mapping(address vault => Boost[]) private _boosts;

    error VaultNotActive();
    error BadPower();
    error BadHours();
    error BadLimits();
    error BadDiscount();
    error TooManyBoosts();

    constructor(LevelManager levelManager_) TokenShop(levelManager_) {
        _setLimits(10, 500, 6, 168);
        _setMaxDiscountBps(DISCOUNT_CEILING);
    }

    // --- trader ---

    function boost(address vault, uint32 power, uint32 hours_, address expectedToken, uint256 maxPrice)
        external
        nonReentrant
    {
        address token_ = _checkToken(expectedToken);
        _checkTrader(vault);
        if (ITraderVault(vault).status() != ITraderVault.Status.Active) revert VaultNotActive();
        uint256 price = quote(power, hours_);
        _checkPrice(price, maxPrice);

        uint64 startedAt = uint64(block.timestamp);
        uint64 endsAt = startedAt + uint64(hours_) * 1 hours;
        _store(_boosts[vault], Boost(power, startedAt, endsAt));

        uint256 burned = _pay(token_, price);
        emit Boosted(vault, msg.sender, power, startedAt, endsAt, token_, price, burned);
    }

    function _store(Boost[] storage list, Boost memory added) private {
        uint256 length = list.length;
        for (uint256 i; i < length; ++i) {
            if (!_isRunning(list[i])) {
                list[i] = added;
                return;
            }
        }
        if (length == MAX_RUNNING) revert TooManyBoosts();
        list.push(added);
    }

    // --- owner ---

    /// @notice 0 takes boosts off sale.
    function setUnitPrice(address expectedToken, uint256 newUnitPrice) external onlyOwner {
        _checkNewPrice(newUnitPrice);
        pricedToken = _checkToken(expectedToken);
        _unitPrice = newUnitPrice;
        emit UnitPriceChanged(expectedToken, newUnitPrice);
    }

    function setMaxDiscountBps(uint16 newMaxDiscountBps) external onlyOwner {
        _setMaxDiscountBps(newMaxDiscountBps);
    }

    function setLimits(uint32 minPower_, uint32 maxPower_, uint32 minHours_, uint32 maxHours_) external onlyOwner {
        _setLimits(minPower_, maxPower_, minHours_, maxHours_);
    }

    function _setMaxDiscountBps(uint16 newMaxDiscountBps) private {
        if (newMaxDiscountBps > DISCOUNT_CEILING) revert BadDiscount();
        maxDiscountBps = newMaxDiscountBps;
        emit MaxDiscountChanged(newMaxDiscountBps);
    }

    function _setLimits(uint32 minPower_, uint32 maxPower_, uint32 minHours_, uint32 maxHours_) private {
        if (
            minPower_ == 0 || minPower_ > maxPower_ || maxPower_ > POWER_CEILING || minHours_ == 0
                || minHours_ > maxHours_ || maxHours_ > HOURS_CEILING
        ) revert BadLimits();
        (minPower, maxPower, minHours, maxHours) = (minPower_, maxPower_, minHours_, maxHours_);
        emit LimitsChanged(minPower_, maxPower_, minHours_, maxHours_);
    }

    // --- views ---

    /// @dev Proportional to power, so splitting power saves nothing. The discount only depends on the
    /// duration of one boost, so splitting time costs more. Rounded up: splitting cannot gain from
    /// rounding, and nothing is free.
    function quote(uint32 power, uint32 hours_) public view returns (uint256 price) {
        if (power < minPower || power > maxPower) revert BadPower();
        uint256 longest = maxHours;
        if (hours_ < minHours || hours_ > longest) revert BadHours();
        uint256 full = unitPrice() * power * hours_;
        return Math.ceilDiv(full * (BPS * longest - uint256(maxDiscountBps) * hours_), BPS * longest);
    }

    function powerOf(address vault) external view returns (uint256 power) {
        Boost[] storage list = _boosts[vault];
        for (uint256 i; i < list.length; ++i) {
            if (_isRunning(list[i])) power += list[i].power;
        }
    }

    function boostsOf(address vault) external view returns (Boost[] memory running) {
        Boost[] storage list = _boosts[vault];
        uint256 count;
        for (uint256 i; i < list.length; ++i) {
            if (_isRunning(list[i])) ++count;
        }
        running = new Boost[](count);
        count = 0;
        for (uint256 i; i < list.length; ++i) {
            if (_isRunning(list[i])) running[count++] = list[i];
        }
    }

    function unitPrice() public view returns (uint256) {
        return _pricesHold() ? _unitPrice : 0;
    }

    /// @dev Over in the second it ends.
    function _isRunning(Boost storage b) private view returns (bool) {
        return b.endsAt > block.timestamp;
    }
}
