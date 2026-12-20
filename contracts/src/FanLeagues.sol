// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

interface IStaked {
    function staked(address user) external view returns (uint256);
}

/// @title FanLeagues (O "Fan leagues": stakers can create private leagues with friends, ranked by
///        season PnL). Membership is on chain; the ranking is computed off chain from indexed
///        season PnL. Non-upgradeable.
/// @dev   Invites (SPEC_NOTES N-096, replaces the invite code of N-076): the creator makes a
///        one-off invite key and shares it with friends. A friend joins with a signature from that
///        key over the league and their own address, so what a join puts on chain cannot be
///        reused by anyone watching. The creator can rotate the invite key.
contract FanLeagues {
    IStaked public immutable staking;

    struct League {
        address creator;
        string name;
        bytes32 season;
        address inviteSigner; // public address of the invite key
        uint32 members;
    }
    League[] public leagues;
    mapping(uint256 => mapping(address => bool)) public isMember;

    event LeagueCreated(uint256 indexed id, address indexed creator, string name, bytes32 season);
    event Joined(uint256 indexed id, address indexed member);
    event Left(uint256 indexed id, address indexed member);
    event InviteRotated(uint256 indexed id);

    constructor(address _staking) {
        staking = IStaked(_staking);
    }

    function create(string calldata name, bytes32 season, address inviteSigner) external returns (uint256 id) {
        require(staking.staked(msg.sender) > 0, "stakers only");
        require(bytes(name).length > 0 && bytes(name).length <= 64, "name");
        require(inviteSigner != address(0), "invite");
        id = leagues.length;
        leagues.push(League(msg.sender, name, season, inviteSigner, 1));
        isMember[id][msg.sender] = true;
        emit LeagueCreated(id, msg.sender, name, season);
        emit Joined(id, msg.sender);
    }

    function inviteDigest(uint256 id, address member) public view returns (bytes32) {
        return MessageHashUtils.toEthSignedMessageHash(keccak256(abi.encode("CLUBORA_INVITE_V1", block.chainid, address(this), id, member)));
    }

    function rotateInvite(uint256 id, address inviteSigner) external {
        require(msg.sender == leagues[id].creator, "creator");
        require(inviteSigner != address(0), "invite");
        leagues[id].inviteSigner = inviteSigner;
        emit InviteRotated(id);
    }

    function join(uint256 id, bytes calldata inviteSig) external {
        League storage l = leagues[id];
        // slither-disable-next-line unused-return -- unneeded return value, reviewed (SECURITY.md, Slither triage)
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(inviteDigest(id, msg.sender), inviteSig);
        require(err == ECDSA.RecoverError.NoError && signer == l.inviteSigner, "invite");
        require(!isMember[id][msg.sender], "member");
        isMember[id][msg.sender] = true;
        l.members++;
        emit Joined(id, msg.sender);
    }

    function leave(uint256 id) external {
        require(isMember[id][msg.sender], "not member");
        isMember[id][msg.sender] = false;
        leagues[id].members--;
        emit Left(id, msg.sender);
    }

    function leagueCount() external view returns (uint256) {
        return leagues.length;
    }
}
