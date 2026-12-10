// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IBurnable {
    function burn(uint256 amount) external;
}

/// @title BuybackBurn: receives the 5% buyback-and-burn share (USDC), buys $CLBR through one swap
///        router fixed at deployment, and burns every $CLBR it holds. Non-upgradeable (N-074).
contract BuybackBurn is ReentrancyGuard {
    using SafeERC20 for IERC20;

    IERC20 public immutable usdc;
    IERC20 public immutable clbr;
    address public immutable router;
    address public immutable keeper;

    event Bought(uint256 usdcIn, uint256 clbrOut);
    event Burned(uint256 amount);

    constructor(address _usdc, address _clbr, address _router, address _keeper) {
        require(_usdc != address(0) && _clbr != address(0) && _router != address(0) && _keeper != address(0), "zero");
        (usdc, clbr, router, keeper) = (IERC20(_usdc), IERC20(_clbr), _router, _keeper);
    }

    /// @notice swap `usdcIn` for at least `minOut` $CLBR through the fixed router, then burn
    function buyAndBurn(uint256 usdcIn, uint256 minOut, bytes calldata routerCall) external nonReentrant {
        require(msg.sender == keeper, "keeper");
        uint256 before = clbr.balanceOf(address(this));
        usdc.forceApprove(router, usdcIn);
        (bool ok,) = router.call(routerCall);
        require(ok, "swap");
        usdc.forceApprove(router, 0);
        uint256 out = clbr.balanceOf(address(this)) - before;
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
