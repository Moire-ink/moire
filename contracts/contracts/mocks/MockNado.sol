// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {INadoEndpoint, INadoEngine} from "../nado/INado.sol";

/// @notice Test double of Nado, written from its documented behaviour. One contract plays the
/// endpoint, the clearinghouse and the offchain exchange; the two engines are thin readers.
/// Kept from the real one: FIFO slow-mode queue, silent failures, 3-day public execution, $1 fee,
/// $5 minimum deposit, initial-margin check on withdrawals, a non-view getHealth that emits.
contract MockNado {
    struct Market {
        address token; // spot only
        bool perp;
        int128 price;
        int128 longWeight;
        int128 shortWeight;
    }

    event PriceQuery(uint32 productId);

    IERC20 public immutable quoteToken;
    MockSpotEngine public immutable spot;
    MockPerpEngine public immutable perp;

    INadoEndpoint.SlowModeTx[] internal _queue;
    uint64 public txUpTo;
    uint128 public time;
    uint256 public slowModeFee = 1e6;
    bool public failNext;
    bool public dropPayouts;

    mapping(uint32 => Market) public markets;
    mapping(uint32 => mapping(bytes32 => int128)) public amounts;
    mapping(uint32 => mapping(bytes32 => int128)) public vQuotes;
    mapping(bytes32 => uint64) public getSubaccountId;
    mapping(bytes32 => address) public linkedSigner; // no such getter on the real endpoint
    mapping(bytes32 => mapping(address => bool)) public isOrderSigner;
    mapping(bytes32 => bytes32[]) internal _isolated;
    uint32[] internal _spots;
    uint32[] internal _perps;
    uint64 internal _ids;

    constructor(IERC20 quote_) {
        quoteToken = quote_;
        spot = new MockSpotEngine(this);
        perp = new MockPerpEngine(this);
        time = uint128(block.timestamp);
        _addMarket(0, address(quote_), false, 1e18, 1e18, 1e18);
    }

    function addMarket(uint32 id, address token, bool isPerp, int128 price, int128 lw, int128 sw) external {
        _addMarket(id, token, isPerp, price, lw, sw);
    }

    function _addMarket(uint32 id, address token, bool isPerp, int128 price, int128 lw, int128 sw) internal {
        markets[id] = Market(token, isPerp, price, lw, sw);
        (isPerp ? _perps : _spots).push(id);
    }

    // --- test controls ---

    function setPrice(uint32 id, int128 price) external {
        markets[id].price = price;
        time = uint128(block.timestamp);
    }

    function tick() external {
        time = uint128(block.timestamp);
    }

    function setTime(uint128 t) external {
        time = t;
    }

    function setFailNext(bool v) external {
        failNext = v;
    }

    function setDropPayouts(bool v) external {
        dropPayouts = v;
    }

    /// @dev Profit, loss or funding, straight into the quote balance
    function addPnl(bytes32 sub, int128 x18) external {
        amounts[0][sub] += x18;
        time = uint128(block.timestamp);
    }

    function trade(bytes32 sub, uint32 id, int128 amount, int128 price) external {
        amounts[id][sub] += amount;
        int128 cost = int128(int256(amount) * price / 1e18);
        if (markets[id].perp) vQuotes[id][sub] -= cost;
        else amounts[0][sub] -= cost;
    }

    function addOrderSigner(bytes32 sub, address signer) external {
        require(msg.sender == linkedSigner[sub], "not linked");
        isOrderSigner[sub][signer] = true;
    }

    function linkedWithdraw(bytes32 sub, uint128 amount) external {
        require(msg.sender == linkedSigner[sub], "not linked");
        _withdraw(sub, 0, amount);
    }

    function moveToIsolated(bytes32 sub, bytes32 iso, int128 margin) external {
        if (margin > 0) _isolated[sub].push(iso);
        else _isolated[sub].pop();
        amounts[0][sub] -= margin;
        amounts[0][iso] += margin;
    }

    /// @dev The sequencer picks up `n` queue entries.
    function process(uint256 n) public {
        for (uint256 i; i < n && txUpTo < _queue.length; ++i) _executeHead();
    }

    function processAll() external {
        process(type(uint256).max);
    }

    // --- endpoint ---

    function depositCollateral(bytes12 name, uint32 id, uint128 amount) external {
        depositCollateralWithReferral(bytes32(abi.encodePacked(msg.sender, name)), id, amount, "-1");
    }

    function depositCollateralWithReferral(bytes32 sub, uint32 id, uint128 amount, string memory) public {
        Market memory m = markets[id];
        int256 x18 = int256(uint256(amount)) * int256(10 ** (18 - _decimals(m.token)));
        require(x18 * m.price / 1e18 >= 5e18, "DTS");
        IERC20(m.token).transferFrom(msg.sender, address(this), amount);
        _queue.push(
            INadoEndpoint.SlowModeTx(
                uint64(block.timestamp) + 3 days,
                address(bytes20(sub)),
                abi.encodePacked(uint8(1), abi.encode(sub, id, amount))
            )
        );
    }

    function submitSlowModeTransaction(bytes calldata transaction) external {
        require(uint8(transaction[0]) == 2 || uint8(transaction[0]) == 13, "type");
        quoteToken.transferFrom(msg.sender, address(this), slowModeFee);
        _queue.push(INadoEndpoint.SlowModeTx(uint64(block.timestamp) + 3 days, msg.sender, transaction));
    }

    function executeSlowModeTransaction() external {
        require(txUpTo < _queue.length, "empty");
        require(_queue[txUpTo].executableAt <= block.timestamp, "too recent");
        _executeHead();
    }

    function _executeHead() internal {
        INadoEndpoint.SlowModeTx memory item = _queue[txUpTo];
        delete _queue[txUpTo++];
        if (failNext) {
            failNext = false;
            return;
        }
        try this.processSlowModeTransaction(item.sender, item.tx) {} catch {}
    }

    function processSlowModeTransaction(address sender, bytes calldata t) external {
        require(msg.sender == address(this));
        uint8 kind = uint8(t[0]);
        if (kind == 1) {
            (bytes32 sub, uint32 id, uint128 amount) = abi.decode(t[1:], (bytes32, uint32, uint128));
            if (getSubaccountId[sub] == 0) getSubaccountId[sub] = ++_ids;
            amounts[id][sub] += int128(amount) * int128(int256(10 ** (18 - _decimals(markets[id].token))));
        } else if (kind == 2) {
            (bytes32 sub, uint32 id, uint128 amount,) = abi.decode(t[1:], (bytes32, uint32, uint128, uint64));
            require(address(bytes20(sub)) == sender, "sender");
            _withdraw(sub, id, amount);
        } else {
            (bytes32 sub, bytes32 signer,) = abi.decode(t[1:], (bytes32, bytes32, uint64));
            require(address(bytes20(sub)) == sender, "sender");
            require(getSubaccountId[sub] != 0, "no subaccount");
            linkedSigner[sub] = address(bytes20(signer));
        }
    }

    function _withdraw(bytes32 sub, uint32 id, uint128 amount) internal {
        address token = markets[id].token;
        amounts[id][sub] -= int128(amount) * int128(int256(10 ** (18 - _decimals(token))));
        require(getHealth(sub, 0) >= 0, "SH");
        if (!dropPayouts) IERC20(token).transfer(address(bytes20(sub)), amount);
    }

    function getSlowModeTx(uint64 idx)
        external
        view
        returns (INadoEndpoint.SlowModeTx memory item, uint64, uint64)
    {
        if (idx < _queue.length) item = _queue[idx];
        return (item, txUpTo, uint64(_queue.length));
    }

    function getTime() external view returns (uint128) {
        return time;
    }

    function getOffchainExchange() external view returns (address) {
        return address(this);
    }

    function getIsolatedSubaccounts(bytes32 sub) external view returns (bytes32[] memory) {
        return _isolated[sub];
    }

    // --- clearinghouse ---

    function getHealth(bytes32 sub, uint8 healthType) public returns (int128) {
        return healthOf(sub, healthType, false) + healthOf(sub, healthType, true);
    }

    function healthOf(bytes32 sub, uint8 healthType, bool isPerp) public returns (int128 health) {
        {
            uint32[] storage ids = isPerp ? _perps : _spots;
            for (uint256 i; i < ids.length; ++i) {
                Market memory m = markets[ids[i]];
                int128 amount = amounts[ids[i]][sub];
                health += vQuotes[ids[i]][sub];
                if (amount == 0) continue;
                int256 weight = healthType == 2 ? int256(1e18) : amount > 0 ? m.longWeight : m.shortWeight;
                health += int128(int256(amount) * weight / 1e18 * m.price / 1e18);
                emit PriceQuery(ids[i]);
            }
        }
    }

    function getEngineByType(uint8 t) external view returns (address) {
        return t == 0 ? address(spot) : address(perp);
    }

    function getEngineByProduct(uint32 id) external view returns (address) {
        if (markets[id].price == 0) return address(0);
        return markets[id].perp ? address(perp) : address(spot);
    }

    function getSlowModeFee() external view returns (uint256) {
        return slowModeFee;
    }

    function setSlowModeFee(uint256 fee) external {
        slowModeFee = fee;
    }

    function getQuote() external view returns (address) {
        return address(quoteToken);
    }

    function productIds(bool isPerp) external view returns (uint32[] memory) {
        return isPerp ? _perps : _spots;
    }

    function _decimals(address token) internal view returns (uint256) {
        (, bytes memory data) = token.staticcall(abi.encodeWithSignature("decimals()"));
        return abi.decode(data, (uint256));
    }
}

abstract contract MockEngine {
    MockNado internal immutable nado;

    constructor(MockNado nado_) {
        nado = nado_;
    }

    function _isPerp() internal pure virtual returns (bool);

    function getHealthContribution(bytes32 sub, uint8 healthType) external returns (int128) {
        return nado.healthOf(sub, healthType, _isPerp());
    }

    function getRisk(uint32 id) external view returns (INadoEngine.Risk memory r) {
        (,, int128 price, int128 lw, int128 sw) = nado.markets(id);
        r = INadoEngine.Risk(lw, sw, lw, sw, price);
    }
}

contract MockSpotEngine is MockEngine {
    constructor(MockNado n) MockEngine(n) {}

    function _isPerp() internal pure override returns (bool) {
        return false;
    }

    function getProductIds() external view returns (uint32[] memory) {
        return nado.productIds(false);
    }

    function getBalance(uint32 id, bytes32 sub) external view returns (int128) {
        return nado.amounts(id, sub);
    }

    function getToken(uint32 id) external view returns (address token) {
        (token,,,,) = nado.markets(id);
    }
}

contract MockPerpEngine is MockEngine {
    constructor(MockNado n) MockEngine(n) {}

    function _isPerp() internal pure override returns (bool) {
        return true;
    }

    function getProductIds() external view returns (uint32[] memory) {
        return nado.productIds(true);
    }

    function getBalance(uint32 id, bytes32 sub) external view returns (int128, int128, int128) {
        return (nado.amounts(id, sub), nado.vQuotes(id, sub), 0);
    }
}
