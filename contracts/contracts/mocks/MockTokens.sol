// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Test token. Can blacklist an address and call back on transfer, to probe reentrancy.
contract MockToken is ERC20 {
    uint8 private immutable _dec;
    mapping(address => bool) public blocked;
    address public hookTarget;
    bytes public hookData;
    bool public hookSucceeded;
    uint256 public hookCalls;

    constructor(string memory symbol_, uint8 decimals_) ERC20(symbol_, symbol_) {
        _dec = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _dec;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setBlocked(address account, bool v) external {
        blocked[account] = v;
    }

    function setHook(address target, bytes calldata data) external {
        hookTarget = target;
        hookData = data;
        hookSucceeded = false;
        hookCalls = 0;
    }

    function _update(address from, address to, uint256 amount) internal virtual override {
        require(!blocked[from] && !blocked[to], "blocked");
        super._update(from, to, amount);
        if (hookTarget != address(0)) {
            ++hookCalls;
            (bool ok,) = hookTarget.call(hookData);
            if (ok) hookSucceeded = true;
        }
    }
}

/// @notice Has a working burn(uint256).
contract BurnableToken is MockToken {
    constructor() MockToken("BURN", 18) {}

    function burn(uint256 amount) external {
        _burn(msg.sender, amount);
    }
}

/// @notice Takes 10% on every transfer.
contract FeeToken is MockToken {
    constructor() MockToken("FEE", 18) {}

    function _update(address from, address to, uint256 amount) internal override {
        uint256 fee = from == address(0) || to == address(0) ? 0 : amount / 10;
        super._update(from, to, amount - fee);
        if (fee != 0) super._update(from, address(0xFEE), fee);
    }
}

/// @notice USDT-style: transfer functions return nothing, and a fallback accepts any call.
contract NoReturnToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    fallback() external {}

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external {
        allowance[msg.sender][spender] = amount;
    }

    function transfer(address to, uint256 amount) external {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
    }

    function transferFrom(address from, address to, uint256 amount) external {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
    }
}
