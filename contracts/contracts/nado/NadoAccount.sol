// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {
    INadoClearinghouse,
    INadoEndpoint,
    INadoOffchainExchange,
    INadoPerpEngine,
    INadoSpotEngine
} from "./INado.sol";
import {Account, Nado, NadoLib} from "./NadoLib.sol";

/// @notice The vault's own Nado subaccount and its entries in Nado's slow-mode queue.
abstract contract NadoAccount {
    bytes12 internal constant SUBACCOUNT_NAME = "default";

    INadoEndpoint internal immutable endpoint;
    INadoClearinghouse internal immutable clearinghouse;
    INadoSpotEngine private immutable _spotEngine;
    INadoPerpEngine private immutable _perpEngine;
    INadoOffchainExchange private immutable _offchainExchange;
    IERC20 internal immutable quote;

    /// @dev 1 + index of our newest entry in Nado's slow-mode queue; 0 if none
    uint64 internal _lastTx;
    /// @dev 1 + index of our newest quote deposit, and its size
    uint64 private _depositTx;
    uint128 private _depositAmount;

    constructor(INadoEndpoint endpoint_, INadoClearinghouse clearinghouse_) {
        endpoint = endpoint_;
        clearinghouse = clearinghouse_;
        _spotEngine = INadoSpotEngine(clearinghouse_.getEngineByType(0));
        _perpEngine = INadoPerpEngine(clearinghouse_.getEngineByType(1));
        _offchainExchange = INadoOffchainExchange(endpoint_.getOffchainExchange());
        quote = IERC20(clearinghouse_.getQuote());
    }

    function _nado() internal view returns (Nado memory) {
        return Nado(endpoint, clearinghouse, _spotEngine, _perpEngine, _offchainExchange, quote);
    }

    function _sub() internal view returns (bytes32) {
        return _subNamed(SUBACCOUNT_NAME);
    }

    function _subNamed(bytes12 name_) internal view returns (bytes32) {
        return bytes32(abi.encodePacked(address(this), name_));
    }

    /// @dev Nado's queue is strictly FIFO and an entry is executed or dropped in the same step that
    /// advances txUpTo. So once txUpTo passes our index, the outcome is final and already in the state.
    function _isQueued(uint64 idxPlusOne) internal view returns (bool) {
        if (idxPlusOne == 0) return false;
        (, uint64 txUpTo,) = endpoint.getSlowModeTx(0);
        return txUpTo < idxPlusOne;
    }

    function _slowModeFee() internal view returns (uint256) {
        return clearinghouse.getSlowModeFee();
    }

    function _nadoDeposit(uint256 assets) internal {
        _lastTx = NadoLib.deposit(_nado(), assets);
        _depositTx = _lastTx;
        _depositAmount = uint128(assets);
    }

    function _nadoWithdraw(bytes32 from, uint256 assets) internal {
        _lastTx = NadoLib.withdraw(_nado(), from, assets);
    }

    function _nadoLinkSigner(address signer) internal {
        _lastTx = NadoLib.linkSigner(_nado(), _sub(), signer);
    }

    function _depositInFlight() internal view returns (uint256) {
        return _isQueued(_depositTx) ? _depositAmount : 0;
    }

    function _readAccount() internal returns (Account memory) {
        return NadoLib.readAccount(_nado(), _sub());
    }
}
