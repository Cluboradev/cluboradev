// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ILiquidityPool} from "./interfaces/IClubora.sol";

interface IEngineForPool {
    function traderClaim() external view returns (int256);
    function netExposure(bytes32 clubId) external view returns (int256);
}

interface IOracleResultId {
    function lastResultId(bytes32 clubId) external view returns (uint64);
}

/// @title LiquidityPool (B§7): the counterparty to all Tier-2 positions. Non-upgradeable.
/// @notice Withdrawals are never paused. A request made while a live-result window is open for a
///         club where the pool holds exposure is queued and settles right after that club's
///         result posts, at the post-result NAV (anti front-running). A window lasts at most
///         15 minutes, so every request becomes processable within 15 minutes.
contract LiquidityPool is ILiquidityPool, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant MAX_WINDOW = 15 minutes;
    uint256 internal constant VIRTUAL_SHARES = 1e6; // first-depositor inflation guard
    uint256 internal constant VIRTUAL_ASSETS = 1;

    IERC20 public immutable usdc;
    IEngineForPool public immutable engine;
    IOracleResultId public immutable oracle;
    address public immutable windowKeeper;

    uint256 public totalShares;
    mapping(address => uint256) public sharesOf;
    uint256 public escrowedShares;

    struct Window {
        bytes32 clubId;
        uint64 endsAt;
        uint64 resultIdAtOpen;
    }
    Window[] public windows;
    uint256[] internal openWindows; // ids, pruned lazily

    struct Request {
        address owner;
        uint256 shares;
        uint256 windowId;
        bool done;
    }
    Request[] public requests;

    event Deposit(address indexed lp, uint256 usdc, uint256 shares);
    event Withdraw(address indexed lp, uint256 shares, uint256 usdc);
    event WithdrawQueued(uint256 indexed requestId, address indexed lp, uint256 shares, uint256 windowId);
    event WindowOpened(uint256 indexed windowId, bytes32 indexed clubId, uint64 endsAt);
    event ProfitPaid(address indexed to, uint256 owed, uint256 paid);

    error NotEngine();
    error NotKeeper();
    error BadWindow();
    error WindowOpen();
    error Shares();
    error Done();

    constructor(address _usdc, address _engine, address _oracle, address _windowKeeper) {
        require(_usdc != address(0) && _engine != address(0) && _oracle != address(0) && _windowKeeper != address(0), "zero");
        usdc = IERC20(_usdc);
        engine = IEngineForPool(_engine);
        oracle = IOracleResultId(_oracle);
        windowKeeper = _windowKeeper;
    }

    /// @inheritdoc ILiquidityPool
    /// @dev unrealised trader profits reduce NAV; unrealised trader losses count only once
    ///      realised, so NAV never exceeds the cash held (N-042).
    function nav() public view returns (uint256) {
        uint256 bal = usdc.balanceOf(address(this));
        int256 claim = engine.traderClaim();
        if (claim <= 0) return bal;
        return uint256(claim) >= bal ? 0 : bal - uint256(claim);
    }

    /// @inheritdoc ILiquidityPool
    function deposit(uint256 amount) external nonReentrant returns (uint256 shares) {
        shares = amount * (totalShares + VIRTUAL_SHARES) / (nav() + VIRTUAL_ASSETS);
        if (shares == 0) revert Shares();
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        totalShares += shares;
        sharesOf[msg.sender] += shares;
        emit Deposit(msg.sender, amount, shares);
    }

    /// @inheritdoc ILiquidityPool
    function requestWithdraw(uint256 shares) external nonReentrant {
        if (shares == 0 || sharesOf[msg.sender] < shares) revert Shares();
        (bool queued, uint256 wid) = _blockingWindow();
        if (!queued) {
            _redeem(msg.sender, shares, false);
            return;
        }
        sharesOf[msg.sender] -= shares;
        escrowedShares += shares;
        requests.push(Request(msg.sender, shares, wid, false));
        emit WithdrawQueued(requests.length - 1, msg.sender, shares, wid);
    }

    /// @notice Settles a queued request once its window has closed. Callable by anyone.
    function processWithdraw(uint256 requestId) external nonReentrant {
        Request storage r = requests[requestId];
        if (r.done) revert Done();
        if (!windowClosed(r.windowId)) revert WindowOpen();
        r.done = true;
        escrowedShares -= r.shares;
        sharesOf[r.owner] += r.shares;
        _redeem(r.owner, r.shares, true);
    }

    /// @notice Opens a live-result window for a club (≤ 15 minutes, around full time).
    function openWindow(bytes32 clubId, uint64 endsAt) external returns (uint256 id) {
        if (msg.sender != windowKeeper) revert NotKeeper();
        if (endsAt <= block.timestamp || endsAt > block.timestamp + MAX_WINDOW) revert BadWindow();
        windows.push(Window(clubId, endsAt, oracle.lastResultId(clubId)));
        id = windows.length - 1;
        openWindows.push(id);
        emit WindowOpened(id, clubId, endsAt);
    }

    /// @notice A window closes when the club's next result posts or at its end time.
    function windowClosed(uint256 id) public view returns (bool) {
        Window memory w = windows[id];
        return block.timestamp >= w.endsAt || oracle.lastResultId(w.clubId) > w.resultIdAtOpen;
    }

    /// @notice Engine pays trader profits from the pool, up to the cash it holds (N-042).
    function payProfit(address to, uint256 amount) external returns (uint256 paid) {
        if (msg.sender != address(engine)) revert NotEngine();
        uint256 bal = usdc.balanceOf(address(this));
        paid = amount <= bal ? amount : bal;
        if (paid > 0) usdc.safeTransfer(to, paid);
        emit ProfitPaid(to, amount, paid);
    }

    function requestCount() external view returns (uint256) {
        return requests.length;
    }

    function previewRedeem(uint256 shares) public view returns (uint256) {
        uint256 amount = shares * (nav() + VIRTUAL_ASSETS) / (totalShares + VIRTUAL_SHARES);
        uint256 bal = usdc.balanceOf(address(this));
        return amount <= bal ? amount : bal;
    }

    // ───────────────────────── internals ─────────────────────────

    function _redeem(address lp, uint256 shares, bool) internal {
        uint256 amount = previewRedeem(shares);
        sharesOf[lp] -= shares;
        totalShares -= shares;
        if (amount > 0) usdc.safeTransfer(lp, amount);
        emit Withdraw(lp, shares, amount);
    }

    /// @dev latest-ending open window on a club where the pool holds exposure
    function _blockingWindow() internal returns (bool, uint256) {
        bool found;
        uint256 best;
        uint64 bestEnd;
        uint256 i;
        while (i < openWindows.length) {
            uint256 id = openWindows[i];
            if (windowClosed(id)) {
                openWindows[i] = openWindows[openWindows.length - 1];
                openWindows.pop();
                continue;
            }
            Window memory w = windows[id];
            if (engine.netExposure(w.clubId) != 0 && (!found || w.endsAt > bestEnd)) {
                found = true;
                best = id;
                bestEnd = w.endsAt;
            }
            ++i;
        }
        return (found, best);
    }
}
