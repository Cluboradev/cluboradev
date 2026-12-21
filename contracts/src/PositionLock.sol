// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @dev the Uniswap v4 PositionManager call this lock makes
interface IPositionManagerForLock {
    function modifyLiquidities(bytes calldata unlockData, uint256 deadline) external payable;
}

/// @title PositionLock (SPEC_NOTES N-134): holds the USDC/$CLBR Uniswap v4 position for good.
/// @notice The launch mints the pool position straight to this contract. Nothing in it can move the
///         position NFT or take liquidity out: it has no owner, no admin, no upgrade, no transfer and
///         no call other than collecting the trading fees the position has collected, which always go to
///         the fixed fee recipient (the treasury). Collecting is a liquidity decrease of exactly zero,
///         so the pool's depth never changes. Anyone may call it.
contract PositionLock {
    /// v4 periphery action codes (Actions.sol)
    uint8 internal constant DECREASE_LIQUIDITY = 0x01;
    uint8 internal constant TAKE_PAIR = 0x11;

    IPositionManagerForLock public immutable positionManager;
    address public immutable currency0;
    address public immutable currency1;
    address public immutable feeRecipient;

    event FeesCollected(uint256 indexed tokenId, address indexed to);

    constructor(address _positionManager, address _currency0, address _currency1, address _feeRecipient) {
        require(_positionManager != address(0) && _currency0 != address(0) && _currency1 != address(0) && _feeRecipient != address(0), "zero");
        require(_currency0 < _currency1, "order");
        positionManager = IPositionManagerForLock(_positionManager);
        currency0 = _currency0;
        currency1 = _currency1;
        feeRecipient = _feeRecipient;
    }

    /// @notice Sends the trading fees a locked position holds to the fee recipient. Liquidity is
    ///         decreased by exactly 0, so nothing but trading fees can leave. Callable by anyone.
    function collectFees(uint256 tokenId) external {
        bytes[] memory params = new bytes[](2);
        params[0] = abi.encode(tokenId, uint256(0), uint128(0), uint128(0), bytes(""));
        params[1] = abi.encode(currency0, currency1, feeRecipient);
        positionManager.modifyLiquidities(abi.encode(abi.encodePacked(DECREASE_LIQUIDITY, TAKE_PAIR), params), block.timestamp);
        emit FeesCollected(tokenId, feeRecipient);
    }

    /// @notice accepts an NFT sent with a receiver check (the v4 mint itself does not call this); once here
    ///         it can never leave
    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC721Received.selector;
    }
}
