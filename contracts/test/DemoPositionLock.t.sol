// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {DemoPositionLock, TestPositionNFT} from "../script/DemoPositionLock.s.sol";
import {PositionLock} from "../src/PositionLock.sol";

/// N-134: the 46630 lock demo mints into the lock, and nobody (the deployer included) can move the
/// position or take liquidity out; the stand-in enforces v4's owner check.
contract DemoPositionLockTest is Test {
    function test_demo_locks_the_position_for_good() public {
        vm.setEnv("LOCK_CURRENCY_A", vm.toString(address(0xBEEF)));
        vm.setEnv("LOCK_CURRENCY_B", vm.toString(address(0xCAFE)));
        vm.setEnv("LOCK_FEE_RECIPIENT", vm.toString(address(0x7E57)));
        (TestPositionNFT nft, PositionLock lock, uint256 id) = new DemoPositionLock().run();
        assertEq(nft.ownerOf(id), address(lock));
        assertEq(lock.feeRecipient(), address(0x7E57));

        // the minter / deployer cannot decrease the lock's position
        bytes[] memory p = new bytes[](1);
        p[0] = abi.encode(id, uint256(1e18), uint128(0), uint128(0), bytes(""));
        vm.expectRevert(bytes("not approved"));
        nft.modifyLiquidities(abi.encode(abi.encodePacked(uint8(0x01)), p), block.timestamp);
        vm.prank(nft.minter());
        vm.expectRevert(bytes("not approved"));
        nft.modifyLiquidities(abi.encode(abi.encodePacked(uint8(0x01)), p), block.timestamp);

        // anyone collecting leaves liquidity and owner the same
        vm.prank(address(0xA77AC));
        lock.collectFees(id);
        assertEq(nft.getPositionLiquidity(id), 1e18);
        assertEq(nft.ownerOf(id), address(lock));
    }
}
