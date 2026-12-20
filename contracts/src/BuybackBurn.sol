// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IBurnable {
    function burn(uint256 amount) external;
}

/// @dev Uniswap's Permit2 (the Universal Router pulls tokens through it)
interface IPermit2 {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
}

/// @dev Uniswap's Universal Router (live on Elysium mainnet; SPEC_NOTES N-131)
interface IUniversalRouter {
    function execute(bytes calldata commands, bytes[] calldata inputs, uint256 deadline) external payable;
}

/// @dev Uniswap v4 pool key (v4-core PoolKey; currencies sorted, currency0 < currency1)
struct PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

/// @dev v4-periphery IV4Router.ExactInputSingleParams as the Universal Router live on Elysium decodes
///      it: a per-hop price limit sits before hookData (0 = none; checked against the live router on
///      a fork of 99901, N-131). The minimum output below is the limit that counts.
struct ExactInputSingleParams {
    PoolKey poolKey;
    bool zeroForOne;
    uint128 amountIn;
    uint128 amountOutMinimum;
    uint256 minHopPriceX36;
    bytes hookData;
}

/// @title BuybackBurn: receives the 5% buyback-and-burn share (USDC), buys $CLBR in the USDC/$CLBR
///        Uniswap v4 pool through the Universal Router, and burns every $CLBR it holds.
///        Non-upgradeable (N-074). Router, Permit2, pool and keeper are fixed at deployment.
/// @notice SPEC_NOTES N-097, N-131: the swap is built here (exact input USDC → $CLBR in the one
///         fixed pool, output taken by this contract), so the keeper chooses only the amount and
///         the minimum out and can never direct the output elsewhere. A buy spends at most 10% of
///         the USDC held and runs at most once an hour, which bounds what a compromised keeper
///         could lose to a sandwiched swap.
contract BuybackBurn is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant MAX_SPEND_PCT = 10;
    uint256 public constant MIN_INTERVAL = 1 hours;

    // Universal Router command and v4 router actions (Uniswap's Commands.sol / Actions.sol)
    bytes1 internal constant V4_SWAP = 0x10;
    uint8 internal constant SWAP_EXACT_IN_SINGLE = 0x06;
    uint8 internal constant SETTLE_ALL = 0x0c;
    uint8 internal constant TAKE_ALL = 0x0f;

    IERC20 public immutable usdc;
    IERC20 public immutable clbr;
    address public immutable router;
    address public immutable permit2;
    address public immutable keeper;
    uint24 public immutable poolFee;
    int24 public immutable poolTickSpacing;
    uint256 public lastBuyAt;

    event Bought(uint256 usdcIn, uint256 clbrOut);
    event Burned(uint256 amount);

    constructor(address _usdc, address _clbr, address _router, address _permit2, address _keeper, uint24 _fee, int24 _tickSpacing) {
        require(_usdc != address(0) && _clbr != address(0) && _router != address(0) && _permit2 != address(0) && _keeper != address(0), "zero");
        require(_usdc != _clbr && _tickSpacing > 0, "pool");
        (usdc, clbr, router, permit2, keeper, poolFee, poolTickSpacing) = (IERC20(_usdc), IERC20(_clbr), _router, _permit2, _keeper, _fee, _tickSpacing);
    }

    /// @notice the one pool the buyback trades in: USDC/$CLBR, no hooks
    function poolKey() public view returns (PoolKey memory k) {
        (address a, address b) = address(usdc) < address(clbr) ? (address(usdc), address(clbr)) : (address(clbr), address(usdc));
        k = PoolKey(a, b, poolFee, poolTickSpacing, address(0));
    }

    /// @notice swap `usdcIn` for at least `minOut` $CLBR in the fixed pool, then burn; returns what
    ///         was bought (the keeper simulates this call for its quote)
    function buyAndBurn(uint256 usdcIn, uint256 minOut) external nonReentrant returns (uint256 out) {
        require(msg.sender == keeper, "keeper");
        require(lastBuyAt == 0 || block.timestamp >= lastBuyAt + MIN_INTERVAL, "too soon");
        require(usdcIn > 0 && usdcIn * 100 <= usdc.balanceOf(address(this)) * MAX_SPEND_PCT, "amount");
        require(minOut > 0 && usdcIn <= type(uint128).max && minOut <= type(uint128).max, "minOut");
        lastBuyAt = block.timestamp;
        uint256 before = clbr.balanceOf(address(this));

        PoolKey memory k = poolKey();
        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(ExactInputSingleParams(k, k.currency0 == address(usdc), uint128(usdcIn), uint128(minOut), 0, ""));
        params[1] = abi.encode(address(usdc), usdcIn);
        params[2] = abi.encode(address(clbr), minOut);
        bytes[] memory inputs = new bytes[](1);
        inputs[0] = abi.encode(abi.encodePacked(SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE_ALL), params);

        usdc.forceApprove(permit2, usdcIn);
        // slither-disable-next-line reentrancy-balance -- reviewed (SECURITY.md, Slither triage)
        IPermit2(permit2).approve(address(usdc), router, uint160(usdcIn), uint48(block.timestamp));
        // slither-disable-next-line reentrancy-balance -- reviewed (SECURITY.md, Slither triage)
        IUniversalRouter(router).execute(abi.encodePacked(V4_SWAP), inputs, block.timestamp);
        usdc.forceApprove(permit2, 0);
        // slither-disable-next-line reentrancy-balance -- reviewed (SECURITY.md, Slither triage)
        IPermit2(permit2).approve(address(usdc), router, 0, 0);

        out = clbr.balanceOf(address(this)) - before;
        require(out >= minOut, "slippage");
        emit Bought(usdcIn, out);
        burnAll();
    }

    /// @notice burns any $CLBR held (anyone may call)
    function burnAll() public {
        uint256 bal = clbr.balanceOf(address(this));
        if (bal > 0) {
            IBurnable(address(clbr)).burn(bal);
            emit Burned(bal);
        }
    }
}
