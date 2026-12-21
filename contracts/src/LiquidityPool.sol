// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ILiquidityPool} from "./interfaces/IClubora.sol";

interface IEngineForPool {
    function traderClaim() external view returns (int256);
    function netExposure(bytes32 clubId) external view returns (int256);
    function activeClubs() external view returns (bytes32[] memory);
    function totalCollateral() external view returns (uint256);
}

interface IOracleResultId {
    function lastResultId(bytes32 clubId) external view returns (uint64);
    function locked(bytes32 clubId) external view returns (bool);
    function lockOf(bytes32 clubId) external view returns (uint64 start, uint64 end, uint64 nonce, uint64 lastEnd);
}

/// @title LiquidityPool (B§7): the counterparty to all Tier-2 positions. Non-upgradeable.
/// @notice Withdrawals are never paused. A request made while a live-result window is open for a
///         club where the pool holds exposure is queued and settles once that club's result has
///         posted and its price has converged, at that NAV (anti front-running). A window is opened
///         for at most 15 minutes; while ClubOracle keeps the club's match lock (released when the
///         price has converged, at most 6 days) it stays open (SPEC_NOTES N-111), so a result that
///         moves more than one 15% step is fully priced before a queued request settles. A queued
///         request waits for every window open when it was made, on any club the pool is exposed to
///         (N-113), not just one of them.
///         Deposits are priced at the marked value (cash, less what traders are owed or plus what
///         they owe, up to the margin the engine holds), and refused while a result is known but not
///         yet priced: a window open, or a match lock, on a club where the pool holds exposure
///         (SPEC_NOTES N-133). Withdrawals stay as above and are never refused.
contract LiquidityPool is ILiquidityPool, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant MAX_WINDOW = 15 minutes;
    /// @notice the most windows tracked at once (open, or closed and not yet pruned), so a withdrawal
    ///         never scans more than this many, however long the pool sits idle (N-114)
    uint256 public constant MAX_TRACKED_WINDOWS = 128;
    /// @notice tracked windows each openWindow checks for pruning (from a rotating cursor)
    uint256 public constant PRUNE_PER_OPEN = 8;
    uint256 internal constant VIRTUAL_SHARES = 1e6; // first-depositor inflation guard
    uint256 internal constant VIRTUAL_ASSETS = 1;
    /// @notice deposits are refused once a share is worth less than 1e-12 USDC units (a millionth of
    ///         the first deposit's price): the pool's cash is then (almost) all owed to traders, so a
    ///         deposit would only back their claims, and share counts would grow without bound (N-115)
    uint256 public constant MIN_NAV_PER_SHARE_INV = 1e12;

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
    uint256[] internal openWindows; // ids, pruned lazily; never more than MAX_TRACKED_WINDOWS
    uint256 internal pruneCursor;

    struct Request {
        address owner;
        uint256 shares;
        uint256 windowId; // the last window when the request was made: it waits for every window up to it (N-113)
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
    error TooManyWindows();
    error SharePriceTooLow();
    error WindowOpen();
    error MatchLocked();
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

    /// @notice The value new deposits are priced at (N-133): cash less what traders are owed, or plus
    ///         what they owe (their unrealised losses, at most the margin the engine holds), so a deposit
    ///         just before a loss is realised buys at the value that already counts it. Redemptions keep
    ///         the cautious nav(), so a deposit and an immediate redemption never gain.
    function depositNav() public view returns (uint256) {
        uint256 bal = usdc.balanceOf(address(this));
        int256 claim = engine.traderClaim();
        if (claim >= 0) return uint256(claim) >= bal ? 0 : bal - uint256(claim);
        uint256 due = uint256(-claim);
        uint256 held = engine.totalCollateral();
        return bal + (due < held ? due : held);
    }

    /// @inheritdoc ILiquidityPool
    /// @dev refused while a result window is open, or a match lock holds, on a club where the pool
    ///      holds exposure: the result is then public but not yet in the price (N-133)
    function deposit(uint256 amount) external nonReentrant returns (uint256 shares) {
        if (_blockingWindow()) revert WindowOpen();
        if (_lockedExposure()) revert MatchLocked();
        uint256 n = depositNav();
        if (totalShares > 0 && n * MIN_NAV_PER_SHARE_INV < totalShares) revert SharePriceTooLow();
        shares = Math.mulDiv(amount, totalShares + VIRTUAL_SHARES, n + VIRTUAL_ASSETS);
        // slither-disable-next-line incorrect-equality -- intended zero check, reviewed (SECURITY.md, Slither triage)
        if (shares == 0) revert Shares();
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        totalShares += shares;
        sharesOf[msg.sender] += shares;
        emit Deposit(msg.sender, amount, shares);
    }

    /// @inheritdoc ILiquidityPool
    function requestWithdraw(uint256 shares) external nonReentrant {
        if (shares == 0 || sharesOf[msg.sender] < shares) revert Shares();
        if (!_blockingWindow()) {
            _redeem(msg.sender, shares, false);
            return;
        }
        uint256 wid = windows.length - 1; // waits for every window open now (N-113)
        sharesOf[msg.sender] -= shares;
        escrowedShares += shares;
        requests.push(Request(msg.sender, shares, wid, false));
        emit WithdrawQueued(requests.length - 1, msg.sender, shares, wid);
    }

    /// @notice Settles a queued request once every window open when it was made has closed (on the
    ///         clubs where the pool still holds exposure). Callable by anyone.
    function processWithdraw(uint256 requestId) external nonReentrant {
        Request storage r = requests[requestId];
        if (r.done) revert Done();
        if (!withdrawReady(requestId)) revert WindowOpen();
        r.done = true;
        escrowedShares -= r.shares;
        sharesOf[r.owner] += r.shares;
        _redeem(r.owner, r.shares, true);
    }

    /// @notice Opens a live-result window for a club (≤ 15 minutes, around full time).
    function openWindow(bytes32 clubId, uint64 endsAt) external returns (uint256 id) {
        if (msg.sender != windowKeeper) revert NotKeeper();
        if (endsAt <= block.timestamp || endsAt > block.timestamp + MAX_WINDOW) revert BadWindow();
        _prune(PRUNE_PER_OPEN);
        if (openWindows.length >= MAX_TRACKED_WINDOWS) revert TooManyWindows(); // prune(n) first
        windows.push(Window(clubId, endsAt, oracle.lastResultId(clubId)));
        id = windows.length - 1;
        openWindows.push(id);
        emit WindowOpened(id, clubId, endsAt);
    }

    /// @notice A window closes when the club's next result posts or at its end time, and never
    ///         while the club's match lock holds (until its price has converged; N-111). Only the
    ///         lock that began before the window's end holds it: the club's next match does not
    ///         open it again (N-113).
    function windowClosed(uint256 id) public view returns (bool) {
        Window memory w = windows[id];
        if (oracle.locked(w.clubId)) {
            // slither-disable-next-line unused-return -- unneeded return value, reviewed (SECURITY.md, Slither triage)
            (uint64 start,,,) = oracle.lockOf(w.clubId);
            if (start <= w.endsAt) return false;
        }
        return block.timestamp >= w.endsAt || oracle.lastResultId(w.clubId) > w.resultIdAtOpen;
    }

    /// @notice Whether a queued request can settle: no window up to its last window is still open
    ///         on a club where the pool holds exposure (N-113).
    function withdrawReady(uint256 requestId) public view returns (bool) {
        Request memory r = requests[requestId];
        for (uint256 i; i < openWindows.length; ++i) {
            uint256 id = openWindows[i];
            if (id > r.windowId || windowClosed(id)) continue;
            if (engine.netExposure(windows[id].clubId) != 0) return false;
        }
        return true;
    }

    /// @notice Removes closed windows from the tracked list, checking at most `maxChecks` entries
    ///         (≤ MAX_TRACKED_WINDOWS). Callable by anyone; returns how many were removed (N-114).
    function prune(uint256 maxChecks) external returns (uint256 removed) {
        return _prune(maxChecks > MAX_TRACKED_WINDOWS ? MAX_TRACKED_WINDOWS : maxChecks);
    }

    /// @notice how many windows are tracked (open, or closed and not yet pruned)
    function trackedWindows() external view returns (uint256) {
        return openWindows.length;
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
        uint256 amount = Math.mulDiv(shares, nav() + VIRTUAL_ASSETS, totalShares + VIRTUAL_SHARES);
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

    /// @dev checks up to `budget` tracked windows from a rotating cursor and removes the closed ones
    function _prune(uint256 budget) internal returns (uint256 removed) {
        uint256 i = pruneCursor;
        while (budget > 0 && openWindows.length > 0) {
            if (i >= openWindows.length) i = 0;
            uint256 id = openWindows[i];
            if (windowClosed(id)) {
                openWindows[i] = openWindows[openWindows.length - 1];
                openWindows.pop();
                ++removed;
            } else {
                ++i;
            }
            --budget;
        }
        pruneCursor = i;
    }

    /// @dev whether a club the pool holds exposure on is under its match lock (N-133). Bounded by the
    ///      engine's active clubs (clubs with open positions), which traderClaim() already walks.
    function _lockedExposure() internal view returns (bool) {
        bytes32[] memory clubs = engine.activeClubs();
        for (uint256 i; i < clubs.length; ++i) {
            if (oracle.locked(clubs[i]) && engine.netExposure(clubs[i]) != 0) return true;
        }
        return false;
    }

    /// @dev whether a window is open on a club where the pool holds exposure; prunes closed windows
    function _blockingWindow() internal returns (bool found) {
        uint256 i = 0;
        while (i < openWindows.length) {
            uint256 id = openWindows[i];
            if (windowClosed(id)) {
                openWindows[i] = openWindows[openWindows.length - 1];
                openWindows.pop();
                continue;
            }
            if (engine.netExposure(windows[id].clubId) != 0) found = true;
            ++i;
        }
    }
}
