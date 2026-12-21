// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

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

/// @notice Deploys Tier 2 on Elysium: ClubOracle, PerpEngine (UUPS proxy, owner = TimelockController:
///         48 hours on mainnet; 0 by default on test chains, N-085), LiquidityPool, and lists the markets from script/markets.json.
///         Testnet 99801 or mainnet 99901, plus the test-only Orbit testnet 46630 (docs/TESTNET.md,
///         SPEC_NOTES N-084). Test chains only: mainnet uses DeployLaunch (one run, no timelock wait at
///         launch, N-130); its guards are shared from here.
contract DeployTier2 is Script {
    uint256 constant TESTNET = 99801;
    uint256 constant MAINNET = 99901;
    uint256 constant TEST_ONLY = 46630; // test-only Orbit testnet, never a product chain
    /// the spec's timelock (B§7): mainnet always uses exactly this
    uint256 constant MAINNET_TIMELOCK_DELAY = 48 hours;
    /// ClubOracle's minimum interval between posts for one club (N-092, N-105)
    uint256 constant MAINNET_POST_INTERVAL = 10 minutes;
    uint256 constant TEST_POST_INTERVAL = 30;
    /// ClubOracle's least time between two locks of one club (N-091, N-109)
    uint256 constant MAINNET_UNLOCKED_GAP = 1 hours;
    uint256 constant TEST_UNLOCKED_GAP = 60;
    /// test chains: e2e markets "test:e2e-1" .. "test:e2e-50", one fresh market per e2e run (N-109)
    uint256 public constant TEST_MARKETS = 50;

    /// @notice ClubOracle's least time between the end of one lock and the start of the next
    ///         (SPEC_NOTES N-109). Mainnet: exactly 1 hour, and ORACLE_MIN_UNLOCKED_GAP_SECONDS set to
    ///         anything else is refused. Test chains: ORACLE_MIN_UNLOCKED_GAP_SECONDS, default 60.
    function unlockedGap() public view returns (uint256) {
        if (block.chainid == MAINNET) {
            uint256 g = vm.envOr("ORACLE_MIN_UNLOCKED_GAP_SECONDS", MAINNET_UNLOCKED_GAP);
            require(g == MAINNET_UNLOCKED_GAP, "mainnet lock gap must be 1 hour");
            return MAINNET_UNLOCKED_GAP;
        }
        return vm.envOr("ORACLE_MIN_UNLOCKED_GAP_SECONDS", TEST_UNLOCKED_GAP);
    }

    /// @notice ClubOracle's minimum interval between posts for one club (SPEC_NOTES N-105). Mainnet:
    ///         exactly 10 minutes, and ORACLE_MIN_POST_INTERVAL_SECONDS set to anything else is
    ///         refused. Test chains (99801, 46630): ORACLE_MIN_POST_INTERVAL_SECONDS, default 30.
    function postInterval() public view returns (uint256) {
        if (block.chainid == MAINNET) {
            uint256 i = vm.envOr("ORACLE_MIN_POST_INTERVAL_SECONDS", MAINNET_POST_INTERVAL);
            require(i == MAINNET_POST_INTERVAL, "mainnet post interval must be 10 minutes");
            return MAINNET_POST_INTERVAL;
        }
        return vm.envOr("ORACLE_MIN_POST_INTERVAL_SECONDS", TEST_POST_INTERVAL);
    }

    /// @notice the timelock delay for this chain (SPEC_NOTES N-085). Mainnet: exactly 48 hours, and
    ///         TIMELOCK_DELAY_SECONDS set to anything else is refused. Test chains (99801, 46630): a
    ///         test-only setting, TIMELOCK_DELAY_SECONDS, default 0, so testnet runs need no wait.
    function timelockDelay() public view returns (uint256) {
        if (block.chainid == MAINNET) {
            uint256 d = vm.envOr("TIMELOCK_DELAY_SECONDS", MAINNET_TIMELOCK_DELAY);
            require(d == MAINNET_TIMELOCK_DELAY, "mainnet timelock must be 48 hours");
            return MAINNET_TIMELOCK_DELAY;
        }
        return vm.envOr("TIMELOCK_DELAY_SECONDS", uint256(0));
    }

    /// @notice test chains only: extra markets "test:e2e-1" .. "test:e2e-50" (sport "test") that no
    ///         service prices, so scripts/e2e-testnet.ts can move a price through the on-chain limits
    ///         and locks without touching a real market, on a fresh market each run (N-091, N-092,
    ///         N-104, N-109). Never listed on mainnet.
    function listsTestMarket() public view returns (bool) {
        return block.chainid != MAINNET;
    }

    function run() external virtual {
        require(block.chainid == TESTNET || block.chainid == MAINNET || block.chainid == TEST_ONLY, "chains 99801/99901/46630 only");
        if (block.chainid == MAINNET) require(vm.envOr("CONFIRM_MAINNET", uint256(0)) == MAINNET, "set CONFIRM_MAINNET=99901");
        timelockDelay(); // refuses a mainnet delay other than 48 hours before anything is sent
        postInterval(); // and a mainnet post interval other than 10 minutes
        unlockedGap(); // and a mainnet lock gap other than 1 hour

        address signerA = vm.envAddress("ORACLE_SIGNER_A");
        address signerB = vm.envAddress("ORACLE_SIGNER_B");
        address proposer = vm.envAddress("TIMELOCK_PROPOSER");
        address executor = vm.envOr("TIMELOCK_EXECUTOR", proposer);
        address feeRecipient = vm.envAddress("FEE_RECIPIENT");
        address windowKeeper = vm.envAddress("WINDOW_KEEPER");
        // at least the oracle's 15% move per post, or the pool refuses deposits (N-135)
        uint256 maintenanceBps = vm.envOr("MAINTENANCE_BPS", uint256(1_500));
        require(maintenanceBps >= 1_500, "MAINTENANCE_BPS must be at least 1500 (N-135)");
        uint256 maxFundingPerDay = vm.envOr("MAX_FUNDING_PER_DAY_1E18", uint256(1e15));
        address usdc = vm.envOr("USDC_ADDRESS", address(0));
        require(usdc != address(0) || block.chainid != MAINNET, "USDC_ADDRESS required on mainnet");
        // mainnet is deployed in one run with the $CLBR suite and the wiring, so launch day needs no
        // timelock wait (N-130): script/DeployLaunch.s.sol
        require(block.chainid != MAINNET, "mainnet: use DeployLaunch (N-130)");

        string memory json = vm.readFile(string.concat(vm.projectRoot(), "/script/markets.json"));
        bytes32[] memory ids = vm.parseJsonBytes32Array(json, ".ids");
        bytes32[] memory sports = vm.parseJsonBytes32Array(json, ".sports");

        vm.startBroadcast();
        if (usdc == address(0)) usdc = address(new TestnetUSDC());
        ClubOracle oracle = new ClubOracle(signerA, signerB, postInterval(), unlockedGap());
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
        if (listsTestMarket()) {
            bytes32[] memory t = new bytes32[](TEST_MARKETS);
            bytes32[] memory ts = new bytes32[](TEST_MARKETS);
            for (uint256 k; k < TEST_MARKETS; ++k) (t[k], ts[k]) = (keccak256(bytes(string.concat("test:e2e-", vm.toString(k + 1)))), keccak256("test"));
            engine.listMarkets(t, ts);
        }
        address[] memory proposers = new address[](1);
        proposers[0] = proposer;
        address[] memory executors = new address[](1);
        executors[0] = executor;
        TimelockController timelock = new TimelockController(timelockDelay(), proposers, executors, address(0));
        engine.transferOwnership(address(timelock));
        vm.stopBroadcast();

        console.log("chain", block.chainid);
        console.log("USDC", usdc);
        console.log("ClubOracle", address(oracle));
        console.log("PerpEngine (proxy)", address(engine));
        console.log("PerpEngine (impl)", address(impl));
        console.log("LiquidityPool", address(pool));
        console.log("Timelock", address(timelock));
        console.log("timelock delay seconds", timelock.getMinDelay());
        console.log("oracle min post interval seconds", oracle.MIN_POST_INTERVAL());
        console.log("oracle min unlocked gap seconds", oracle.MIN_UNLOCKED_GAP());
        console.log("markets listed", ids.length + (listsTestMarket() ? TEST_MARKETS : 0));
        console.log("maintenance bps", engine.maintenanceBps());
    }
}
