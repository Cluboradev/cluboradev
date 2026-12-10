// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Base, MockUSDC} from "./Base.t.sol";
import {CLBRToken} from "../src/CLBRToken.sol";
import {CLBRStaking} from "../src/CLBRStaking.sol";
import {FeeRouter} from "../src/FeeRouter.sol";
import {BuybackBurn} from "../src/BuybackBurn.sol";
import {PromotionVotes} from "../src/PromotionVotes.sol";
import {FanLeagues} from "../src/FanLeagues.sol";
import {PerpEngine} from "../src/PerpEngine.sol";

/// @dev swap stand-in: takes USDC, pays CLBR at 1 CLBR per USDC unit · 1e12
contract MockRouter {
    MockUSDC usdc;
    CLBRToken clbr;

    constructor(MockUSDC u, CLBRToken c) {
        usdc = u;
        clbr = c;
    }

    function swap(uint256 usdcIn) external {
        usdc.transferFrom(msg.sender, address(this), usdcIn);
        clbr.transfer(msg.sender, usdcIn * 1e12);
    }
}

contract TokenSuite is Base {
    CLBRToken clbr;
    CLBRStaking staking;
    FeeRouter router;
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
        MockRouter mr = new MockRouter(usdc, clbr);
        vm.prank(treasury);
        clbr.transfer(address(mr), 1_000_000e18);
        bb = new BuybackBurn(address(usdc), address(clbr), address(mr), keeper);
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
        vm.prank(keeper);
        bb.buyAndBurn(50e6, 50e18, abi.encodeCall(MockRouter.swap, (50e6)));
        assertEq(clbr.totalSupply(), supply - 50e18);
        vm.expectRevert(bytes("keeper"));
        bb.buyAndBurn(1, 0, "");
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

    function test_fan_leagues_stakers_create_friends_join_with_invite() public {
        bytes32 code = keccak256("secret");
        vm.prank(bob);
        vm.expectRevert(bytes("stakers only"));
        leaguesC.create("Derby mates", "2027", keccak256(abi.encode(uint256(0), code)));
        _stake(alice, 1e18);
        vm.prank(alice);
        uint256 id = leaguesC.create("Derby mates", "2027", keccak256(abi.encode(uint256(0), code)));
        vm.prank(bob);
        vm.expectRevert(bytes("invite"));
        leaguesC.join(id, keccak256("wrong"));
        vm.prank(bob);
        leaguesC.join(id, code); // friends need not stake
        assertTrue(leaguesC.isMember(id, bob));
        (,,,, uint32 members) = leaguesC.leagues(id);
        assertEq(members, 2);
    }

    function test_token_is_fixed_supply_and_burnable() public {
        assertEq(clbr.totalSupply(), 1_000_000_000e18);
        vm.prank(alice);
        clbr.burn(1e18);
        assertEq(clbr.totalSupply(), 1_000_000_000e18 - 1e18);
    }
}
