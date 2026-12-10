// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

interface IStaked {
    function staked(address user) external view returns (uint256);
}

/// @title FanLeagues (O "Fan leagues": stakers can create private leagues with friends, ranked by
///        season PnL). Membership is on chain; the ranking is computed off chain from indexed
///        season PnL. Joining needs the invite code the creator shares (N-076). Non-upgradeable.
contract FanLeagues {
    IStaked public immutable staking;

    struct League {
        address creator;
        string name;
        bytes32 season;
        bytes32 inviteHash; // keccak256(abi.encode(leagueId, code))
        uint32 members;
    }
    League[] public leagues;
    mapping(uint256 => mapping(address => bool)) public isMember;

    event LeagueCreated(uint256 indexed id, address indexed creator, string name, bytes32 season);
    event Joined(uint256 indexed id, address indexed member);
    event Left(uint256 indexed id, address indexed member);

    constructor(address _staking) {
        staking = IStaked(_staking);
    }

    function create(string calldata name, bytes32 season, bytes32 inviteHash) external returns (uint256 id) {
        require(staking.staked(msg.sender) > 0, "stakers only");
        require(bytes(name).length > 0 && bytes(name).length <= 64, "name");
        id = leagues.length;
        leagues.push(League(msg.sender, name, season, inviteHash, 1));
        isMember[id][msg.sender] = true;
        emit LeagueCreated(id, msg.sender, name, season);
        emit Joined(id, msg.sender);
    }

    function join(uint256 id, bytes32 code) external {
        League storage l = leagues[id];
        require(keccak256(abi.encode(id, code)) == l.inviteHash, "invite");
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
