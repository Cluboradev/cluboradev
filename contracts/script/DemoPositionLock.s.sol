// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {PositionLock} from "../src/PositionLock.sol";

/// @title TestPositionNFT (test chains only): a stand-in for the Uniswap v4 PositionManager on 46630,
///        which has no Uniswap. It answers the two calls PositionLock makes the way v4 does: only the
///        position's owner (or an approved address) may decrease its liquidity, and TAKE_PAIR pays out
///        (here: nothing, as no tokens are held). Used only to show PositionLock on a public chain (N-134).
contract TestPositionNFT is ERC721 {
    uint8 internal constant DECREASE_LIQUIDITY = 0x01;
    uint8 internal constant TAKE_PAIR = 0x11;
    address public immutable minter;
    uint256 public nextTokenId = 1;
    mapping(uint256 => uint128) public getPositionLiquidity;

    event LiquidityDecreased(uint256 indexed tokenId, uint256 amount, address by);

    constructor() ERC721("Clubora test position", "CLB-TEST-POS") {
        minter = msg.sender;
    }

    /// a position with the given liquidity, minted like v4 does (no receiver callback)
    function mint(address to, uint128 liquidity) external returns (uint256 id) {
        require(msg.sender == minter, "minter");
        id = nextTokenId++;
        getPositionLiquidity[id] = liquidity;
        _mint(to, id);
    }

    /// the v4 PositionManager entry point, for DECREASE_LIQUIDITY and TAKE_PAIR only
    function modifyLiquidities(bytes calldata unlockData, uint256 deadline) external payable {
        require(block.timestamp <= deadline, "deadline");
        (bytes memory actions, bytes[] memory params) = abi.decode(unlockData, (bytes, bytes[]));
        require(actions.length == params.length, "length");
        for (uint256 i; i < actions.length; ++i) {
            uint8 a = uint8(actions[i]);
            if (a == DECREASE_LIQUIDITY) {
                (uint256 id, uint256 amount,,,) = abi.decode(params[i], (uint256, uint256, uint128, uint128, bytes));
                require(_isAuthorized(_ownerOf(id), msg.sender, id), "not approved");
                getPositionLiquidity[id] -= uint128(amount);
                emit LiquidityDecreased(id, amount, msg.sender);
            } else {
                require(a == TAKE_PAIR, "action");
            }
        }
    }
}

/// @notice Test chains only: deploys TestPositionNFT and a PositionLock, and mints position #1 with
///         liquidity straight into the lock, the way DeployLaunch does on mainnet (N-134). Then shows
///         that collecting fees leaves the liquidity and the owner the same.
///   forge script script/DemoPositionLock.s.sol --tc DemoPositionLock --rpc-url rh_testnet --account clubora-deployer --broadcast
/// Env: LOCK_CURRENCY_A, LOCK_CURRENCY_B (the test USDC and $CLBR), LOCK_FEE_RECIPIENT (the timelock).
contract DemoPositionLock is Script {
    function run() external returns (TestPositionNFT nft, PositionLock lock, uint256 id) {
        require(block.chainid == 46630 || block.chainid == 99801 || block.chainid == 31337, "test chains only");
        address a = vm.envAddress("LOCK_CURRENCY_A");
        address b = vm.envAddress("LOCK_CURRENCY_B");
        address fees = vm.envAddress("LOCK_FEE_RECIPIENT");
        (address c0, address c1) = a < b ? (a, b) : (b, a);
        vm.startBroadcast();
        nft = new TestPositionNFT();
        lock = new PositionLock(address(nft), c0, c1, fees);
        id = nft.mint(address(lock), 1e18);
        lock.collectFees(id);
        vm.stopBroadcast();
        require(nft.ownerOf(id) == address(lock), "position not in the lock");
        require(nft.getPositionLiquidity(id) == 1e18, "liquidity changed");
        console.log("TestPositionNFT", address(nft));
        console.log("PositionLock", address(lock));
        console.log("position id", id);
        console.log("fee recipient", fees);
    }
}
