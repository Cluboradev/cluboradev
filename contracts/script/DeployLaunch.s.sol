// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {console} from "forge-std/Script.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {VestingWallet} from "@openzeppelin/contracts/finance/VestingWallet.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ClubOracle} from "../src/ClubOracle.sol";
import {PerpEngine} from "../src/PerpEngine.sol";
import {LiquidityPool} from "../src/LiquidityPool.sol";
import {CLBRToken} from "../src/CLBRToken.sol";
import {CLBRStaking} from "../src/CLBRStaking.sol";
import {FeeRouter} from "../src/FeeRouter.sol";
import {BuybackBurn, PoolKey, IPermit2} from "../src/BuybackBurn.sol";
import {PromotionVotes} from "../src/PromotionVotes.sol";
import {FanLeagues} from "../src/FanLeagues.sol";
import {DeployTier2, TestnetUSDC} from "./DeployTier2.s.sol";

/// @dev Uniswap v4 PoolManager and PositionManager, only the calls the launch makes
interface IPoolManagerInit {
    function initialize(PoolKey memory key, uint160 sqrtPriceX96) external returns (int24 tick);
}

interface IPositionManager {
    function modifyLiquidities(bytes calldata unlockData, uint256 deadline) external payable;
    function nextTokenId() external view returns (uint256);
    function ownerOf(uint256 id) external view returns (address);
    function getPositionLiquidity(uint256 tokenId) external view returns (uint128 liquidity);
}

/// @notice The launch deploy (SPEC_NOTES N-130, N-131): everything V1 needs on Elysium in ONE run from
///         the deployer, with no timelock wait on launch day. The 48-hour timelock (B§7) governs
///         changes AFTER launch; it is created first and receives ownership last:
///           1. TimelockController (48 hours on mainnet, refused otherwise; self-administered)
///           2. $CLBR (1,000,000,000) and its buckets (N-131): community and ecosystem 35% vesting
///              36 months, treasury 20%, team 15% (12-month cliff, then 36 months), launch
///              distribution 10%, liquidity 10%, the V2 and growth reserve 10% held by the timelock.
///              Vesting by OpenZeppelin VestingWallet: no admin, nothing can unlock early.
///           3. CLBRStaking and PromotionVotes (owner = the timelock from birth), BuybackBurn (the
///              Universal Router, Permit2 and the USDC/$CLBR v4 pool fixed), FeeRouter (80/10/5/5),
///              FanLeagues
///           4. the USDC/$CLBR Uniswap v4 pool, opened single-sided with the liquidity bucket (only
///              $CLBR, in a range above the start price; no USDC needed); the position belongs to the
///              owner's liquidity wallet
///           5. ClubOracle (signer A, signer B), PerpEngine proxy (fee recipient = FeeRouter at
///              initialize), LiquidityPool (window keeper; public deposits from launch), setPool, every
///              market, setStaking
///           6. PerpEngine ownership to the timelock; the script then checks on chain that the
///              deployer holds no role and no $CLBR.
///         Mainnet (99901) also needs CONFIRM_MAINNET=99901 and the Uniswap and USDC addresses to have
///         code, and is run by the operator only (docs/DEPLOY.md). Rehearsed on a local fork of
///         99901 with the real 48 hours and the real Uniswap: scripts/rehearse-mainnet.ts.
contract DeployLaunch is DeployTier2 {
    uint256 public constant SUPPLY = 1_000_000_000e18;
    uint256 public constant MONTH = 30 days + 10 hours + 30 minutes; // 365.25 / 12 days, rounded to the half hour
    // bucket shares in basis points of the supply (N-131)
    uint256 public constant COMMUNITY_BPS = 3_500;
    uint256 public constant TREASURY_BPS = 2_000;
    uint256 public constant TEAM_BPS = 1_500;
    uint256 public constant DISTRIBUTION_BPS = 1_000;
    uint256 public constant LIQUIDITY_BPS = 1_000;
    uint256 public constant RESERVE_BPS = 1_000;

    struct Roles {
        address signerA;
        address signerB;
        address proposer;
        address executor;
        address windowKeeper;
        address usdc;
        address treasury;
        address ops;
        address buybackKeeper;
        address community;
        address team;
        address distribution;
        address liquidity;
        uint256 maintenanceBps;
        uint256 maxFundingPerDay;
    }

    /// @dev the Uniswap side: addresses live on Elysium mainnet, and the planned pool
    ///      (scripts/clbr-pool-plan.ts prints the values for both token orders)
    struct Uni {
        address router;
        address permit2;
        address poolManager;
        address positionManager;
        uint24 fee;
        int24 tickSpacing;
        uint160 startSqrtPriceX96;
        int24 tickLower;
        int24 tickUpper;
        uint256 liquidity;
    }

    struct Out {
        address usdc;
        TimelockController timelock;
        CLBRToken clbr;
        VestingWallet communityVesting;
        VestingWallet teamVesting;
        CLBRStaking staking;
        BuybackBurn buyback;
        FeeRouter feeRouter;
        PromotionVotes votes;
        FanLeagues leagues;
        ClubOracle oracle;
        PerpEngine impl;
        PerpEngine engine;
        LiquidityPool pool;
        uint256 marketsListed;
        uint256 positionId; // 0 when no pool (a test chain without Uniswap)
    }

    function roles() public view returns (Roles memory r) {
        r.signerA = vm.envAddress("ORACLE_SIGNER_A");
        r.signerB = vm.envAddress("ORACLE_SIGNER_B");
        r.proposer = vm.envAddress("TIMELOCK_PROPOSER");
        r.executor = vm.envOr("TIMELOCK_EXECUTOR", r.proposer);
        r.windowKeeper = vm.envAddress("WINDOW_KEEPER");
        r.usdc = vm.envOr("USDC_ADDRESS", address(0));
        r.treasury = vm.envAddress("CLBR_TREASURY");
        r.ops = vm.envAddress("OPS_INSURANCE");
        r.buybackKeeper = vm.envAddress("BUYBACK_KEEPER");
        r.community = vm.envAddress("CLBR_COMMUNITY");
        r.team = vm.envAddress("CLBR_TEAM");
        r.distribution = vm.envAddress("CLBR_DISTRIBUTION");
        r.liquidity = vm.envAddress("CLBR_LIQUIDITY");
        r.maintenanceBps = vm.envOr("MAINTENANCE_BPS", uint256(1_000));
        r.maxFundingPerDay = vm.envOr("MAX_FUNDING_PER_DAY_1E18", uint256(1e15));
        if (block.chainid == MAINNET) require(r.usdc != address(0) && r.usdc.code.length > 0, "USDC_ADDRESS required on mainnet");
    }

    function uni() public view returns (Uni memory u) {
        u.router = vm.envOr("SWAP_ROUTER", address(0));
        u.permit2 = vm.envOr("PERMIT2", address(0));
        u.poolManager = vm.envOr("POOL_MANAGER", address(0));
        u.positionManager = vm.envOr("POSITION_MANAGER", address(0));
        u.fee = uint24(vm.envOr("CLBR_POOL_FEE", uint256(10_000)));
        u.tickSpacing = int24(int256(vm.envOr("CLBR_POOL_TICK_SPACING", uint256(200))));

        if (block.chainid == MAINNET) {
            require(u.router.code.length > 0, "SWAP_ROUTER has no code");
            require(u.permit2.code.length > 0, "PERMIT2 has no code");
            require(u.poolManager.code.length > 0 && u.positionManager.code.length > 0, "Uniswap v4 managers have no code");
        }
    }

    function tiers() public view returns (CLBRStaking.Tier[] memory t) {
        uint256[] memory minStakes = vm.envUint("STAKING_TIER_MIN", ",");
        uint256[] memory discounts = vm.envUint("STAKING_TIER_DISCOUNT_BPS", ",");
        require(minStakes.length == discounts.length, "tiers");
        t = new CLBRStaking.Tier[](minStakes.length);
        for (uint256 i; i < t.length; ++i) t[i] = CLBRStaking.Tier(minStakes[i], uint16(discounts[i]));
    }

    function run() external override {
        launch();
    }

    /// @notice the whole launch; returns the addresses (tests and the rehearsal read them)
    function launch() public returns (Out memory o) {
        require(block.chainid == TESTNET || block.chainid == MAINNET || block.chainid == TEST_ONLY, "chains 99801/99901/46630 only");
        if (block.chainid == MAINNET) require(vm.envOr("CONFIRM_MAINNET", uint256(0)) == MAINNET, "set CONFIRM_MAINNET=99901");
        timelockDelay(); // refuses a mainnet delay other than 48 hours before anything is sent
        postInterval(); // and a mainnet post interval other than 10 minutes
        unlockedGap(); // and a mainnet lock gap other than 1 hour
        Roles memory r = roles();
        Uni memory u = uni();
        CLBRStaking.Tier[] memory t = tiers();

        vm.startBroadcast();
        (, address deployer,) = vm.readCallers(); // the broadcasting account
        o = _deploy(r, u, t, deployer);
        vm.stopBroadcast();

        checkHandover(o, r, deployer);
        _log(o);
    }

    function _deploy(Roles memory r, Uni memory u, CLBRStaking.Tier[] memory t, address deployer) internal returns (Out memory o) {
        o.usdc = r.usdc == address(0) ? address(new TestnetUSDC()) : r.usdc;
        // 1. the timelock first: later contracts take it as owner from birth
        address[] memory proposers = new address[](1);
        proposers[0] = r.proposer;
        address[] memory executors = new address[](1);
        executors[0] = r.executor;
        o.timelock = new TimelockController(timelockDelay(), proposers, executors, address(0));
        // 2. $CLBR and its buckets
        o.clbr = new CLBRToken(deployer, SUPPLY);
        _buckets(o, r);
        // 3. the $CLBR suite (FeeRouter needs staking and buyback, not the engine)
        o.staking = new CLBRStaking(address(o.clbr), o.usdc, address(o.timelock), t);
        o.buyback = new BuybackBurn(o.usdc, address(o.clbr), _or(u.router), _or(u.permit2), r.buybackKeeper, u.fee, u.tickSpacing);
        o.feeRouter = new FeeRouter(o.usdc, r.ops, r.treasury, address(o.staking), address(o.buyback));
        o.votes = new PromotionVotes(address(o.staking), address(o.timelock));
        o.leagues = new FanLeagues(address(o.staking));
        // 4. the USDC/$CLBR pool, single-sided with the liquidity bucket
        o.positionId = _openPool(o, r, u);
        // 5. the oracle with both signers; the engine, owned by the deployer only for the rest of this run
        o.oracle = new ClubOracle(r.signerA, r.signerB, postInterval(), unlockedGap());
        o.impl = new PerpEngine();
        o.engine = PerpEngine(address(new ERC1967Proxy(address(o.impl), abi.encodeCall(PerpEngine.initialize, (o.usdc, address(o.oracle), address(o.feeRouter), deployer, r.maintenanceBps, r.maxFundingPerDay)))));
        o.pool = new LiquidityPool(o.usdc, address(o.engine), address(o.oracle), r.windowKeeper);
        o.engine.setPool(address(o.pool));
        o.marketsListed = _listMarkets(o.engine);
        o.engine.setStaking(address(o.staking));
        // 6. hand over: from here every change waits 48 hours (mainnet)
        o.engine.transferOwnership(address(o.timelock));
    }

    /// @dev a test chain without Uniswap still needs non-zero router and Permit2 in BuybackBurn: the
    ///      timelock stands in (it never swaps; the buyback is a mainnet feature, N-131)
    function _or(address a) internal view returns (address) {
        require(a != address(0) || block.chainid != MAINNET, "Uniswap address missing");
        return a == address(0) ? address(0xdead) : a;
    }

    function _buckets(Out memory o, Roles memory r) internal {
        uint64 start = uint64(block.timestamp);
        o.communityVesting = new VestingWallet(r.community, start, uint64(36 * MONTH));
        o.teamVesting = new VestingWallet(r.team, start + uint64(12 * MONTH), uint64(36 * MONTH));
        IERC20 c = IERC20(address(o.clbr));
        require(c.transfer(address(o.communityVesting), SUPPLY * COMMUNITY_BPS / 10_000), "community");
        require(c.transfer(r.treasury, SUPPLY * TREASURY_BPS / 10_000), "treasury");
        require(c.transfer(address(o.teamVesting), SUPPLY * TEAM_BPS / 10_000), "team");
        require(c.transfer(r.distribution, SUPPLY * DISTRIBUTION_BPS / 10_000), "distribution");
        require(c.transfer(address(o.timelock), SUPPLY * RESERVE_BPS / 10_000), "reserve");
        // the liquidity bucket stays with the deployer for step 4 of this run
    }

    function _openPool(Out memory o, Roles memory r, Uni memory u) internal returns (uint256 id) {
        IERC20 c = IERC20(address(o.clbr));
        uint256 bucket = SUPPLY * LIQUIDITY_BPS / 10_000;
        if (u.poolManager == address(0)) {
            // a test chain without Uniswap: the bucket goes to the liquidity wallet as it is
            require(c.transfer(r.liquidity, bucket), "liquidity");
            return 0;
        }
        PoolKey memory k = o.buyback.poolKey();
        // the plan for the order that applies (scripts/clbr-pool-plan.ts prints both)
        string memory sfx = k.currency0 == address(o.clbr) ? "_IF0" : "_IF1";
        u.startSqrtPriceX96 = uint160(vm.envUint(string.concat("CLBR_POOL_START_SQRT_PRICE_X96", sfx)));
        u.tickLower = int24(vm.envInt(string.concat("CLBR_POOL_TICK_LOWER", sfx)));
        u.tickUpper = int24(vm.envInt(string.concat("CLBR_POOL_TICK_UPPER", sfx)));
        u.liquidity = vm.envUint(string.concat("CLBR_POOL_LIQUIDITY", sfx));
        IPoolManagerInit(u.poolManager).initialize(k, u.startSqrtPriceX96);
        require(c.approve(u.permit2, bucket), "approve");
        IPermit2(u.permit2).approve(address(o.clbr), u.positionManager, uint160(bucket), uint48(block.timestamp + 1 hours));
        bool clbrIs0 = k.currency0 == address(o.clbr);
        bytes[] memory params = new bytes[](2);
        params[0] = abi.encode(k, u.tickLower, u.tickUpper, u.liquidity, clbrIs0 ? uint128(bucket) : uint128(0), clbrIs0 ? uint128(0) : uint128(bucket), r.liquidity, bytes(""));
        params[1] = abi.encode(k.currency0, k.currency1);
        id = IPositionManager(u.positionManager).nextTokenId();
        // MINT_POSITION (0x02), SETTLE_PAIR (0x0d): only $CLBR is paid in; the range is above the start price
        IPositionManager(u.positionManager).modifyLiquidities(abi.encode(abi.encodePacked(uint8(0x02), uint8(0x0d)), params), block.timestamp + 1 hours);
        IPermit2(u.permit2).approve(address(o.clbr), u.positionManager, 0, 0);
        require(c.approve(u.permit2, 0), "approve");
        // what the range did not take goes to the liquidity wallet as well
        uint256 rest = c.balanceOf(_broadcaster());
        if (rest > 0) require(c.transfer(r.liquidity, rest), "liquidity rest");
    }

    function _broadcaster() internal returns (address a) {
        (, a,) = vm.readCallers();
    }

    function _listMarkets(PerpEngine engine) internal returns (uint256 n) {
        string memory json = vm.readFile(string.concat(vm.projectRoot(), "/script/markets.json"));
        bytes32[] memory ids = vm.parseJsonBytes32Array(json, ".ids");
        bytes32[] memory sports = vm.parseJsonBytes32Array(json, ".sports");
        for (uint256 i; i < ids.length; i += 50) {
            uint256 k = ids.length - i < 50 ? ids.length - i : 50;
            bytes32[] memory a = new bytes32[](k);
            bytes32[] memory b = new bytes32[](k);
            for (uint256 j; j < k; ++j) (a[j], b[j]) = (ids[i + j], sports[i + j]);
            engine.listMarkets(a, b);
        }
        n = ids.length;
        if (listsTestMarket()) {
            bytes32[] memory tm = new bytes32[](TEST_MARKETS);
            bytes32[] memory ts = new bytes32[](TEST_MARKETS);
            for (uint256 m; m < TEST_MARKETS; ++m) (tm[m], ts[m]) = (keccak256(bytes(string.concat("test:e2e-", vm.toString(m + 1)))), keccak256("test"));
            engine.listMarkets(tm, ts);
            n += TEST_MARKETS;
        }
    }

    /// @notice read back on chain after the run: everything wired, the timelock owns every owned
    ///         contract and administers itself, the buckets are where N-131 puts them, and the
    ///         deployer holds no role and no $CLBR
    function checkHandover(Out memory o, Roles memory r, address deployer) public view {
        TimelockController tl = o.timelock;
        address t = address(tl);
        require(o.engine.owner() == t && o.staking.owner() == t && o.votes.owner() == t, "owner is not the timelock");
        require(tl.getMinDelay() == timelockDelay(), "timelock delay");
        require(tl.hasRole(tl.DEFAULT_ADMIN_ROLE(), t), "timelock does not administer itself");
        require(!tl.hasRole(tl.DEFAULT_ADMIN_ROLE(), deployer) && !tl.hasRole(tl.PROPOSER_ROLE(), deployer) && !tl.hasRole(tl.EXECUTOR_ROLE(), deployer) && !tl.hasRole(tl.CANCELLER_ROLE(), deployer), "deployer keeps a timelock role");
        require(tl.hasRole(tl.PROPOSER_ROLE(), r.proposer) && tl.hasRole(tl.EXECUTOR_ROLE(), r.executor), "timelock proposer or executor");
        require(o.engine.feeRecipient() == address(o.feeRouter), "fee recipient is not FeeRouter");
        require(address(o.engine.staking()) == address(o.staking), "engine staking");
        require(address(o.engine.pool()) == address(o.pool), "engine pool");
        require(address(o.engine.oracle()) == address(o.oracle), "engine oracle");
        require(o.oracle.signerA() == r.signerA && o.oracle.signerB() == r.signerB, "oracle signers");
        require(o.pool.windowKeeper() == r.windowKeeper, "window keeper");
        require(o.buyback.keeper() == r.buybackKeeper, "buyback keeper");
        IERC20 c = IERC20(address(o.clbr));
        require(o.clbr.totalSupply() == SUPPLY && c.balanceOf(deployer) == 0, "deployer keeps $CLBR");
        require(c.balanceOf(address(o.communityVesting)) == SUPPLY * COMMUNITY_BPS / 10_000 && o.communityVesting.owner() == r.community, "community vesting");
        require(c.balanceOf(address(o.teamVesting)) == SUPPLY * TEAM_BPS / 10_000 && o.teamVesting.owner() == r.team, "team vesting");
        require(c.balanceOf(r.treasury) >= SUPPLY * TREASURY_BPS / 10_000, "treasury");
        require(c.balanceOf(r.distribution) >= SUPPLY * DISTRIBUTION_BPS / 10_000, "distribution");
        require(c.balanceOf(t) == SUPPLY * RESERVE_BPS / 10_000, "reserve");
        require(deployer != r.signerA && deployer != r.signerB && deployer != r.windowKeeper && deployer != r.buybackKeeper && deployer != r.proposer && deployer != r.executor, "deployer doubles as a role key");
    }

    function _log(Out memory o) internal view {
        console.log("chain", block.chainid);
        console.log("USDC", o.usdc);
        console.log("Timelock", address(o.timelock));
        console.log("CLBRToken", address(o.clbr));
        console.log("VestingWallet community", address(o.communityVesting));
        console.log("VestingWallet team", address(o.teamVesting));
        console.log("CLBRStaking", address(o.staking));
        console.log("BuybackBurn", address(o.buyback));
        console.log("FeeRouter", address(o.feeRouter));
        console.log("PromotionVotes", address(o.votes));
        console.log("FanLeagues", address(o.leagues));
        console.log("ClubOracle", address(o.oracle));
        console.log("PerpEngine (proxy)", address(o.engine));
        console.log("PerpEngine (impl)", address(o.impl));
        console.log("LiquidityPool", address(o.pool));
        console.log("USDC/CLBR v4 position id", o.positionId);
        console.log("timelock delay seconds", o.timelock.getMinDelay());
        console.log("markets listed", o.marketsListed);
        console.log("handover checked: the timelock owns everything, the deployer holds no role and no CLBR");
    }
}
