// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice Tests only: put at the address of LevelManager to see what a vault does with its worst answers.
contract HostileLevels {
    uint256 public mode;
    uint256 public answer;

    function set(uint256 mode_, uint256 answer_) external {
        mode = mode_;
        answer = answer_;
    }

    function capOf(address) external pure returns (uint256) {
        return type(uint128).max;
    }

    function takeFeeRaise(uint64, uint256, uint256) external view returns (uint256) {
        if (mode == 1) revert("no");
        if (mode == 2) assembly { invalid() } // burns all gas it was given
        if (mode == 3) assembly { return(0, 0) }
        if (mode == 4) assembly { return(0, 4096) }
        return answer;
    }
}
