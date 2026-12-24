// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice Shared interface for the relay and the web app. See SPEC.md, decision 18.
interface IBoostManager {
    struct Boost {
        uint32 power;
        uint64 startedAt;
        uint64 endsAt;
    }

    event Boosted(
        address indexed vault,
        address indexed trader,
        uint32 power,
        uint64 startedAt,
        uint64 endsAt,
        address indexed token,
        uint256 paid,
        uint256 burned
    );
    event UnitPriceChanged(address indexed token, uint256 unitPrice);
    event MaxDiscountChanged(uint16 maxDiscountBps);
    event LimitsChanged(uint32 minPower, uint32 maxPower, uint32 minHours, uint32 maxHours);

    /// @notice Trader only, vault Active. Starts now, ends on its own, no refund. The trader first approves
    /// the token to this contract.
    /// @param expectedToken reverts if the owner changed the token before this transaction landed
    function boost(address vault, uint32 power, uint32 hours_, address expectedToken, uint256 maxPrice) external;

    /// @notice Price in raw units of the token; 0 means boosts are not on sale. Reverts outside the limits.
    function quote(uint32 power, uint32 hours_) external view returns (uint256 price);
    /// @notice Sum of the boosts running now. Time is all that counts here: a vault that has started
    /// closing keeps its number, so check its status before promoting it.
    function powerOf(address vault) external view returns (uint256);
    /// @notice The boosts running now, in no particular order.
    function boostsOf(address vault) external view returns (Boost[] memory);

    /// @notice Tokens for 1 power during 1 hour, before the discount. 0 means not on sale.
    function unitPrice() external view returns (uint256);
    /// @notice Discount at `maxHours`. It grows in proportion to the duration: maxDiscountBps * hours / maxHours.
    function maxDiscountBps() external view returns (uint16);
    function minPower() external view returns (uint32);
    function maxPower() external view returns (uint32);
    function minHours() external view returns (uint32);
    function maxHours() external view returns (uint32);

    // --- owner, effective immediately, for boosts bought from now on ---

    /// @notice The price holds for this token only: once LevelManager has another one, boosts are off sale.
    function setUnitPrice(address expectedToken, uint256 newUnitPrice) external;
    function setMaxDiscountBps(uint16 newMaxDiscountBps) external;
    function setLimits(uint32 minPower, uint32 maxPower, uint32 minHours, uint32 maxHours) external;
}
