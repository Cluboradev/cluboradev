// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {ClubOracle} from "../src/ClubOracle.sol";
import {PerpEngine} from "../src/PerpEngine.sol";
import {LiquidityPool} from "../src/LiquidityPool.sol";

contract MockUSDC is ERC20 {
    constructor() ERC20("USD Coin (mock)", "USDC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

abstract contract Base is Test {
    uint256 internal constant KEY_A = 0xA11CE;
    uint256 internal constant KEY_B = 0xB0B;
    address internal signerA;
    address internal signerB;
    address internal keeper = makeAddr("windowKeeper");
    address internal fees = makeAddr("feeRouter");
    address internal admin = makeAddr("admin");

    MockUSDC internal usdc;
    ClubOracle internal oracle;
    PerpEngine internal engine;
    LiquidityPool internal pool;
    TimelockController internal timelock;

    bytes32 internal constant FB = keccak256("fb");
    bytes32 internal constant NBA = keccak256("nba");
    bytes32 internal constant ARS = keccak256("fb:arsenal");
    bytes32 internal constant LIV = keccak256("fb:liverpool");
    bytes32 internal constant LAL = keccak256("nba:lakers");

    mapping(bytes32 => uint64) internal rid;

    function setUp() public virtual {
        signerA = vm.addr(KEY_A);
        signerB = vm.addr(KEY_B);
        usdc = new MockUSDC();
        oracle = new ClubOracle(signerA, signerB, 10 minutes, 1 hours); // the mainnet values (N-105, N-109)
        PerpEngine impl = new PerpEngine();
        engine = PerpEngine(address(new ERC1967Proxy(address(impl), abi.encodeCall(PerpEngine.initialize, (address(usdc), address(oracle), fees, address(this), 1_000, 1e15)))));
        pool = new LiquidityPool(address(usdc), address(engine), address(oracle), keeper);
        engine.setPool(address(pool));
        bytes32[] memory ids = new bytes32[](3);
        bytes32[] memory sp = new bytes32[](3);
        (ids[0], ids[1], ids[2]) = (ARS, LIV, LAL);
        (sp[0], sp[1], sp[2]) = (FB, FB, NBA);
        engine.listMarkets(ids, sp);
        address[] memory prop = new address[](1);
        prop[0] = admin;
        timelock = new TimelockController(48 hours, prop, prop, address(0));
        engine.transferOwnership(address(timelock));
        post(ARS, 100e8);
        post(LIV, 100e8);
        post(LAL, 100e8);
    }

    function sigs(bytes32 digest) internal pure returns (bytes memory a, bytes memory b) {
        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(KEY_A, digest);
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(KEY_B, digest);
        a = abi.encodePacked(r1, s1, v1);
        b = abi.encodePacked(r2, s2, v2);
    }

    /// @dev one raw post (no stepping, no waiting): for tests of the on-chain limits
    function postRaw(bytes32 club, uint256 px) internal {
        uint64 id = ++rid[club];
        (bytes memory a, bytes memory b) = sigs(oracle.postDigest(club, px, id));
        oracle.post(club, px, id, a, b);
    }

    /// @dev moves a club's price to px the way the pusher does (N-012, N-092): steps of at most
    ///      15%, at least 10 minutes apart (time is moved forward as needed)
    function post(bytes32 club, uint256 px) internal {
        (uint256 cur, uint64 at,) = oracle.priceOf(club);
        if (cur == 0) return postRaw(club, px);
        while (cur != px) {
            uint256 hi = cur * 115 / 100;
            uint256 lo = (cur * 85 + 99) / 100;
            uint256 next = px > hi ? hi : px < lo ? lo : px;
            if (block.timestamp < uint256(at) + 10 minutes) vm.warp(uint256(at) + 10 minutes);
            postRaw(club, next);
            (cur, at,) = oracle.priceOf(club);
        }
    }

    function lockClub(bytes32 club, uint64 start, uint64 end) internal {
        (,, uint64 n,) = oracle.lockOf(club);
        (bytes memory a, bytes memory b) = sigs(oracle.lockDigest(club, start, end, n + 1));
        oracle.setLock(club, start, end, n + 1, a, b);
    }

    function releaseClub(bytes32 club) internal {
        lockClub(club, 0, 0);
    }

    function hold(bytes32 club, bool h) internal {
        uint64 n = oracle.holdNonce(club) + 1;
        (bytes memory a, bytes memory b) = sigs(oracle.holdDigest(club, h, n));
        oracle.setHold(club, h, n, a, b);
    }

    function fund(address who, uint256 amount) internal {
        usdc.mint(who, amount);
        vm.prank(who);
        usdc.approve(address(pool), type(uint256).max);
        vm.prank(who);
        usdc.approve(address(engine), type(uint256).max);
    }

    function lp(address who, uint256 amount) internal returns (uint256 s) {
        fund(who, amount);
        vm.prank(who);
        s = pool.deposit(amount);
    }

    function openAs(address who, bytes32 club, bool long, uint256 collateral, uint256 lev) internal returns (uint256 id) {
        fund(who, collateral);
        vm.prank(who);
        id = engine.open(club, long, collateral, lev);
    }
}
