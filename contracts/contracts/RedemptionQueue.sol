// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @notice Redemption requests, grouped into one batch per epoch and paid first in, first out.
/// A batch can be paid in parts at different prices; its members share every part pro rata.
/// @dev Linked (delegatecall) only to keep the vault under the bytecode limit. The vault moves the
/// shares and the money; this library decides how much belongs to whom.
library RedemptionQueue {
    using Math for uint256;

    struct Request {
        uint64 epoch;
        uint256 shares;
        uint256 claimed;
    }

    struct Batch {
        uint256 shares;
        uint256 filled;
        uint256 paid;
        /// @dev Slow-mode fees this batch caused and has not paid yet. Only the head of the line has any.
        uint128 fees;
        uint64 maturedAt;
    }

    struct Queue {
        /// @dev Escrowed shares: requested but not matured, and matured but not filled
        uint256 openShares;
        uint256 queuedShares;
        mapping(uint256 epoch => Batch) batches;
        /// @dev One request per account that has not matured, plus older ones not fully paid
        mapping(address => Request) open;
        mapping(address => Request[]) matured;
        uint64[] order;
        uint256 head;
    }

    uint256 private constant MAX_FILLS = 32;

    event RedemptionPaid(uint256 indexed epoch, uint256 shares, uint256 assets, uint256 fees);

    /// @notice Adds to the account's open request and moves all of it to `epoch`.
    function add(Queue storage q, address account, uint64 epoch, uint256 shares) external {
        Request storage request = q.open[account];
        uint256 previous = request.shares;
        if (previous != 0) q.batches[request.epoch].shares -= previous;
        request.epoch = epoch;
        request.shares = previous + shares;
        q.batches[epoch].shares += previous + shares;
        q.openShares += shares;
    }

    function cancel(Queue storage q, address account) external returns (uint256 shares) {
        Request memory request = q.open[account];
        shares = request.shares;
        delete q.open[account];
        q.batches[request.epoch].shares -= shares;
        q.openShares -= shares;
    }

    /// @notice Closes the batch of `epoch` to changes and puts it in line.
    function mature(Queue storage q, uint64 epoch) external {
        Batch storage batch = q.batches[epoch];
        uint256 shares = batch.shares;
        if (shares == 0) return;
        batch.maturedAt = uint64(block.timestamp);
        q.order.push(epoch);
        q.openShares -= shares;
        q.queuedShares += shares;
    }

    /// @notice Pays from the head of the line with at most `available`, at numerator/denominator assets per share.
    /// The price includes the fees the head still owes (`feesOwed`), so what counts against `available` is a
    /// payment after its fees.
    /// @return burned shares paid for, @return spent assets now owed to their former holders
    function pay(Queue storage q, uint256 available, uint256 numerator, uint256 denominator)
        external
        returns (uint256 burned, uint256 spent)
    {
        uint256 head = q.head;
        uint256 length = q.order.length;
        for (uint256 n; n < MAX_FILLS && head < length; ++n) {
            uint64 epoch = q.order[head];
            Batch storage batch = q.batches[epoch];
            uint256 shares = batch.shares - batch.filled;
            uint256 assets = shares.mulDiv(numerator, denominator);
            // Redeemers cover the withdrawals they cause, up to a tenth of what they get.
            uint256 fees = Math.min(batch.fees, assets / 10);
            bool full = assets - fees <= available;
            if (!full) {
                shares = Math.min(shares, available.mulDiv(denominator, numerator));
                if (shares == 0) break;
                assets = shares.mulDiv(numerator, denominator);
                fees = Math.min(batch.fees, assets / 10);
            }
            assets -= fees;
            available -= assets;
            batch.fees -= uint128(fees);
            batch.filled += shares;
            batch.paid += assets;
            burned += shares;
            spent += assets;
            emit RedemptionPaid(epoch, shares, assets, fees);
            if (!full) break;
            ++head;
        }
        q.head = head;
        q.queuedShares -= burned;
    }

    /// @notice Charges a withdrawal fee to the oldest unpaid batch.
    function chargeHead(Queue storage q, uint256 fee, uint256 fallbackEpoch) external returns (uint256 epoch) {
        if (q.head >= q.order.length) return fallbackEpoch;
        epoch = q.order[q.head];
        q.batches[epoch].fees += uint128(fee);
    }

    /// @notice Returns what was paid to `account` since the last call and forgets finished requests.
    function collect(Queue storage q, address account, uint64 currentEpoch) external returns (uint256 credit) {
        Request[] storage list = q.matured[account];
        Request memory open = q.open[account];
        if (open.shares != 0 && open.epoch < currentEpoch) {
            list.push(open);
            delete q.open[account];
        }
        for (uint256 i = list.length; i > 0; --i) {
            Request storage request = list[i - 1];
            Batch storage batch = q.batches[request.epoch];
            uint256 due = request.shares.mulDiv(batch.paid, batch.shares);
            credit += due - request.claimed;
            if (batch.filled == batch.shares) {
                list[i - 1] = list[list.length - 1];
                list.pop();
            } else {
                request.claimed = due;
            }
        }
    }

    // --- views ---

    /// @notice Withdrawal fees the vault has paid to Nado and the head of the line will give back out of its
    /// payment: at most a tenth of it, at numerator/denominator assets per share.
    function feesOwed(Queue storage q, uint256 numerator, uint256 denominator) external view returns (uint256) {
        if (q.head >= q.order.length) return 0;
        Batch storage batch = q.batches[q.order[q.head]];
        return Math.min(batch.fees, (batch.shares - batch.filled).mulDiv(numerator, denominator) / 10);
    }

    /// @return unpaid shares still waiting, @return due assets paid but not collected
    function position(Queue storage q, address account) external view returns (uint256 unpaid, uint256 due) {
        Request[] storage list = q.matured[account];
        for (uint256 i; i <= list.length; ++i) {
            Request memory request = i == list.length ? q.open[account] : list[i];
            if (request.shares == 0) continue;
            Batch memory batch = q.batches[request.epoch];
            unpaid += request.shares - request.shares.mulDiv(batch.filled, batch.shares);
            due += request.shares.mulDiv(batch.paid, batch.shares) - request.claimed;
        }
    }

    /// @return epoch oldest batch not fully paid, @return unpaid its waiting shares, @return maturedAt 0 if none
    function oldest(Queue storage q) external view returns (uint256 epoch, uint256 unpaid, uint256 maturedAt) {
        if (q.head < q.order.length) {
            epoch = q.order[q.head];
            Batch memory batch = q.batches[epoch];
            return (epoch, batch.shares - batch.filled, batch.maturedAt);
        }
    }
}
