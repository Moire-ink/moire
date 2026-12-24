// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {INadoClearinghouse, INadoEndpoint, INadoOffchainExchange, INadoPerpEngine, INadoSpotEngine} from "../nado/INado.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Account, Nado, NadoLib} from "../nado/NadoLib.sol";

/// @notice Fork tests only: lets a test submit sequencer batches without Nado's signing keys.
/// Every other call goes to the deployed verifier, so user signatures are still really checked.
contract VerifierShim {
    address private immutable _real;

    constructor(address real) {
        _real = real;
    }

    function requireValidSignature(bytes32, bytes32, bytes32, uint8) external {}

    fallback() external {
        (bool ok, bytes memory data) = _real.call(msg.data);
        assembly {
            if iszero(ok) { revert(add(data, 0x20), mload(data)) }
            return(add(data, 0x20), mload(data))
        }
    }
}

/// @notice Fork tests only: the vault's NAV reads, pointed at any live Nado account.
contract NavProbe {
    INadoEndpoint private immutable _endpoint;
    INadoClearinghouse private immutable _clearinghouse;

    constructor(INadoEndpoint endpoint, INadoClearinghouse clearinghouse) {
        _endpoint = endpoint;
        _clearinghouse = clearinghouse;
    }

    function _nado() private view returns (Nado memory) {
        return Nado(
            _endpoint,
            _clearinghouse,
            INadoSpotEngine(_clearinghouse.getEngineByType(0)),
            INadoPerpEngine(_clearinghouse.getEngineByType(1)),
            INadoOffchainExchange(_endpoint.getOffchainExchange()),
            IERC20(_clearinghouse.getQuote())
        );
    }

    function viewEquity(bytes32 sub) external view returns (uint256) {
        return NadoLib.equityView(_nado(), sub);
    }

    function withdrawable(bytes32 sub, uint256 maxLeverageX100) external returns (uint256) {
        Nado memory n = _nado();
        return NadoLib.withdrawable(n, sub, NadoLib.readAccount(n, sub), maxLeverageX100);
    }

    function account(bytes32 sub) external returns (Account memory) {
        return NadoLib.readAccount(_nado(), sub);
    }
}
