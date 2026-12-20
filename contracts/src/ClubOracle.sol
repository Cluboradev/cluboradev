// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {IClubOracle} from "./interfaces/IClubora.sol";

/// @title ClubOracle (B§7). Non-upgradeable.
/// @notice Form Prices posted on change by oracle-pusher-ely. Every post carries signatures
///         from both signer keys and a resultId that is strictly increasing per club.
///         HOLD (B§3, B§7) is set with the same two-key rule (SPEC_NOTES N-038).
///         Owner-approved changes (SPEC_NOTES N-091, N-092):
///         - a post moves a price at most 15% from the last price, and a club is posted at most
///           once per 10 minutes, so a run of posts cannot move a price far quickly;
///         - a match lock (two-key) marks a club from scheduled kickoff until its result is
///           applied and the price has converged. PerpEngine accepts no new positions on a locked
///           club and queues its closes to settle after the lock. A lock lasts at most 6 days and a
///           club stays unlocked at least 1 hour between locks, so exits are never held for long.
contract ClubOracle is IClubOracle {
    uint256 public constant MAX_MOVE_PCT = 15; // B§5 per-update clamp, now enforced on chain
    /// minimum time between two posts for one club, set at deployment (SPEC_NOTES N-105): exactly
    /// 10 minutes on mainnet (enforced by the deploy script), 30 seconds by default on test chains
    uint256 public immutable MIN_POST_INTERVAL;
    uint256 public constant MAX_POST_INTERVAL = 1 hours;
    uint256 public constant MAX_LOCK = 6 days; // longest fixture (a 5-day Test match) plus a day
    /// @notice least time between the end of one lock and the start of the next for a club; set at
    ///         deployment: exactly 1 hour on mainnet (the deploy script refuses any other value),
    ///         short on test chains (N-109)
    uint256 public immutable MIN_UNLOCKED_GAP;
    uint256 public constant MAX_UNLOCKED_GAP = 1 days;
    uint256 public constant MAX_LOCK_LEAD = 30 days;

    address public immutable signerA;
    address public immutable signerB;

    struct Price {
        uint256 px; // formPrice1e8
        uint64 updatedAt;
        uint64 resultId;
        bool held;
        uint64 holdNonce;
    }

    struct Lock {
        uint64 start; // 0 = none
        uint64 end;
        uint64 nonce;
        uint64 lastEnd; // when the last lock that took effect ended
    }

    mapping(bytes32 => Price) internal prices;
    mapping(bytes32 => Lock) internal locks;

    event Posted(bytes32 indexed clubId, uint256 formPrice1e8, uint64 resultId);
    event Hold(bytes32 indexed clubId, bool held, uint64 nonce);
    event LockSet(bytes32 indexed clubId, uint64 start, uint64 end, uint64 nonce);
    event LockReleased(bytes32 indexed clubId, uint64 nonce);

    error BadSignature();
    error NotMonotonic();
    error ZeroPrice();
    error MoveTooLarge();
    error TooSoon();
    error BadLock();

    constructor(address _signerA, address _signerB, uint256 _minPostInterval, uint256 _minUnlockedGap) {
        require(_signerA != address(0) && _signerB != address(0) && _signerA != _signerB, "signers");
        require(_minPostInterval > 0 && _minPostInterval <= MAX_POST_INTERVAL, "interval");
        MIN_POST_INTERVAL = _minPostInterval;
        require(_minUnlockedGap > 0 && _minUnlockedGap <= MAX_UNLOCKED_GAP, "gap");
        MIN_UNLOCKED_GAP = _minUnlockedGap;
        signerA = _signerA;
        signerB = _signerB;
    }

    function postDigest(bytes32 clubId, uint256 formPrice1e8, uint64 resultId) public view returns (bytes32) {
        return MessageHashUtils.toEthSignedMessageHash(
            keccak256(abi.encode("CLUBORA_POST_V1", block.chainid, address(this), clubId, formPrice1e8, resultId))
        );
    }

    function holdDigest(bytes32 clubId, bool held, uint64 nonce) public view returns (bytes32) {
        return MessageHashUtils.toEthSignedMessageHash(
            keccak256(abi.encode("CLUBORA_HOLD_V1", block.chainid, address(this), clubId, held, nonce))
        );
    }

    /// @notice start = end = 0 releases the lock
    function lockDigest(bytes32 clubId, uint64 start, uint64 end, uint64 nonce) public view returns (bytes32) {
        return MessageHashUtils.toEthSignedMessageHash(
            keccak256(abi.encode("CLUBORA_LOCK_V1", block.chainid, address(this), clubId, start, end, nonce))
        );
    }

    function _check(bytes32 digest, bytes calldata sigA, bytes calldata sigB) internal view {
        // slither-disable-next-line unused-return -- unneeded return value, reviewed (SECURITY.md, Slither triage)
        (address a, ECDSA.RecoverError ea,) = ECDSA.tryRecover(digest, sigA);
        // slither-disable-next-line unused-return -- unneeded return value, reviewed (SECURITY.md, Slither triage)
        (address b, ECDSA.RecoverError eb,) = ECDSA.tryRecover(digest, sigB);
        if (ea != ECDSA.RecoverError.NoError || eb != ECDSA.RecoverError.NoError || a != signerA || b != signerB) {
            revert BadSignature();
        }
    }

    /// @inheritdoc IClubOracle
    function post(bytes32 clubId, uint256 formPrice1e8, uint64 resultId, bytes calldata sigA, bytes calldata sigB) external {
        if (formPrice1e8 == 0) revert ZeroPrice();
        Price storage p = prices[clubId];
        if (resultId <= p.resultId) revert NotMonotonic();
        if (p.px != 0) {
            if (block.timestamp < uint256(p.updatedAt) + MIN_POST_INTERVAL) revert TooSoon();
            if (formPrice1e8 * 100 > p.px * (100 + MAX_MOVE_PCT) || formPrice1e8 * 100 < p.px * (100 - MAX_MOVE_PCT)) revert MoveTooLarge();
        }
        _check(postDigest(clubId, formPrice1e8, resultId), sigA, sigB);
        p.px = formPrice1e8;
        p.resultId = resultId;
        p.updatedAt = uint64(block.timestamp);
        emit Posted(clubId, formPrice1e8, resultId);
    }

    /// @notice Sets or lifts HOLD for a club (quorum disagreement). Nonce strictly increasing per club.
    function setHold(bytes32 clubId, bool held, uint64 nonce, bytes calldata sigA, bytes calldata sigB) external {
        Price storage p = prices[clubId];
        if (nonce <= p.holdNonce) revert NotMonotonic();
        _check(holdDigest(clubId, held, nonce), sigA, sigB);
        p.held = held;
        p.holdNonce = nonce;
        emit Hold(clubId, held, nonce);
    }

    /// @notice Sets, moves, extends or (start = end = 0) releases a club's match lock. Two-key,
    ///         nonce strictly increasing per club.
    ///         - A lock that has not started yet may be moved freely (a rescheduled kickoff).
    ///         - A lock in effect keeps its start; only its end may change, never past start + 6 days.
    ///         - A new lock starts at least 1 hour after the last lock that took effect ended.
    function setLock(bytes32 clubId, uint64 start, uint64 end, uint64 nonce, bytes calldata sigA, bytes calldata sigB) external {
        Lock storage l = locks[clubId];
        if (nonce <= l.nonce) revert NotMonotonic();
        _check(lockDigest(clubId, start, end, nonce), sigA, sigB);
        l.nonce = nonce;
        bool active = l.start != 0 && block.timestamp >= l.start && block.timestamp < l.end;
        bool expired = l.start != 0 && block.timestamp >= l.end;
        if (expired) {
            if (l.end > l.lastEnd) l.lastEnd = l.end;
            (l.start, l.end) = (0, 0);
        }
        if (start == 0 && end == 0) {
            if (active) l.lastEnd = uint64(block.timestamp);
            (l.start, l.end) = (0, 0);
            emit LockReleased(clubId, nonce);
            return;
        }
        if (active) {
            if (start != l.start) revert BadLock();
        } else {
            if (start < block.timestamp) start = uint64(block.timestamp);
            if (start > block.timestamp + MAX_LOCK_LEAD) revert BadLock();
            if (l.lastEnd != 0 && start < uint256(l.lastEnd) + MIN_UNLOCKED_GAP) revert BadLock();
        }
        if (end <= start || end <= block.timestamp || end > uint256(start) + MAX_LOCK) revert BadLock();
        (l.start, l.end) = (start, end);
        emit LockSet(clubId, start, end, nonce);
    }

    /// @inheritdoc IClubOracle
    function priceOf(bytes32 clubId) external view returns (uint256 px, uint64 updatedAt, bool held) {
        Price storage p = prices[clubId];
        return (p.px, p.updatedAt, p.held);
    }

    /// @inheritdoc IClubOracle
    function locked(bytes32 clubId) external view returns (bool) {
        Lock storage l = locks[clubId];
        return l.start != 0 && block.timestamp >= l.start && block.timestamp < l.end;
    }

    function lockOf(bytes32 clubId) external view returns (uint64 start, uint64 end, uint64 nonce, uint64 lastEnd) {
        Lock storage l = locks[clubId];
        return (l.start, l.end, l.nonce, l.lastEnd);
    }

    function lastResultId(bytes32 clubId) external view returns (uint64) {
        return prices[clubId].resultId;
    }

    function holdNonce(bytes32 clubId) external view returns (uint64) {
        return prices[clubId].holdNonce;
    }
}
