// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {IClubOracle} from "./interfaces/IClubora.sol";

/// @title ClubOracle (B§7). Non-upgradeable.
/// @notice Form Prices posted on change by oracle-pusher-ely. Every post carries signatures
///         from both signer keys and a resultId that is strictly increasing per club.
///         HOLD (B§3, B§7) is set with the same two-key rule (SPEC_NOTES N-038).
contract ClubOracle is IClubOracle {
    address public immutable signerA;
    address public immutable signerB;

    struct Price {
        uint256 px; // formPrice1e8
        uint64 updatedAt;
        uint64 resultId;
        bool held;
        uint64 holdNonce;
    }

    mapping(bytes32 => Price) internal prices;

    event Posted(bytes32 indexed clubId, uint256 formPrice1e8, uint64 resultId);
    event Hold(bytes32 indexed clubId, bool held, uint64 nonce);

    error BadSignature();
    error NotMonotonic();
    error ZeroPrice();

    constructor(address _signerA, address _signerB) {
        require(_signerA != address(0) && _signerB != address(0) && _signerA != _signerB, "signers");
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

    function _check(bytes32 digest, bytes calldata sigA, bytes calldata sigB) internal view {
        (address a, ECDSA.RecoverError ea,) = ECDSA.tryRecover(digest, sigA);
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

    /// @inheritdoc IClubOracle
    function priceOf(bytes32 clubId) external view returns (uint256 px, uint64 updatedAt, bool held) {
        Price storage p = prices[clubId];
        return (p.px, p.updatedAt, p.held);
    }

    function lastResultId(bytes32 clubId) external view returns (uint64) {
        return prices[clubId].resultId;
    }

    function holdNonce(bytes32 clubId) external view returns (uint64) {
        return prices[clubId].holdNonce;
    }
}
