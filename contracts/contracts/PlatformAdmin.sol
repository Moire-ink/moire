// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IPlatformAdmin} from "./interfaces/IVaultFactory.sol";

/// @notice Every admin role of the platform. Changes are immediate: no timelock, no acceptance step.
contract PlatformAdmin is IPlatformAdmin {
    address public owner;
    address public treasury;
    address public guardian;
    mapping(address => bool) public isKeeper;

    error NotOwner();
    error ZeroAddress();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address initialAdmin) {
        _setOwner(initialAdmin);
        _setTreasury(initialAdmin);
        _setGuardian(initialAdmin);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        _setOwner(newOwner);
    }

    function transferEverything(address newAdmin) external onlyOwner {
        _setOwner(newAdmin);
        _setTreasury(newAdmin);
        _setGuardian(newAdmin);
    }

    function setTreasury(address newTreasury) external onlyOwner {
        _setTreasury(newTreasury);
    }

    function setGuardian(address newGuardian) external onlyOwner {
        _setGuardian(newGuardian);
    }

    function setKeeper(address account, bool allowed) external onlyOwner {
        if (account == address(0)) revert ZeroAddress();
        isKeeper[account] = allowed;
        emit KeeperChanged(account, allowed);
    }

    function _setOwner(address account) private {
        if (account == address(0)) revert ZeroAddress();
        emit OwnershipTransferred(owner, account);
        owner = account;
    }

    /// @dev Never zero: vaults mint fee shares to the treasury while settling.
    function _setTreasury(address account) private {
        if (account == address(0)) revert ZeroAddress();
        treasury = account;
        emit TreasuryChanged(account);
    }

    function _setGuardian(address account) private {
        if (account == address(0)) revert ZeroAddress();
        guardian = account;
        emit GuardianChanged(account);
    }
}
