// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Base, MockUSDC} from "./Base.t.sol";
import {CLBRToken} from "../src/CLBRToken.sol";
import {CLBRStaking} from "../src/CLBRStaking.sol";
import {FeeRouter} from "../src/FeeRouter.sol";
import {BuybackBurn, ExactInputSingleParams} from "../src/BuybackBurn.sol";
import {PromotionVotes} from "../src/PromotionVotes.sol";
import {FanLeagues} from "../src/FanLeagues.sol";
import {PerpEngine} from "../src/PerpEngine.sol";

/// @dev Permit2 stand-in: allowance per (owner, token, spender), pulled by the router
contract MockPermit2 {
    mapping(address => mapping(address => mapping(address => uint160))) public allowance;

    function approve(address token, address spender, uint160 amount, uint48) external {
        allowance[msg.sender][token][spender] = amount;
    }

    function pull(address from, address to, uint160 amount, address token) external {
        require(allowance[from][token][msg.sender] >= amount, "permit2 allowance");
        allowance[from][token][msg.sender] -= amount;
        MockUSDC(token).transferFrom(from, to, amount);
    }
}

/// @dev Universal Router stand-in for V4_SWAP with SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE_ALL: decodes
///      exactly what BuybackBurn encodes, pays 1 CLBR per USDC unit · 1e12 back to the caller
contract MockUniversalRouter {
    MockPermit2 p2;
    CLBRToken clbr;
    address public lastCaller;
    bool public lastZeroForOne;

    constructor(MockPermit2 _p2, CLBRToken c) {
        p2 = _p2;
        clbr = c;
    }

    function execute(bytes calldata commands, bytes[] calldata inputs, uint256 deadline) external payable {
        require(deadline >= block.timestamp && commands.length == 1 && commands[0] == 0x10, "command");
        (bytes memory actions, bytes[] memory params) = abi.decode(inputs[0], (bytes, bytes[]));
        require(actions.length == 3 && uint8(actions[0]) == 0x06 && uint8(actions[1]) == 0x0c && uint8(actions[2]) == 0x0f, "actions");
        ExactInputSingleParams memory x = abi.decode(params[0], (ExactInputSingleParams));
        (address inCur, uint256 maxIn) = abi.decode(params[1], (address, uint256));
        (address outCur, uint256 minTake) = abi.decode(params[2], (address, uint256));
        require(x.poolKey.hooks == address(0) && x.poolKey.currency0 < x.poolKey.currency1, "key");
        require(outCur == address(clbr) && maxIn == x.amountIn && minTake == x.amountOutMinimum, "settle/take");
        require((x.zeroForOne ? x.poolKey.currency0 : x.poolKey.currency1) == inCur, "direction");
        p2.pull(msg.sender, address(this), x.amountIn, inCur);
        uint256 out = uint256(x.amountIn) * 1e12;
        require(out >= x.amountOutMinimum, "min");
        (lastCaller, lastZeroForOne) = (msg.sender, x.zeroForOne);
        clbr.transfer(msg.sender, out);
    }
}

contract TokenSuite is Base {
    CLBRToken clbr;
    CLBRStaking staking;
    FeeRouter router;
    MockUniversalRouter mr;
    MockPermit2 p2;
    BuybackBurn bb;
    PromotionVotes votes;
    FanLeagues leaguesC;
    address treasury = makeAddr("treasury");
    address ops = makeAddr("opsInsurance");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");

    function setUp() public override {
        super.setUp();
        clbr = new CLBRToken(treasury, 1_000_000_000e18);
        CLBRStaking.Tier[] memory t = new CLBRStaking.Tier[](2);
        t[0] = CLBRStaking.Tier(1_000e18, 1_000); // 10% cut (example tiers; real values are a deploy parameter)
        t[1] = CLBRStaking.Tier(10_000e18, 2_500);
        staking = new CLBRStaking(address(clbr), address(usdc), admin, t);
        p2 = new MockPermit2();
        mr = new MockUniversalRouter(p2, clbr);
        vm.prank(treasury);
        clbr.transfer(address(mr), 1_000_000e18);
        bb = new BuybackBurn(address(usdc), address(clbr), address(mr), address(p2), keeper, 10_000, 200);
        router = new FeeRouter(address(usdc), ops, treasury, address(staking), address(bb));
        votes = new PromotionVotes(address(staking), admin);
        leaguesC = new FanLeagues(address(staking));
        for (uint256 i; i < 2; ++i) {
            address u = i == 0 ? alice : bob;
            vm.prank(treasury);
            clbr.transfer(u, 20_000e18);
            vm.prank(u);
            clbr.approve(address(staking), type(uint256).max);
        }
    }

    function _stake(address u, uint256 a) internal {
        vm.prank(u);
        staking.stake(a);
    }

    function test_fee_split_80_10_5_5() public {
        _stake(alice, 1_000e18);
        usdc.mint(address(router), 1_000e6);
        router.distribute();
        assertEq(usdc.balanceOf(ops), 800e6);
        assertEq(usdc.balanceOf(treasury), 100e6);
        assertEq(usdc.balanceOf(address(staking)), 50e6);
        assertEq(usdc.balanceOf(address(bb)), 50e6);
    }

    function test_staker_rebates_pro_rata() public {
        _stake(alice, 3_000e18);
        _stake(bob, 1_000e18);
        usdc.mint(address(router), 1_000e6);
        router.distribute(); // 50 USDC of rebates
        vm.prank(alice);
        assertApproxEqAbs(staking.claimRebate(), 37.5e6, 1);
        vm.prank(bob);
        assertApproxEqAbs(staking.claimRebate(), 12.5e6, 1);
    }

    function test_rebates_before_any_stake_are_kept_for_stakers() public {
        usdc.mint(address(router), 1_000e6);
        router.distribute();
        _stake(alice, 1_000e18);
        usdc.mint(address(router), 1_000e6);
        router.distribute();
        vm.prank(alice);
        assertApproxEqAbs(staking.claimRebate(), 100e6, 1);
    }

    function test_fee_tiers_cut_the_tier2_opening_fee() public {
        assertEq(staking.feeDiscountBps(alice), 0);
        _stake(alice, 1_000e18);
        assertEq(staking.feeDiscountBps(alice), 1_000);
        _stake(alice, 9_000e18);
        assertEq(staking.feeDiscountBps(alice), 2_500);
        vm.prank(address(timelock));
        engine.setStaking(address(staking));
        // 10,000 at 2x: base fee 16 USDC, 25% cut → 12 USDC
        assertEq(engine.openingFee(alice, 10_000e6, 200), 12e6);
        assertEq(engine.openingFee(bob, 10_000e6, 200), 16e6);
    }

    function test_buyback_and_burn() public {
        _stake(alice, 1_000e18);
        usdc.mint(address(router), 1_000e6);
        router.distribute();
        uint256 supply = clbr.totalSupply();
        // the buyback share is 50 USDC; a buy may spend at most 10% of it
        vm.prank(keeper);
        vm.expectRevert(bytes("amount"));
        bb.buyAndBurn(6e6, 1);
        vm.prank(keeper);
        bb.buyAndBurn(5e6, 5e18);
        assertEq(clbr.totalSupply(), supply - 5e18);
        assertEq(mr.lastCaller(), address(bb)); // the output always comes back here and is burned
        assertEq(mr.lastZeroForOne(), address(usdc) < address(clbr)); // USDC in, $CLBR out
        assertEq(p2.allowance(address(bb), address(usdc), address(mr)), 0); // no allowance left behind
        // once an hour at most; a zero minimum is refused; only the keeper
        vm.prank(keeper);
        vm.expectRevert(bytes("too soon"));
        bb.buyAndBurn(1e6, 1);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(keeper);
        vm.expectRevert(bytes("minOut"));
        bb.buyAndBurn(1e6, 0);
        vm.expectRevert(bytes("keeper"));
        bb.buyAndBurn(1e6, 1);
    }

    /// L-1 / L-9 (audit): stake stays at least 7 days, so staking just before a distribution or a
    /// trade and leaving straight after is not possible
    /// N-111 (audit 2026-12-11 L-12): at most 8 tiers (feeDiscountBps loops them in every open)
    function test_tier_list_bounded() public {
        CLBRStaking.Tier[] memory t = new CLBRStaking.Tier[](9);
        for (uint256 i; i < 9; ++i) t[i] = CLBRStaking.Tier((i + 1) * 1e18, uint16(i * 100));
        vm.prank(admin);
        vm.expectRevert(bytes("tiers"));
        staking.setTiers(t);
        CLBRStaking.Tier[] memory ok = new CLBRStaking.Tier[](8);
        for (uint256 i; i < 8; ++i) ok[i] = t[i];
        vm.prank(admin);
        staking.setTiers(ok);
        vm.expectRevert(bytes("tiers"));
        new CLBRStaking(address(clbr), address(usdc), admin, t);
    }

    function test_stake_lock_7_days() public {
        _stake(alice, 1_000e18);
        vm.prank(alice);
        vm.expectRevert(bytes("locked"));
        staking.unstake(1_000e18);
        vm.warp(block.timestamp + 7 days - 1);
        vm.prank(alice);
        vm.expectRevert(bytes("locked"));
        staking.unstake(1);
        vm.warp(block.timestamp + 1);
        vm.prank(alice);
        staking.unstake(500e18);
        // staking again restarts the lock for the whole stake
        _stake(alice, 1e18);
        vm.prank(alice);
        vm.expectRevert(bytes("locked"));
        staking.unstake(1);
    }

    /// L-1 (audit): a flash stake around distribute() no longer pays: the stake cannot leave
    function test_flash_stake_around_distribute_cannot_leave() public {
        _stake(alice, 1_000e18);
        vm.warp(block.timestamp + 30 days);
        usdc.mint(address(router), 1_000e6);
        _stake(bob, 10_000e18); // just before the distribution
        router.distribute();
        vm.prank(bob);
        staking.claimRebate(); // bob shares this one ...
        vm.prank(bob);
        vm.expectRevert(bytes("locked"));
        staking.unstake(10_000e18); // ... but stays staked for a week, as a real staker
    }

    function test_promotion_vote_gates_by_stake_at_opening() public {
        _stake(alice, 3_000e18);
        _stake(bob, 1_000e18);
        vm.warp(block.timestamp + 10);
        vm.prank(admin);
        uint256 id = votes.open("2027-03", keccak256("fb:sunderland"), 4_000_000e6, uint64(block.timestamp + 3 days));
        // stake added after opening does not count
        _stake(bob, 10_000e18);
        vm.prank(alice);
        votes.vote(id, false);
        vm.prank(bob);
        votes.vote(id, true);
        vm.prank(bob);
        vm.expectRevert(bytes("voted"));
        votes.vote(id, true);
        vm.expectRevert(bytes("not yet"));
        votes.finalize(id);
        vm.warp(block.timestamp + 3 days);
        assertFalse(votes.finalize(id)); // 1,000 for vs 3,000 against
        assertEq(votes.votePctBps(id), 2_500);
    }

    function test_promotion_vote_passes_with_more_stake_for() public {
        _stake(alice, 3_000e18);
        vm.warp(block.timestamp + 10);
        vm.prank(admin);
        uint256 id = votes.open("2027-04", keccak256("nba:spurs"), 1, uint64(block.timestamp + 1 days));
        vm.prank(alice);
        votes.vote(id, true);
        vm.warp(block.timestamp + 1 days);
        assertTrue(votes.finalize(id));
    }

    function _invite(uint256 key, uint256 id, address member) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s_) = vm.sign(key, leaguesC.inviteDigest(id, member));
        return abi.encodePacked(r, s_, v);
    }

    function test_fan_leagues_stakers_create_friends_join_with_invite() public {
        uint256 inviteKey = 0x1A71E;
        address inviteSigner = vm.addr(inviteKey);
        vm.prank(bob);
        vm.expectRevert(bytes("stakers only"));
        leaguesC.create("Derby mates", "2027", inviteSigner);
        _stake(alice, 1e18);
        vm.prank(alice);
        uint256 id = leaguesC.create("Derby mates", "2027", inviteSigner);
        bytes memory bad = _invite(0xBAD, id, bob);
        vm.prank(bob);
        vm.expectRevert(bytes("invite"));
        leaguesC.join(id, bad);
        bytes memory sig = _invite(inviteKey, id, bob);
        vm.prank(bob);
        leaguesC.join(id, sig); // friends need not stake
        assertTrue(leaguesC.isMember(id, bob));
        (,,,, uint32 members) = leaguesC.leagues(id);
        assertEq(members, 2);
        // L-3 (audit): what bob's join put on chain cannot be reused by an onlooker
        address eve = makeAddr("eve");
        vm.prank(eve);
        vm.expectRevert(bytes("invite"));
        leaguesC.join(id, sig);
        // the creator can rotate the invite key; old invites stop working
        vm.prank(bob);
        vm.expectRevert(bytes("creator"));
        leaguesC.rotateInvite(id, makeAddr("k2"));
        vm.prank(alice);
        leaguesC.rotateInvite(id, makeAddr("k2"));
        bytes memory old = _invite(inviteKey, id, eve);
        vm.prank(eve);
        vm.expectRevert(bytes("invite"));
        leaguesC.join(id, old);
    }

    function test_token_is_fixed_supply_and_burnable() public {
        assertEq(clbr.totalSupply(), 1_000_000_000e18);
        vm.prank(alice);
        clbr.burn(1e18);
        assertEq(clbr.totalSupply(), 1_000_000_000e18 - 1e18);
    }
}
