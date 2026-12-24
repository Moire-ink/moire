// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @notice How the platform takes payment in its token: a part is burned, the rest goes to the treasury.
/// The token is arbitrary, so callers write their state first and are nonReentrant.
abstract contract TokenCollector {
    using SafeERC20 for IERC20;

    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

    /// @dev Takes `price` from the caller. Splits what actually arrived, so fee-on-transfer tokens work.
    function _collect(IERC20 token_, uint256 price, uint256 burnBps_, address treasury)
        internal
        returns (uint256 burned)
    {
        uint256 before = token_.balanceOf(address(this));
        token_.safeTransferFrom(msg.sender, address(this), price);
        uint256 received = token_.balanceOf(address(this)) - before;
        burned = (received * burnBps_ + 9999) / 10_000;
        if (burned > 0 && !_tryBurn(token_, burned)) token_.safeTransfer(DEAD, burned);
        if (received > burned) token_.safeTransfer(treasury, received - burned);
    }

    /// @dev Counts as burned only if our balance dropped by exactly `amount`:
    /// a token without burn() may have a fallback that silently succeeds.
    function _tryBurn(IERC20 token_, uint256 amount) private returns (bool) {
        uint256 before = token_.balanceOf(address(this));
        (bool ok,) = address(token_).call(abi.encodeWithSignature("burn(uint256)", amount));
        uint256 left = token_.balanceOf(address(this));
        if (left == before) return false;
        require(ok && before - left == amount, "bad burn");
        return true;
    }
}
