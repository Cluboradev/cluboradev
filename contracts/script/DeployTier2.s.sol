// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ClubOracle} from "../src/ClubOracle.sol";
import {PerpEngine} from "../src/PerpEngine.sol";
import {LiquidityPool} from "../src/LiquidityPool.sol";

/// @dev Testnet only: a mintable stand-in for USDC when USDC_ADDRESS is not set on a testnet.
contract TestnetUSDC is ERC20 {
    constructor() ERC20("Test USDC", "tUSDC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @notice Deploys Tier 2 on Elysium: ClubOracle, PerpEngine (UUPS proxy, owner = 48 h
///         TimelockController), LiquidityPool, and lists the markets from script/markets.json.
///         Testnet 99801 or mainnet 99901, plus the test-only Orbit testnet 46630 (docs/TESTNET.md,
///         SPEC_NOTES N-084). Mainnet additionally requires CONFIRM_MAINNET=99901 and is run by the
///         operator only (docs/DEPLOY.md).
contract DeployTier2 is Script {
    uint256 constant TESTNET = 99801;
    uint256 constant MAINNET = 99901;
    uint256 constant TEST_ONLY = 46630; // test-only Orbit testnet, never a product chain

    function run() external {
        require(block.chainid == TESTNET || block.chainid == MAINNET || block.chainid == TEST_ONLY, "chains 99801/99901/46630 only");
        if (block.chainid == MAINNET) require(vm.envOr("CONFIRM_MAINNET", uint256(0)) == MAINNET, "set CONFIRM_MAINNET=99901");

        address signerA = vm.envAddress("ORACLE_SIGNER_A");
        address signerB = vm.envAddress("ORACLE_SIGNER_B");
        address proposer = vm.envAddress("TIMELOCK_PROPOSER");
        address executor = vm.envOr("TIMELOCK_EXECUTOR", proposer);
        address feeRecipient = vm.envAddress("FEE_RECIPIENT");
        address windowKeeper = vm.envAddress("WINDOW_KEEPER");
        uint256 maintenanceBps = vm.envOr("MAINTENANCE_BPS", uint256(1_000));
        uint256 maxFundingPerDay = vm.envOr("MAX_FUNDING_PER_DAY_1E18", uint256(1e15));
        address usdc = vm.envOr("USDC_ADDRESS", address(0));
        require(usdc != address(0) || block.chainid != MAINNET, "USDC_ADDRESS required on mainnet");

        string memory json = vm.readFile(string.concat(vm.projectRoot(), "/script/markets.json"));
        bytes32[] memory ids = vm.parseJsonBytes32Array(json, ".ids");
        bytes32[] memory sports = vm.parseJsonBytes32Array(json, ".sports");

        vm.startBroadcast();
        if (usdc == address(0)) usdc = address(new TestnetUSDC());
        ClubOracle oracle = new ClubOracle(signerA, signerB);
        PerpEngine impl = new PerpEngine();
        (, address deployer,) = vm.readCallers(); // the broadcasting account
        PerpEngine engine = PerpEngine(address(new ERC1967Proxy(address(impl), abi.encodeCall(PerpEngine.initialize, (usdc, address(oracle), feeRecipient, deployer, maintenanceBps, maxFundingPerDay)))));
        LiquidityPool pool = new LiquidityPool(usdc, address(engine), address(oracle), windowKeeper);
        engine.setPool(address(pool));
        for (uint256 i; i < ids.length; i += 50) {
            uint256 n = ids.length - i < 50 ? ids.length - i : 50;
            bytes32[] memory a = new bytes32[](n);
            bytes32[] memory b = new bytes32[](n);
            for (uint256 j; j < n; ++j) (a[j], b[j]) = (ids[i + j], sports[i + j]);
            engine.listMarkets(a, b);
        }
        address[] memory proposers = new address[](1);
        proposers[0] = proposer;
        address[] memory executors = new address[](1);
        executors[0] = executor;
        TimelockController timelock = new TimelockController(48 hours, proposers, executors, address(0));
        engine.transferOwnership(address(timelock));
        vm.stopBroadcast();

        console.log("chain", block.chainid);
        console.log("USDC", usdc);
        console.log("ClubOracle", address(oracle));
        console.log("PerpEngine (proxy)", address(engine));
        console.log("PerpEngine (impl)", address(impl));
        console.log("LiquidityPool", address(pool));
        console.log("Timelock (48h)", address(timelock));
        console.log("markets listed", ids.length);
    }
}
