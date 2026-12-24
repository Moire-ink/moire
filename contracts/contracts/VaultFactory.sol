// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ILevelManager, IPlatformAdmin, IVaultFactory, MAX_FEE_BPS, MIN_LEVERAGE} from "./interfaces/IVaultFactory.sol";
import {INadoClearinghouse, INadoEndpoint} from "./nado/INado.sol";
import {TraderVault} from "./TraderVault.sol";

/// @notice Creates vaults as non-upgradeable clones of one fixed implementation.
contract VaultFactory is IVaultFactory, EIP712 {
    using SafeERC20 for IERC20;

    bytes32 private constant APPROVAL_TYPEHASH =
        keccak256("VaultApproval(address trader,address tradingKey,address setupKey,uint256 deadline)");

    uint16 public constant MAX_PLATFORM_FEE_BPS = 2000;
    uint16 public constant MAX_PERFORMANCE_FEE_BPS = MAX_FEE_BPS;
    uint16 public constant MIN_DRAWDOWN_BPS = 3000;
    uint16 public constant MAX_DRAWDOWN_BPS = 7500;
    uint32 public constant MIN_LEVERAGE_X100 = MIN_LEVERAGE;
    uint32 public constant MAX_LEVERAGE_X100 = 5000;
    uint256 public constant SEED_FLOOR = 20e6;
    uint256 public constant SEED_CEILING = 10_000e6;

    address public immutable admin;
    address public immutable levelManager;
    address public immutable implementation;
    IERC20 public immutable quote;
    INadoClearinghouse public immutable clearinghouse;

    /// @notice Key that approves (trader, tradingKey, setupKey) triples. Affects new vaults only.
    address public relaySigner;
    uint256 public minSeedAssets;
    uint16 public platformFeeBps;
    bool public creationPaused;

    address[] private _vaults;
    mapping(address => bool) public isVault;
    mapping(address => bool) public usedKey;

    event RelaySignerChanged(address indexed relaySigner);
    event MinSeedChanged(uint256 minSeedAssets);
    event PlatformFeeChanged(uint16 platformFeeBps);
    event CreationPausedChanged(bool paused);

    error NotOwner();
    error CreationPaused();
    error Expired();
    error BadSignature();
    error BadKey();
    error BadParams();
    /// @dev Raised by the vault (VaultProfile), which checks its own list of markets
    error BadProducts();
    error SeedTooSmall();
    error SeedAboveCap();

    modifier onlyOwner() {
        if (msg.sender != IPlatformAdmin(admin).owner()) revert NotOwner();
        _;
    }

    constructor(
        IPlatformAdmin admin_,
        ILevelManager levelManager_,
        INadoEndpoint endpoint_,
        INadoClearinghouse clearinghouse_,
        address relaySigner_,
        uint256 minSeedAssets_,
        uint16 platformFeeBps_
    ) EIP712("InkVaults", "1") {
        admin = address(admin_);
        levelManager = address(levelManager_);
        clearinghouse = clearinghouse_;
        quote = IERC20(clearinghouse_.getQuote());
        implementation = address(new TraderVault(admin_, levelManager_, endpoint_, clearinghouse_));
        _setRelaySigner(relaySigner_);
        _setMinSeed(minSeedAssets_);
        _setPlatformFee(platformFeeBps_);
    }

    function createVault(
        CreateParams calldata params,
        address tradingKey,
        address setupKey,
        uint256 deadline,
        bytes calldata relaySignature
    ) external returns (address vault) {
        if (creationPaused) revert CreationPaused();
        if (block.timestamp > deadline) revert Expired();
        bytes32 digest = _hashTypedDataV4(
            keccak256(abi.encode(APPROVAL_TYPEHASH, msg.sender, tradingKey, setupKey, deadline))
        );
        if (!SignatureChecker.isValidSignatureNow(relaySigner, digest, relaySignature)) revert BadSignature();
        if (
            tradingKey == address(0) || setupKey == address(0) || tradingKey == setupKey || usedKey[tradingKey]
                || usedKey[setupKey]
        ) revert BadKey();
        usedKey[tradingKey] = true;
        usedKey[setupKey] = true;
        _checkParams(params);

        vault = Clones.clone(implementation);
        isVault[vault] = true;
        _vaults.push(vault);
        emit VaultCreated(vault, msg.sender, tradingKey, setupKey);

        if (params.seedAssets > ILevelManager(levelManager).capOf(vault)) revert SeedAboveCap();
        quote.safeTransferFrom(msg.sender, vault, params.seedAssets);
        TraderVault(vault).initialize(params, msg.sender, tradingKey, setupKey);
    }

    function _checkParams(CreateParams calldata p) private view {
        if (p.seedAssets < minSeedAssets) revert SeedTooSmall();
        if (
            p.performanceFeeBps > MAX_PERFORMANCE_FEE_BPS || p.maxDrawdownBps < MIN_DRAWDOWN_BPS
                || p.maxDrawdownBps > MAX_DRAWDOWN_BPS || p.minTraderShareBps > 10_000
                || p.maxLeverageX100 < MIN_LEVERAGE_X100 || p.maxLeverageX100 > MAX_LEVERAGE_X100
                || bytes(p.name).length == 0 || bytes(p.name).length > 64 || bytes(p.symbol).length == 0
                || bytes(p.symbol).length > 16 || bytes(p.metadataURI).length > 512
        ) revert BadParams();
    }

    // --- owner, effective immediately ---

    function setRelaySigner(address newSigner) external onlyOwner {
        _setRelaySigner(newSigner);
    }

    function setMinSeedAssets(uint256 newMinimum) external onlyOwner {
        _setMinSeed(newMinimum);
    }

    /// @notice The platform's part of the trader's performance fee.
    function setPlatformFeeBps(uint16 newFeeBps) external onlyOwner {
        _setPlatformFee(newFeeBps);
    }

    /// @notice Stops new vaults only; existing vaults are not affected.
    function setCreationPaused(bool paused) external onlyOwner {
        creationPaused = paused;
        emit CreationPausedChanged(paused);
    }

    function _setRelaySigner(address newSigner) private {
        if (newSigner == address(0)) revert BadKey();
        relaySigner = newSigner;
        emit RelaySignerChanged(newSigner);
    }

    function _setMinSeed(uint256 newMinimum) private {
        if (newMinimum < SEED_FLOOR || newMinimum > SEED_CEILING) revert BadParams();
        minSeedAssets = newMinimum;
        emit MinSeedChanged(newMinimum);
    }

    function _setPlatformFee(uint16 newFeeBps) private {
        if (newFeeBps > MAX_PLATFORM_FEE_BPS) revert BadParams();
        platformFeeBps = newFeeBps;
        emit PlatformFeeChanged(newFeeBps);
    }

    // --- views ---

    function vaultCount() external view returns (uint256) {
        return _vaults.length;
    }

    function vaults(uint256 offset, uint256 limit) external view returns (address[] memory page) {
        uint256 count = _vaults.length;
        if (offset >= count) return page;
        uint256 size = count - offset < limit ? count - offset : limit;
        page = new address[](size);
        for (uint256 i; i < size; ++i) page[i] = _vaults[offset + i];
    }
}
