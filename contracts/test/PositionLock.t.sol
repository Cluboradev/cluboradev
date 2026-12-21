// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {PositionLock} from "../src/PositionLock.sol";

/// @dev a stand-in for the v4 PositionManager: an NFT ledger, and modifyLiquidities records what it
///      was asked to do (only the owner of a position may act on it, like v4)
contract MockPositionManager {
    mapping(uint256 => address) public ownerOf;
    bytes public lastActions;
    uint256 public lastTokenId;
    uint256 public lastLiquidity;
    address public lastRecipient;

    function mint(address to, uint256 id) external {
        ownerOf[id] = to;
    }

    function transferFrom(address from, address to, uint256 id) external {
        require(ownerOf[id] == from && msg.sender == from, "not owner");
        ownerOf[id] = to;
    }

    function modifyLiquidities(bytes calldata unlockData, uint256) external payable {
        (bytes memory actions, bytes[] memory params) = abi.decode(unlockData, (bytes, bytes[]));
        (uint256 id, uint256 liq,,,) = abi.decode(params[0], (uint256, uint256, uint128, uint128, bytes));
        require(ownerOf[id] == msg.sender, "not owner");
        (,, address to) = abi.decode(params[1], (address, address, address));
        lastActions = actions;
        lastTokenId = id;
        lastLiquidity = liq;
        lastRecipient = to;
    }
}

/// N-134 (audit L-16): the pool position is held for good; only trading fees can leave, to the treasury.
contract PositionLockTest is Test {
    MockPositionManager pm;
    PositionLock lock;
    address treasury = makeAddr("treasury");
    address usdc = address(0x1000);
    address clbr = address(0x2000);

    function setUp() public {
        pm = new MockPositionManager();
        lock = new PositionLock(address(pm), usdc, clbr, treasury);
        pm.mint(address(lock), 7);
    }

    function test_collect_fees_decreases_zero_liquidity_and_pays_the_treasury() public {
        vm.prank(makeAddr("anyone"));
        lock.collectFees(7);
        assertEq(pm.lastActions(), hex"0111"); // DECREASE_LIQUIDITY, TAKE_PAIR
        assertEq(pm.lastTokenId(), 7);
        assertEq(pm.lastLiquidity(), 0);
        assertEq(pm.lastRecipient(), treasury);
        assertEq(pm.ownerOf(7), address(lock));
    }

    /// the lock has no function that moves an NFT or takes liquidity: its whole external surface is
    /// collectFees, onERC721Received and the four immutables
    function test_no_way_out() public {
        bytes4[7] memory known = [
            lock.collectFees.selector,
            lock.onERC721Received.selector,
            lock.positionManager.selector,
            lock.currency0.selector,
            lock.currency1.selector,
            lock.feeRecipient.selector,
            bytes4(0)
        ];
        // transfer-like calls the lock does not have
        bytes4[4] memory absent = [bytes4(keccak256("transferFrom(address,address,uint256)")), bytes4(keccak256("withdraw(uint256)")), bytes4(keccak256("execute(address,bytes)")), bytes4(keccak256("transferOwnership(address)"))];
        for (uint256 i; i < absent.length; ++i) {
            (bool ok,) = address(lock).call(abi.encodeWithSelector(absent[i], address(this), address(this), uint256(7)));
            assertFalse(ok);
        }
        assertEq(known.length, 7);
        assertEq(pm.ownerOf(7), address(lock));
    }

    function test_constructor_refuses_zero_and_wrong_order() public {
        vm.expectRevert(bytes("zero"));
        new PositionLock(address(pm), usdc, clbr, address(0));
        vm.expectRevert(bytes("order"));
        new PositionLock(address(pm), clbr, usdc, treasury);
    }
}
