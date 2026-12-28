// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {ITraderVault} from "./interfaces/ITraderVault.sol";
import {ILevelManager, IPlatformAdmin, IVaultFactory} from "./interfaces/IVaultFactory.sol";
import {INadoClearinghouse, INadoEndpoint} from "./nado/INado.sol";
import {VaultProfile} from "./VaultProfile.sol";
import {RedemptionQueue} from "./RedemptionQueue.sol";
import {NadoAccount} from "./nado/NadoAccount.sol";
import {Account, NadoLib} from "./nado/NadoLib.sol";

/// @notice One trader's vault. Holds a Nado subaccount and issues shares of it.
///
/// Accounting: NAV = Nado equity + own cash + receivables. Own cash is the USDT0 balance minus `_reserved`
/// (deposits waiting for their epoch and assets already owed to accounts). Receivables are a deposit on its
/// way to Nado and the withdrawal fees that redeemers still have to give back: without the latter the price
/// would dip until they are paid, and they would bear a part of their fee twice.
///
/// Redemptions are priced only against cash that is already here. `settle` pays what it can and
/// queues a Nado withdrawal for the rest; those shares stay outstanding and are priced by a later
/// settle, once the money has landed. The vault therefore never has a debt it might fail to pay, and
/// a withdrawal can be lost, repeated or late without anybody being paid twice.
contract TraderVault is ERC20, NadoAccount, ReentrancyGuardTransient, ITraderVault {
    using SafeERC20 for IERC20;
    using Math for uint256;
    using VaultProfile for VaultProfile.Data;
    using RedemptionQueue for RedemptionQueue.Queue;

    struct DepositRequest {
        uint64 epoch;
        uint192 assets;
    }

    struct EpochDeposits {
        uint256 assets;
        uint256 shares;
        bool settled;
    }

    uint256 public constant EPOCH_DURATION = 30 minutes;
    /// @notice Requests made in the last part of an epoch, or later, go to the next one.
    uint256 public constant REQUEST_CUTOFF = 15 minutes;
    /// @notice How long after the end of an epoch only a keeper can settle it.
    uint256 public constant PUBLIC_SETTLE_DELAY = 6 hours;
    /// @notice A locked request can be cancelled again if its epoch is this overdue.
    uint256 private constant CANCEL_UNLOCK_DELAY = 1 days;
    /// @notice Price-triggered actions need Nado state at most this old.
    uint256 private constant MAX_STALENESS = 1 hours;
    /// @notice Nado state this old means Nado has stopped: the vault closes and settles at the last state.
    uint256 private constant HALT_DELAY = 3 days;
    /// @notice After this wait a redemption may use all free margin, whatever the leverage left behind.
    uint256 private constant MARGIN_GRACE = 3 days;
    /// @notice After this wait the guardian may link an emergency signer.
    uint256 public constant EMERGENCY_DELAY = 7 days;
    uint256 private constant SMALL_EXIT_DELAY = 1 days;
    uint256 private constant RETRY_INTERVAL = 1 hours;
    /// @notice One guardian or keeper intervention per vault in this time: each occupies Nado's queue,
    /// which holds up `settle`, so without a limit they could block exits.
    uint256 public constant OPERATOR_INTERVAL = 1 days;

    uint256 public constant MIN_DEPOSIT = 10e6;
    /// @dev Smallest transfer to or from Nado worth making (Nado's own minimum deposit is $5)
    uint256 private constant MIN_MOVE = 10e6;
    /// @dev Cash kept for slow-mode fees: topped up to the first, never spent on redemptions below the second
    uint256 private constant FEE_RESERVE = 12e6;
    uint256 private constant MIN_CASH = 10e6;
    /// @dev Equity not worth a withdrawal fee when closing; Nado's fee instead if that is higher
    uint256 private constant DUST = 2e6;

    uint256 private constant BPS = 10_000;
    /// @dev Virtual shares: 1e12 shares against 1 asset unit, so 1 USDT0 starts as 1e18 shares and
    /// moving the price by donation costs the donor about 1e12 times what it can take.
    uint256 private constant VIRTUAL_SHARES = 1e12;
    uint256 private constant PRICE_SCALE = 1e36;
    uint256 private constant INITIAL_PRICE = 1e24;

    IVaultFactory public immutable factory;
    IPlatformAdmin public immutable admin;
    ILevelManager public immutable levelManager;

    VaultProfile.Data private _profile;
    Status public status;

    uint64 private _epoch;
    uint64 private _epochStart;
    uint64 private _lastWithdrawAt;
    /// @dev 1 + index of LinkSigner(0) in Nado's queue
    uint64 private _unlinkTx;
    /// @dev Last intervention by a keeper or guardian on stray money, and by the guardian on the signer
    uint64 private _lastOperatorAt;
    uint64 private _lastGuardianAt;
    /// @notice An emergency signer was linked at some point. Never reset: removal can be repeated.
    bool public emergencyLinked;
    uint256 public highWaterMark;

    /// @dev Cash that is not the vault's: `_pendingDeposits` plus everything owed to accounts
    uint256 private _reserved;
    uint256 private _pendingDeposits;
    RedemptionQueue.Queue private _redemptions;

    mapping(address => DepositRequest) private _deposits;
    mapping(uint256 => EpochDeposits) private _epochDeposits;
    mapping(address => uint256) private _credit;
    mapping(address => AutoExit) private _autoExits;

    event DepositsPausedChanged(address indexed by, bool paused);
    event EmergencySignerLinked(address indexed signer);
    event EmergencySignerRemoved();
    event SubaccountRecovery(bytes12 name, uint256 assets);
    event TokenRedeposited(uint32 indexed productId, uint256 amount);

    error Unauthorized();
    error WrongStatus();
    error InFlight();
    error NotReady();
    error StalePrice();
    error DepositsPaused();
    error NotAllowed();
    error DepositTooSmall();
    error CapExceeded();
    error TraderShareTooLow();
    error ZeroAmount();
    error NothingPending();
    error RequestLocked();
    error BadAutoExit();
    error NotTriggered();
    error NothingToWithdraw();
    error NotOverdue();

    modifier onlyTrader() {
        if (msg.sender != trader()) revert Unauthorized();
        _;
    }

    modifier onlyOperator() {
        if (!admin.isKeeper(msg.sender)) _requireGuardian();
        _;
    }

    /// @dev Deployed once by the factory; `status` of the implementation is meaningless and unused.
    constructor(
        IPlatformAdmin admin_,
        ILevelManager levelManager_,
        INadoEndpoint endpoint_,
        INadoClearinghouse clearinghouse_
    ) ERC20("", "") NadoAccount(endpoint_, clearinghouse_) {
        factory = IVaultFactory(msg.sender);
        admin = admin_;
        levelManager = levelManager_;
    }

    /// @dev Called by the factory in the transaction that creates the clone. The seed is already here.
    function initialize(
        IVaultFactory.CreateParams calldata p,
        address trader_,
        address tradingKey_,
        address setupKey_
    ) external {
        if (msg.sender != address(factory) || trader() != address(0)) revert Unauthorized();
        _profile.init(p, trader_, tradingKey_, clearinghouse);
        highWaterMark = INITIAL_PRICE;
        emit StatusChanged(Status.Setup);

        // The deposit registers the subaccount, which LinkSigner requires; the queue is FIFO.
        _nadoDeposit(p.seedAssets - _slowModeFee() - FEE_RESERVE);
        _nadoLinkSigner(setupKey_);
    }

    // ------------------------------------------------------------------ depositor

    function requestDeposit(uint256 assets) external nonReentrant {
        if (status != Status.Active) revert WrongStatus();
        if (_profile.pausedByTrader || _profile.pausedByGuardian) revert DepositsPaused();
        if (!isAllowed(msg.sender)) revert NotAllowed();
        if (assets < MIN_DEPOSIT) revert DepositTooSmall();
        _syncDeposit(msg.sender);

        uint256 nav_ = _liveNav();
        uint256 total = nav_ + _pendingDeposits + assets;
        if (total > levelManager.capOf(address(this))) revert CapExceeded();
        if (msg.sender != trader() && _traderValue(nav_) * BPS < total * _profile.config.minTraderShareBps) {
            revert TraderShareTooLow();
        }

        // One open request per account: adding to it moves all of it to the epoch open now, so a
        // locked request cannot be added to. Otherwise a top-up would unlock it.
        uint64 target = _requestEpoch();
        DepositRequest storage request = _deposits[msg.sender];
        _requireUnlocked(request.epoch);
        uint256 previous = request.assets;
        if (previous != 0) _epochDeposits[request.epoch].assets -= previous;
        request.epoch = target;
        request.assets = uint192(previous + assets);
        _epochDeposits[target].assets += previous + assets;
        _pendingDeposits += assets;
        _reserved += assets;
        emit DepositRequested(msg.sender, target, assets);
        quote.safeTransferFrom(msg.sender, address(this), assets);
    }

    /// @notice Once a vault is closing, unsettled deposits are refunded through `claim` instead.
    function cancelDeposit() external nonReentrant {
        _syncDeposit(msg.sender);
        DepositRequest memory request = _deposits[msg.sender];
        if (request.assets == 0) revert NothingPending();
        _requireUnlocked(request.epoch);
        delete _deposits[msg.sender];
        _epochDeposits[request.epoch].assets -= request.assets;
        _pendingDeposits -= request.assets;
        _reserved -= request.assets;
        emit DepositCancelled(msg.sender, request.epoch, request.assets);
        quote.safeTransfer(msg.sender, request.assets);
    }

    function requestRedeem(uint256 shares) external nonReentrant {
        _syncDeposit(msg.sender);
        _requestRedeem(msg.sender, shares);
    }

    function cancelRedeem() external nonReentrant {
        _syncRedeems(msg.sender);
        uint64 epoch = _redemptions.open[msg.sender].epoch;
        if (_redemptions.open[msg.sender].shares == 0) revert NothingPending();
        _requireUnlocked(epoch);
        uint256 shares = _redemptions.cancel(msg.sender);
        emit RedeemCancelled(msg.sender, epoch, shares);
        _transfer(address(this), msg.sender, shares);
    }

    function claim(address account) external nonReentrant returns (uint256 shares, uint256 assets) {
        shares = _syncDeposit(account);
        _syncRedeems(account);
        assets = _credit[account];
        if (assets != 0) {
            _credit[account] = 0;
            _reserved -= assets;
            quote.safeTransfer(account, assets);
        }
        emit Claimed(account, shares, assets);
    }

    /// @notice Zero switches a side off. When triggered, the whole balance is queued for redemption.
    function setAutoExit(uint256 stopLossPrice, uint256 takeProfitPrice) external {
        if (stopLossPrice != 0 && takeProfitPrice != 0 && stopLossPrice >= takeProfitPrice) revert BadAutoExit();
        _autoExits[msg.sender] = AutoExit(stopLossPrice, takeProfitPrice);
        emit AutoExitSet(msg.sender, stopLossPrice, takeProfitPrice);
    }

    function triggerAutoExit(address account) external nonReentrant {
        AutoExit memory exit = _autoExits[account];
        _requireFresh();
        uint256 price = _price(_liveNav(), totalSupply());
        bool stop = exit.stopLossPrice != 0 && price <= exit.stopLossPrice;
        bool take = exit.takeProfitPrice != 0 && price >= exit.takeProfitPrice;
        if (!stop && !take) revert NotTriggered();
        delete _autoExits[account];
        emit AutoExitSet(account, 0, 0);
        _syncDeposit(account);
        _requestRedeem(account, balanceOf(account));
    }

    function _requestRedeem(address account, uint256 shares) private {
        if (shares == 0) revert ZeroAmount();
        if (status == Status.Setup) revert WrongStatus();
        _syncRedeems(account);

        if (status == Status.Closed) {
            uint256 assets = _toAssetValue(shares, _cash(), totalSupply());
            _burn(account, shares);
            _credit[account] += assets;
            _reserved += assets;
            emit RedeemRequested(account, _epoch, shares);
            emit RedemptionQueue.RedemptionPaid(_epoch, shares, assets, 0);
            return;
        }

        // An open request keeps its epoch, however late that epoch is settled: a fee raise waits for exits
        // by epoch, and `triggerAutoExit` lets anyone add to somebody else's.
        uint64 target = _requestEpoch();
        uint64 open = _redemptions.open[account].epoch;
        if (open != 0 && open != target) revert RequestLocked();
        _transfer(account, address(this), shares);
        _redemptions.add(account, target, shares);
        emit RedeemRequested(account, target, shares);
    }

    // ------------------------------------------------------------------ trader

    function tightenRisk(uint32 maxLeverageX100, bool allMarkets, uint32[] calldata products) external onlyTrader {
        _profile.tightenRisk(maxLeverageX100, allMarkets, products, clearinghouse);
    }

    function lowerPerformanceFee(uint16 newFeeBps) external onlyTrader {
        _profile.lowerFee(levelManager, newFeeBps);
    }

    /// @notice Trader and guardian each have their own switch; deposits need both to be off.
    function setDepositsPaused(bool paused) external {
        bool isTrader = msg.sender == trader();
        bool isGuardian = _isGuardian();
        if (!isTrader && !isGuardian) revert Unauthorized();
        if (isTrader) _profile.pausedByTrader = paused;
        if (isGuardian) _profile.pausedByGuardian = paused;
        emit DepositsPausedChanged(msg.sender, paused);
    }

    function setAllowed(address[] calldata accounts, bool allowed) external onlyTrader {
        _profile.setAllowed(accounts, allowed);
    }

    function setMetadataURI(string calldata uri) external onlyTrader {
        _profile.setMetadataURI(uri);
    }

    function closeVault() external onlyTrader nonReentrant {
        if (status == Status.Setup) {
            // Setup never finished: the seed becomes the trader's shares and leaves the usual way.
            if (_unlinkTx == 0 && _cash() >= _slowModeFee()) _unlink();
            _start(Status.Closing);
        } else if (status == Status.Active) {
            _setStatus(Status.Closing);
        } else {
            revert WrongStatus();
        }
    }

    // ------------------------------------------------------------------ lifecycle

    /// @notice Removes the setup key once the trading key is registered. A keeper may repeat it.
    function finishSetup() external nonReentrant {
        if (status != Status.Setup) revert WrongStatus();
        if (_isQueued(_lastTx)) revert InFlight();
        if (_unlinkTx != 0 && !admin.isKeeper(msg.sender)) revert NotReady();
        if (!endpoint.isOrderSigner(_sub(), _profile.config.tradingKey)) revert NotReady();
        _takeFee();
        _unlink();
    }

    /// @notice Opens the vault to depositors.
    /// @dev Nado has no onchain getter for the linked signer (Endpoint.getLinkedSigner does not exist).
    /// The proof used instead: our LinkSigner(0) has left the FIFO queue, and executing it can only
    /// fail for an unregistered subaccount, which is ruled out here. With the signer at zero nobody
    /// can sign a new link, because the account's owner is this contract.
    function activate() external nonReentrant {
        if (status != Status.Setup) revert WrongStatus();
        if (_isQueued(_lastTx)) revert InFlight();
        bytes32 sub = _sub();
        if (_unlinkTx == 0 || endpoint.getSubaccountId(sub) == 0 || !endpoint.isOrderSigner(sub, _profile.config.tradingKey)) {
            revert NotReady();
        }
        if (_start(Status.Active) == 0) revert NotReady();
    }

    /// @notice Prices the current epoch from Nado state, pays redemptions, mints deposits and moves
    /// the difference to or from Nado.
    function settle() external nonReentrant {
        if (status != Status.Active && status != Status.Closing) revert WrongStatus();
        uint256 end = _epochStart + EPOCH_DURATION;
        uint256 opensAt = admin.isKeeper(msg.sender) ? end : end + PUBLIC_SETTLE_DELAY;
        if (block.timestamp < opensAt) revert NotReady();
        if (_isQueued(_lastTx)) revert InFlight();

        // Requests of this epoch were final at the cutoff, 15 minutes before `end`. Nado's clock must
        // have reached `end`, and its prices trail its clock by up to about 7 minutes (measured), so
        // nobody can request against a price that is already known.
        bool halted = _isHalted();
        if (!halted && endpoint.getTime() < end) revert StalePrice();

        Account memory a = _readAccount();
        uint256 cash = _cash();
        uint256 supply = totalSupply();
        if (status == Status.Active && (halted || _isBreached(_price(_withReceivables(a.equity + cash), supply)))) {
            _setStatus(Status.Closing);
        }
        bool closing = status == Status.Closing;
        uint256 fee = _slowModeFee();
        // Never above MIN_CASH, which closing sets free: a passing or wrong fee must not write off more.
        bool last = closing && a.flat && a.initial <= Math.min(Math.max(DUST, fee), MIN_CASH);
        if (last) a.equity = 0; // not worth the fee to withdraw, so not paid out either

        uint256 nav_ = _withReceivables(a.equity + cash);
        uint256 feeShares = halted ? 0 : _chargeFee(nav_, supply);
        supply += feeShares;
        uint64 epoch = _epoch;
        emit EpochSettled(epoch, nav_, _price(nav_, supply), feeShares);

        if (!closing) cash += _settleDeposits(epoch, nav_, supply);
        _redemptions.mature(epoch);
        if (last) _redemptions.mature(epoch + 1);
        _epoch = last ? epoch + 2 : epoch + 1;
        _epochStart = uint64(block.timestamp);

        // Underwater with positions still open: wait. Paying now would fix a near-zero price for good.
        if (a.equity != 0 || a.flat) {
            // Before closing, a raised fee frees nothing: the first to leave would get cash for equity that is lost later.
            uint256 keep = last || (a.flat && a.initial <= DUST) ? 0 : MIN_CASH;
            (uint256 burned, uint256 spent) =
                _redemptions.pay(cash > keep ? cash - keep : 0, nav_ + 1, supply + VIRTUAL_SHARES);
            _reserved += spent;
            cash -= spent;
            _burn(address(this), burned);
        }
        // After charging and paying: a raise neither touches past profit nor earlier redemptions.
        if (!closing) _profile.raiseFee(_redemptions, levelManager, epoch, end - REQUEST_CUTOFF);

        if (last && _redemptions.queuedShares == 0) {
            _setStatus(Status.Closed);
        } else if (closing || _redemptions.queuedShares != 0) {
            if (cash >= fee) _withdraw(a, cash, nav_, supply, fee);
        } else if (cash >= FEE_RESERVE + MIN_MOVE) {
            _nadoDeposit(cash - FEE_RESERVE);
        }
    }

    /// @notice Asks Nado again for money that redemptions still need, or that arrived after closing.
    /// @dev If the vault has no cash left for Nado's fee, the caller pays it, so exits never depend on it.
    function retryWithdrawal() external nonReentrant {
        if (status == Status.Setup) revert WrongStatus();
        if (_isQueued(_lastTx)) revert InFlight();
        if (block.timestamp < _lastWithdrawAt + RETRY_INTERVAL) revert NotReady();
        if (!_isHalted()) _requireFresh();
        Account memory a = _readAccount();
        uint256 cash = _cash();
        if (!_withdraw(a, cash, _withReceivables(a.equity + cash), totalSupply(), _slowModeFee())) revert NothingToWithdraw();
    }

    function triggerDrawdownStop() external nonReentrant {
        if (status != Status.Active) revert WrongStatus();
        _requireFresh();
        if (!_isBreached(_price(_liveNav(), totalSupply()))) revert NotTriggered();
        _setStatus(Status.Closing);
    }

    // ------------------------------------------------------------------ guardian and keeper

    /// @notice Last resort when a redemption is overdue: `signer` may close positions on Nado.
    /// The vault starts closing, for good.
    /// @dev TRUST: from here the guardian has full economic control of the vault. Nado sends the
    /// signer's withdrawals only to this contract, but the signer can trade at any price against an
    /// accomplice, or move quote to a sibling subaccount that the NAV cannot see, so that `settle` pays
    /// redeemers too little. No onchain check can tell that from an honest loss.
    function linkEmergencySigner(address signer) external nonReentrant {
        _requireGuardian();
        if (signer == address(0)) revert NotAllowed();
        if (status != Status.Active && status != Status.Closing) revert WrongStatus();
        // Without positions there is nothing a signer could do that `retryWithdrawal` cannot.
        if (!_isOverdue(EMERGENCY_DELAY) || _readAccount().flat) revert NotOverdue();
        _lastGuardianAt = _turn(_lastGuardianAt);
        _takeFee();
        emergencyLinked = true;
        if (status == Status.Active) _setStatus(Status.Closing);
        _nadoLinkSigner(signer);
        emit EmergencySignerLinked(signer);
    }

    function removeEmergencySigner() external nonReentrant {
        _requireGuardian();
        if (!emergencyLinked) revert WrongStatus();
        _lastGuardianAt = _turn(_lastGuardianAt);
        _takeFee();
        _nadoLinkSigner(address(0));
        emit EmergencySignerRemoved();
    }

    /// @notice Brings quote back from another subaccount of this vault, where the NAV cannot see it.
    function recoverSubaccount(bytes12 name_, uint256 assets) external onlyOperator nonReentrant {
        bytes32 sub = _subNamed(name_);
        if (name_ == SUBACCOUNT_NAME || assets < MIN_MOVE) revert NotAllowed();
        if (NadoLib.quoteBalance(_nado(), sub) < assets) revert NothingToWithdraw();
        _lastOperatorAt = _turn(_lastOperatorAt);
        _takeFee();
        _nadoWithdraw(sub, assets);
        emit SubaccountRecovery(name_, assets);
    }

    /// @notice Returns a non-quote token that ended up in the vault to its trading account.
    function redepositToken(uint32 productId) external onlyOperator nonReentrant {
        _lastOperatorAt = _turn(_lastOperatorAt);
        uint256 amount;
        (_lastTx, amount) = NadoLib.depositToken(_nado(), productId);
        emit TokenRedeposited(productId, amount);
    }

    // ------------------------------------------------------------------ settlement internals

    /// @dev Mints the first shares, for the seed, at the initial price.
    function _start(Status to) private returns (uint256 nav_) {
        nav_ = _liveNav();
        _epoch = 1;
        _epochStart = uint64(block.timestamp);
        _setStatus(to);
        _mint(trader(), nav_ * VIRTUAL_SHARES);
    }

    function _unlink() private {
        _nadoLinkSigner(address(0));
        _unlinkTx = _lastTx;
    }

    /// @dev Fee on the price gain above the high-water mark only, taken as new shares.
    function _chargeFee(uint256 nav_, uint256 supply) private returns (uint256 feeShares) {
        uint256 price = _price(nav_, supply);
        if (price <= highWaterMark) return 0;
        uint256 profit = Math.min((price - highWaterMark).mulDiv(supply, PRICE_SCALE), nav_);
        uint256 feeAssets = profit * _profile.config.performanceFeeBps / BPS;
        feeShares = feeAssets.mulDiv(supply + VIRTUAL_SHARES, nav_ + 1 - feeAssets);
        if (feeShares != 0) {
            uint256 platformShares = feeShares * factory.platformFeeBps() / BPS;
            if (platformShares != 0) _mint(admin.treasury(), platformShares);
            _mint(trader(), feeShares - platformShares);
        }
        highWaterMark = Math.max(highWaterMark, _price(nav_, supply + feeShares));
    }

    function _settleDeposits(uint256 epoch, uint256 nav_, uint256 supply) private returns (uint256 assets) {
        EpochDeposits storage deposits = _epochDeposits[epoch];
        assets = deposits.assets;
        if (assets == 0) return 0;
        uint256 shares = assets.mulDiv(supply + VIRTUAL_SHARES, nav_ + 1);
        deposits.shares = shares;
        deposits.settled = true;
        _pendingDeposits -= assets;
        _reserved -= assets;
        _mint(address(this), shares);
    }

    /// @dev Queues one Nado withdrawal if it is needed, possible and worth the fee. Whoever waits first owes the
    /// vault that fee, unless the caller pays it because `cash` is less.
    function _withdraw(Account memory a, uint256 cash, uint256 nav_, uint256 supply, uint256 fee) private returns (bool) {
        uint256 want;
        uint256 limit = a.flat ? a.initial : a.initial * 9 / 10; // a price move must not void it
        if (status == Status.Closed || (status == Status.Closing && a.flat)) {
            want = a.initial;
            if (want <= DUST) return false;
        } else {
            uint256 owed = _toAssetValue(_redemptions.queuedShares, nav_, supply);
            uint256 available = cash > MIN_CASH ? cash - MIN_CASH : 0;
            if (owed <= available) return false;
            // 1% on top absorbs price moves until the money lands
            want = (owed - available) * 101 / 100;
            if (cash < FEE_RESERVE) want += FEE_RESERVE - cash;
            if (want < MIN_MOVE && !_isOverdue(SMALL_EXIT_DELAY)) return false;
            if (!a.flat && !_isOverdue(MARGIN_GRACE)) {
                // Leave the remaining holders within the vault's own leverage limit.
                limit = NadoLib.withdrawable(_nado(), _sub(), a, _profile.config.maxLeverageX100);
            }
        }
        uint256 amount = Math.min(want, limit);
        if (amount <= fee || (amount < want && amount < MIN_MOVE)) return false;

        uint256 epoch = _redemptions.chargeHead(_takeFee() ? 0 : fee, _epoch);
        _lastWithdrawAt = uint64(block.timestamp);
        _nadoWithdraw(_sub(), amount);
        emit WithdrawalSubmitted(epoch, amount);
        return true;
    }

    // ------------------------------------------------------------------ account internals

    /// @dev Delivers shares of a settled deposit, or turns an unsettled one into a refund if closing.
    function _syncDeposit(address account) private returns (uint256 shares) {
        DepositRequest memory request = _deposits[account];
        if (request.assets == 0) return 0;
        EpochDeposits storage deposits = _epochDeposits[request.epoch];
        if (deposits.settled) {
            shares = uint256(request.assets).mulDiv(deposits.shares, deposits.assets);
            delete _deposits[account];
            _transfer(address(this), account, shares);
        } else if (_isWindingDown()) {
            delete _deposits[account];
            deposits.assets -= request.assets;
            _pendingDeposits -= request.assets;
            _credit[account] += request.assets; // stays inside _reserved
        }
    }

    /// @dev Books everything paid so far to `account`. The money is already in `_reserved`.
    function _syncRedeems(address account) private {
        uint256 credit = _redemptions.collect(account, _epoch);
        if (credit != 0) _credit[account] += credit;
    }

    function _requestEpoch() private returns (uint64) {
        uint64 epoch = _epoch;
        if (block.timestamp < _epochStart + EPOCH_DURATION - REQUEST_CUTOFF) return epoch;
        // Nobody is waiting: start a fresh epoch instead of making the first request wait for two.
        if (_redemptions.openShares == 0 && _redemptions.queuedShares == 0 && _pendingDeposits == 0) {
            _epochStart = uint64(block.timestamp);
            return epoch;
        }
        return epoch + 1;
    }

    /// @dev Epoch 0 means no request. Between the cutoff and the settlement a request is final.
    function _requireUnlocked(uint64 requestEpoch) private view {
        uint256 end = _epochStart + EPOCH_DURATION;
        if (
            requestEpoch == _epoch && block.timestamp >= end - REQUEST_CUTOFF
                && block.timestamp < end + CANCEL_UNLOCK_DELAY
        ) revert RequestLocked();
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (
            from == trader() && to != address(0) && status == Status.Active
                && balanceOf(from) * BPS < totalSupply() * _profile.config.minTraderShareBps
        ) revert TraderShareTooLow();
    }

    // ------------------------------------------------------------------ helpers

    function _setStatus(Status to) private {
        status = to;
        emit StatusChanged(to);
    }

    function _isWindingDown() private view returns (bool) {
        return status == Status.Closing || status == Status.Closed;
    }

    /// @dev The oldest matured redemption is still not fully paid after `delay`.
    function _isOverdue(uint256 delay) private view returns (bool) {
        (,, uint256 maturedAt) = _redemptions.oldest();
        return maturedAt != 0 && block.timestamp >= maturedAt + delay;
    }

    function _isHalted() private view returns (bool) {
        return block.timestamp >= endpoint.getTime() + HALT_DELAY;
    }

    function _requireFresh() private view {
        if (block.timestamp > endpoint.getTime() + MAX_STALENESS) revert StalePrice();
    }

    function _isGuardian() private view returns (bool) {
        return msg.sender == admin.guardian();
    }

    function _requireGuardian() private view {
        if (!_isGuardian()) revert Unauthorized();
    }

    /// @dev Counted apart for guardian and operators, or a hostile keeper could use up the guardian's turn.
    function _turn(uint64 last) private view returns (uint64) {
        if (block.timestamp < last + OPERATOR_INTERVAL) revert NotReady();
        return uint64(block.timestamp);
    }

    /// @dev Nado's fee comes from the vault's cash, or from the caller when the vault has none.
    function _takeFee() private returns (bool fromCaller) {
        uint256 fee = _slowModeFee();
        fromCaller = _cash() < fee;
        if (fromCaller) quote.safeTransferFrom(msg.sender, address(this), fee);
    }

    function _isBreached(uint256 price) private view returns (bool) {
        return price * BPS <= highWaterMark * (BPS - _profile.config.maxDrawdownBps);
    }

    function _cash() private view returns (uint256) {
        return quote.balanceOf(address(this)) - _reserved;
    }

    /// @dev Equity left on Nado after closing is not counted: it cannot be paid until it is withdrawn.
    function _liveNav() private returns (uint256) {
        return status == Status.Closed ? _cash() : _withReceivables(_readAccount().equity + _cash());
    }

    function _withReceivables(uint256 balances) private view returns (uint256) {
        return balances + receivable(balances);
    }

    function _price(uint256 nav_, uint256 supply) private pure returns (uint256) {
        return (nav_ + 1).mulDiv(PRICE_SCALE, supply + VIRTUAL_SHARES);
    }

    function _toAssetValue(uint256 shares, uint256 nav_, uint256 supply) private pure returns (uint256) {
        return shares.mulDiv(nav_ + 1, supply + VIRTUAL_SHARES);
    }

    function _traderValue(uint256 nav_) private view returns (uint256) {
        return _toAssetValue(balanceOf(trader()), nav_, totalSupply());
    }

    // ------------------------------------------------------------------ views

    function name() public view override returns (string memory) {
        return _profile.config.name;
    }

    function symbol() public view override returns (string memory) {
        return _profile.config.symbol;
    }

    function trader() public view returns (address) {
        return _profile.config.trader;
    }

    function config() external view returns (Config memory c) {
        c = _profile.config;
        c.depositsPaused = _profile.pausedByTrader || _profile.pausedByGuardian;
    }

    function allowedProducts() external view returns (uint32[] memory) {
        return _profile.markets(clearinghouse);
    }

    function subaccount() external view returns (bytes32) {
        return _sub();
    }

    function nav() public view returns (uint256) {
        return status == Status.Closed ? _cash() : _withReceivables(NadoLib.equityView(_nado(), _sub()) + _cash());
    }

    function sharePrice() external view returns (uint256) {
        return _price(nav(), totalSupply());
    }

    /// @notice `remaining` is what outside depositors can add now: the level cap or the trader's
    /// minimum share, whichever binds first. The trader is bound by the cap only.
    function capacity() external view returns (uint256 cap, uint256 remaining) {
        cap = levelManager.capOf(address(this));
        if (status != Status.Active || _profile.pausedByTrader || _profile.pausedByGuardian) return (cap, 0);
        uint256 nav_ = nav();
        uint256 used = nav_ + _pendingDeposits;
        uint256 limit = cap;
        if (_profile.config.minTraderShareBps != 0) limit = Math.min(cap, _traderValue(nav_) * BPS / _profile.config.minTraderShareBps);
        remaining = limit > used ? limit - used : 0;
    }

    /// @notice The epoch priced by the next `settle`. Late requests join the one after it.
    function currentEpoch() external view returns (uint256) {
        return _epoch;
    }

    /// @notice When the current epoch stops taking requests, ends, and becomes settleable by anyone.
    function epochTimes() external view returns (uint256 cutoff, uint256 end, uint256 publicFrom) {
        end = _epochStart + EPOCH_DURATION;
        return (end - REQUEST_CUTOFF, end, end + PUBLIC_SETTLE_DELAY);
    }

    function pendingDeposit(address account) external view returns (uint256) {
        DepositRequest memory request = _deposits[account];
        return _epochDeposits[request.epoch].settled || _isWindingDown() ? 0 : request.assets;
    }

    /// @notice Shares requested and not paid yet, including the unpaid part of settled epochs.
    function pendingRedeem(address account) external view returns (uint256 shares) {
        (shares,) = _redemptions.position(account);
    }

    function claimable(address account) external view returns (uint256 shares, uint256 assets) {
        assets = _credit[account];
        DepositRequest memory request = _deposits[account];
        if (request.assets != 0) {
            EpochDeposits memory deposits = _epochDeposits[request.epoch];
            if (deposits.settled) shares = uint256(request.assets).mulDiv(deposits.shares, deposits.assets);
            else if (_isWindingDown()) assets += request.assets;
        }
        (, uint256 due) = _redemptions.position(account);
        assets += due;
    }

    function autoExit(address account) external view returns (AutoExit memory) {
        return _autoExits[account];
    }

    function isAllowed(address account) public view returns (bool) {
        return !_profile.config.isPrivate || account == trader() || _profile.allowed[account];
    }

    function totalPending() external view returns (uint256 depositAssets, uint256 redeemShares) {
        return (_pendingDeposits, _redemptions.openShares + _redemptions.queuedShares);
    }

    /// @notice Requests in the epoch the next `settle` prices. Final from the cutoff on, unlike the rest
    /// of `totalPending`, which can still be cancelled.
    function epochPending() external view returns (uint256 depositAssets, uint256 redeemShares) {
        uint256 epoch = _epoch;
        return (_epochDeposits[epoch].assets, _redemptions.batches[epoch].shares);
    }

    function nadoInFlight() external view returns (bool) {
        return _isQueued(_lastTx);
    }

    /// @notice Part of `nav()` that is in no balance: a deposit on its way to Nado, and the withdrawal fees that
    /// waiting redeemers will give back.
    /// @param balances Nado equity plus own cash. Prices the waiting shares, whose fees are capped at a tenth of them.
    function receivable(uint256 balances) public view returns (uint256) {
        return _depositInFlight() + _redemptions.feesOwed(balances + 1, totalSupply() + VIRTUAL_SHARES);
    }

    /// @notice Oldest redemption batch not fully paid; `maturedAt` is 0 if there is none.
    function oldestRedemption() external view returns (uint256 epoch, uint256 unpaidShares, uint256 maturedAt) {
        return _redemptions.oldest();
    }

    /// @notice USDT0 in this contract that belongs to accounts, not to the vault.
    function reservedAssets() external view returns (uint256) {
        return _reserved;
    }
}
