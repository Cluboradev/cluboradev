// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import {ReentrancyGuardUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";
import {IPerpEngine, IClubOracle} from "./interfaces/IClubora.sol";

interface IStakingDiscount {
    function feeDiscountBps(address user) external view returns (uint256);
}

interface IPoolForEngine {
    function nav() external view returns (uint256);
    function payProfit(address to, uint256 amount) external returns (uint256 paid);
}

/// @title PerpEngine (B§7): Tier-2 pool-vs-trader perpetuals on Elysium.
/// @notice UUPS-upgradeable; the owner is a TimelockController with a 48-hour delay (B§7).
///         Leverage ≤ 2x, opening fee 0.08%, keeper liquidations with a 1% bounty of remaining
///         margin, skew-based funding, pool net exposure ≤ 2% of NAV per club and ≤ 25% per sport.
///         New opens pause for a club in HOLD. Owner-approved change (SPEC_NOTES N-091): while
///         ClubOracle marks a club locked (scheduled kickoff until its result is applied and the
///         price has converged) the engine accepts no new positions on it, and a close requested
///         then is queued and settles after the lock at the post-result price. Liquidations are
///         never paused. Admin parameters have floors and ceilings (N-094).
contract PerpEngine is IPerpEngine, Initializable, UUPSUpgradeable, OwnableUpgradeable, ReentrancyGuardUpgradeable {
    using SafeERC20 for IERC20;

    uint256 public constant BPS = 10_000;
    uint256 public constant MAX_LEVERAGE_1E2 = 200; // 2x
    uint256 public constant OPEN_FEE_BPS = 8; // 0.08%
    uint256 public constant LIQUIDATION_BOUNTY_BPS = 100; // 1% of remaining margin
    uint256 public constant MAX_CLUB_EXPOSURE_BPS = 200; // 2% of pool NAV
    uint256 public constant MAX_SPORT_EXPOSURE_BPS = 2_500; // 25% of pool NAV
    uint256 internal constant VALUE_SCALE = 1e20; // size(1e18) * px(1e8) / 1e20 = USDC(1e6)
    uint256 internal constant FUNDING_SCALE = 1e38; // size(1e18) * index(1e18 * 1e8 * s) / 1e38 = USDC
    uint256 public constant MIN_MAINTENANCE_BPS = 200; // 2% of notional
    uint256 public constant MAX_MAINTENANCE_BPS = 2_500; // 25% of notional
    uint256 public constant MAX_FUNDING_PER_DAY_1E18 = 1e16; // 1% per day at full skew

    IERC20 public usdc;
    IClubOracle public oracle;
    IPoolForEngine public pool;
    address public feeRecipient;
    uint256 public maintenanceBps; // N-039
    uint256 public maxFundingPerDay1e18; // N-040

    struct Market {
        bool listed;
        bytes32 sport;
        uint256 longSize;
        uint256 shortSize;
        uint256 longCost; // Σ entry notional (USDC)
        uint256 shortCost;
        int256 longFundingBase; // Σ size_i · entryIndex_i
        int256 shortFundingBase;
        int256 fundingIdx;
        uint64 lastFunding;
    }

    struct Position {
        address owner;
        bytes32 clubId;
        bool long;
        uint256 collateral;
        uint256 size;
        uint256 entryNotional;
        int256 entryFunding;
    }

    mapping(bytes32 => Market) public markets;
    mapping(uint256 => Position) public positions;
    uint256 public nextPosId;
    uint256 public totalCollateral;
    bytes32[] internal active;
    mapping(bytes32 => uint256) internal activeIdx; // 1-based

    event MarketListed(bytes32 indexed clubId, bytes32 indexed sport);
    event Opened(uint256 indexed posId, address indexed owner, bytes32 indexed clubId, bool long, uint256 collateral, uint256 size, uint256 notional, uint256 fee);
    event Closed(uint256 indexed posId, int256 equity, uint256 paid);
    event Liquidated(uint256 indexed posId, address indexed keeper, uint256 remaining, uint256 bounty);
    event CloseQueued(uint256 indexed posId, address indexed owner, bytes32 indexed clubId);

    error Leverage();
    error Held();
    error NoPrice();
    error NotListed();
    error ClubExposure();
    error SportExposure();
    error NotOwner();
    error NotLiquidatable();
    error Unknown();
    error Locked();
    error Queued();
    error NotQueued();
    error BadParam();

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(address _usdc, address _oracle, address _feeRecipient, address _owner, uint256 _maintenanceBps, uint256 _maxFundingPerDay1e18) external initializer {
        __Ownable_init(_owner);
        __ReentrancyGuard_init();
        if (_usdc == address(0)) revert BadParam();
        usdc = IERC20(_usdc);
        _setParams(_oracle, _feeRecipient, _maintenanceBps, _maxFundingPerDay1e18);
        nextPosId = 1;
    }

    // ───────────────────────── admin (owner = 48 h timelock after deployment) ─────────────────────────

    function setPool(address _pool) external onlyOwner {
        require(address(pool) == address(0) && _pool != address(0), "pool set");
        pool = IPoolForEngine(_pool);
    }

    function listMarkets(bytes32[] calldata clubIds, bytes32[] calldata sports) external onlyOwner {
        require(clubIds.length == sports.length, "len");
        for (uint256 i; i < clubIds.length; ++i) {
            markets[clubIds[i]].listed = true;
            markets[clubIds[i]].sport = sports[i];
            emit MarketListed(clubIds[i], sports[i]);
        }
    }

    function setParams(address _oracle, address _feeRecipient, uint256 _maintenanceBps, uint256 _maxFundingPerDay1e18) external onlyOwner {
        _setParams(_oracle, _feeRecipient, _maintenanceBps, _maxFundingPerDay1e18);
    }

    /// @dev floors and ceilings (N-094): no zero oracle or fee recipient, maintenance 2%..25% of
    ///      notional, funding at most 1% per day at full skew
    function _setParams(address _oracle, address _feeRecipient, uint256 _maintenanceBps, uint256 _maxFundingPerDay1e18) internal {
        if (_oracle == address(0) || _feeRecipient == address(0)) revert BadParam();
        if (_maintenanceBps < MIN_MAINTENANCE_BPS || _maintenanceBps > MAX_MAINTENANCE_BPS) revert BadParam();
        if (_maxFundingPerDay1e18 > MAX_FUNDING_PER_DAY_1E18) revert BadParam();
        oracle = IClubOracle(_oracle);
        feeRecipient = _feeRecipient;
        maintenanceBps = _maintenanceBps;
        maxFundingPerDay1e18 = _maxFundingPerDay1e18;
    }

    function setStaking(address _staking) external onlyOwner {
        staking = IStakingDiscount(_staking);
    }

    /// @notice opening fee: 0.08% of notional, cut by the trader's staking tier
    function openingFee(address trader, uint256 collateral, uint256 leverage1e2) public view returns (uint256 fee) {
        // slither-disable-next-line divide-before-multiply -- rounding of a few base units, reviewed (SECURITY.md, Slither triage)
        fee = collateral * leverage1e2 * OPEN_FEE_BPS / (100 * BPS);
        if (address(staking) != address(0)) {
            uint256 d = staking.feeDiscountBps(trader);
            // slither-disable-next-line divide-before-multiply -- rounding of a few base units, reviewed (SECURITY.md, Slither triage)
            fee = fee * (BPS - (d > BPS ? BPS : d)) / BPS;
        }
    }

    function _authorizeUpgrade(address) internal override onlyOwner {}

    // ───────────────────────── trading ─────────────────────────

    /// @inheritdoc IPerpEngine
    function open(bytes32 clubId, bool long, uint256 collateral, uint256 leverage1e2) external nonReentrant returns (uint256 posId) {
        if (leverage1e2 == 0 || leverage1e2 > MAX_LEVERAGE_1E2) revert Leverage();
        Market storage m = markets[clubId];
        if (!m.listed) revert NotListed();
        // slither-disable-next-line unused-return -- unneeded return value, reviewed (SECURITY.md, Slither triage)
        (uint256 px,, bool held) = oracle.priceOf(clubId);
        if (held) revert Held();
        if (px == 0) revert NoPrice();
        if (oracle.locked(clubId)) revert Locked();
        _accrue(clubId, m, px);

        uint256 fee = openingFee(msg.sender, collateral, leverage1e2);
        uint256 margin = collateral - fee;
        // slither-disable-next-line divide-before-multiply -- rounding of a few base units, reviewed (SECURITY.md, Slither triage)
        uint256 notional = margin * leverage1e2 / 100;
        // slither-disable-next-line divide-before-multiply -- rounding of a few base units, reviewed (SECURITY.md, Slither triage)
        uint256 size = notional * VALUE_SCALE / px;
        require(size > 0, "size");

        usdc.safeTransferFrom(msg.sender, address(this), collateral);
        if (fee > 0) usdc.safeTransfer(feeRecipient, fee);
        _addWithinLimits(clubId, m, long, size, notional, px);

        posId = nextPosId++;
        positions[posId] = Position(msg.sender, clubId, long, margin, size, notional, m.fundingIdx);
        totalCollateral += margin;
        emit Opened(posId, msg.sender, clubId, long, margin, size, notional, fee);
    }

    /// @dev pool limits (B§7): a new open may not take net exposure past 2% of NAV for the club
    ///      or 25% for the sport, unless it reduces that exposure.
    function _addWithinLimits(bytes32 clubId, Market storage m, bool long, uint256 size, uint256 notional, uint256 px) internal {
        uint256 navBefore = pool.nav();
        int256 clubNetBefore = _netValue(m, px);
        int256 sportNetBefore = _sportNet(m.sport);
        int256 base = int256(size) * m.fundingIdx;
        if (long) {
            m.longSize += size;
            m.longCost += notional;
            m.longFundingBase += base;
        } else {
            m.shortSize += size;
            m.shortCost += notional;
            m.shortFundingBase += base;
        }
        _activate(clubId, m);
        int256 clubNet = _netValue(m, px);
        if (_abs(clubNet) > navBefore * MAX_CLUB_EXPOSURE_BPS / BPS && _abs(clubNet) >= _abs(clubNetBefore)) revert ClubExposure();
        int256 sportNet = sportNetBefore + (clubNet - clubNetBefore);
        if (_abs(sportNet) > navBefore * MAX_SPORT_EXPOSURE_BPS / BPS && _abs(sportNet) >= _abs(sportNetBefore)) revert SportExposure();
    }

    /// @inheritdoc IPerpEngine
    /// @dev never refused: no HOLD, window or listing checks. While the club is locked (N-091) the
    ///      close is queued instead and settles after the lock at the post-result price; a queued
    ///      close cannot be withdrawn.
    function close(uint256 posId) external nonReentrant {
        Position memory p = positions[posId];
        if (p.owner == address(0)) revert Unknown();
        if (p.owner != msg.sender) revert NotOwner();
        if (closeQueued[posId]) revert Queued();
        if (oracle.locked(p.clubId)) {
            closeQueued[posId] = true;
            pending.push(posId);
            pendingIdx[posId] = pending.length;
            emit CloseQueued(posId, p.owner, p.clubId);
            return;
        }
        _close(posId, p);
    }

    /// @inheritdoc IPerpEngine
    /// @dev callable by anyone once the club's lock is over; pays the position's owner
    function settle(uint256 posId) external nonReentrant {
        if (!closeQueued[posId]) revert NotQueued();
        Position memory p = positions[posId];
        if (oracle.locked(p.clubId)) revert Locked();
        _unqueue(posId);
        _close(posId, p);
    }

    function _close(uint256 posId, Position memory p) internal {
        Market storage m = markets[p.clubId];
        // slither-disable-next-line unused-return -- unneeded return value, reviewed (SECURITY.md, Slither triage)
        (uint256 px,,) = oracle.priceOf(p.clubId);
        _accrue(p.clubId, m, px);
        int256 equity = _equity(p, m, px);
        _remove(posId, p, m);

        uint256 paid;
        if (equity > int256(p.collateral)) {
            uint256 profit = uint256(equity) - p.collateral;
            usdc.safeTransfer(p.owner, p.collateral);
            paid = p.collateral + pool.payProfit(p.owner, profit);
        } else {
            uint256 back = equity > 0 ? uint256(equity) : 0;
            if (back > 0) usdc.safeTransfer(p.owner, back);
            if (p.collateral - back > 0) usdc.safeTransfer(address(pool), p.collateral - back);
            paid = back;
        }
        emit Closed(posId, equity, paid);
    }

    /// @inheritdoc IPerpEngine
    /// @dev callable by anyone, never paused. Bounty: 1% of remaining margin; the rest of the
    ///      remaining margin goes back to the trader, the loss to the pool (N-041).
    function liquidate(uint256 posId) external nonReentrant {
        Position memory p = positions[posId];
        if (p.owner == address(0)) revert Unknown();
        Market storage m = markets[p.clubId];
        // slither-disable-next-line unused-return -- unneeded return value, reviewed (SECURITY.md, Slither triage)
        (uint256 px,,) = oracle.priceOf(p.clubId);
        _accrue(p.clubId, m, px);
        int256 equity = _equity(p, m, px);
        if (!_liquidatable(p, equity, px)) revert NotLiquidatable();
        if (closeQueued[posId]) _unqueue(posId);
        _remove(posId, p, m);

        uint256 remaining = equity > 0 ? uint256(equity) : 0;
        if (remaining > p.collateral) remaining = p.collateral;
        uint256 bounty = remaining * LIQUIDATION_BOUNTY_BPS / BPS;
        if (bounty > 0) usdc.safeTransfer(msg.sender, bounty);
        if (remaining - bounty > 0) usdc.safeTransfer(p.owner, remaining - bounty);
        if (p.collateral - remaining > 0) usdc.safeTransfer(address(pool), p.collateral - remaining);
        emit Liquidated(posId, msg.sender, remaining, bounty);
    }

    // ───────────────────────── views ─────────────────────────

    /// @inheritdoc IPerpEngine
    function fundingIndex(bytes32 clubId) public view returns (int256) {
        Market storage m = markets[clubId];
        // slither-disable-next-line unused-return -- unneeded return value, reviewed (SECURITY.md, Slither triage)
        (uint256 px,,) = oracle.priceOf(clubId);
        return m.fundingIdx + _pendingFunding(m, px);
    }

    function equityOf(uint256 posId) public view returns (int256) {
        Position memory p = positions[posId];
        Market storage m = markets[p.clubId];
        // slither-disable-next-line unused-return -- unneeded return value, reviewed (SECURITY.md, Slither triage)
        (uint256 px,,) = oracle.priceOf(p.clubId);
        Market memory mm = m;
        mm.fundingIdx = m.fundingIdx + _pendingFunding(m, px);
        return _equityMem(p, mm, px);
    }

    function isLiquidatable(uint256 posId) external view returns (bool) {
        Position memory p = positions[posId];
        if (p.owner == address(0)) return false;
        // slither-disable-next-line unused-return -- unneeded return value, reviewed (SECURITY.md, Slither triage)
        (uint256 px,,) = oracle.priceOf(p.clubId);
        return _liquidatable(p, equityOf(posId), px);
    }

    /// @notice Pool's net exposure to a club in USDC (positive: traders net long, pool net short).
    function netExposure(bytes32 clubId) external view returns (int256) {
        // slither-disable-next-line unused-return -- unneeded return value, reviewed (SECURITY.md, Slither triage)
        (uint256 px,,) = oracle.priceOf(clubId);
        return _netValue(markets[clubId], px);
    }

    function sportExposure(bytes32 sport) external view returns (int256) {
        return _sportNet(sport);
    }

    /// @notice What traders are owed in aggregate right now (unrealised PnL net of funding).
    ///         Positive: the pool owes traders.
    function traderClaim() external view returns (int256 claim) {
        for (uint256 i; i < active.length; ++i) {
            Market storage m = markets[active[i]];
            // slither-disable-next-line unused-return -- unneeded return value, reviewed (SECURITY.md, Slither triage)
            (uint256 px,,) = oracle.priceOf(active[i]);
            int256 idx = m.fundingIdx + _pendingFunding(m, px);
            int256 pnl = int256(m.longSize * px / VALUE_SCALE) - int256(m.longCost) + int256(m.shortCost) - int256(m.shortSize * px / VALUE_SCALE);
            int256 owedLong = (int256(m.longSize) * idx - m.longFundingBase) / int256(FUNDING_SCALE);
            int256 owedShort = -(int256(m.shortSize) * idx - m.shortFundingBase) / int256(FUNDING_SCALE);
            claim += pnl - owedLong - owedShort;
        }
    }

    function activeClubs() external view returns (bytes32[] memory) {
        return active;
    }

    /// @notice queued closes not yet settled (N-091)
    function pendingCloses() external view returns (uint256[] memory) {
        return pending;
    }

    // ───────────────────────── internals ─────────────────────────

    function _liquidatable(Position memory p, int256 equity, uint256 px) internal view returns (bool) {
        // slither-disable-next-line divide-before-multiply -- rounding of a few base units, reviewed (SECURITY.md, Slither triage)
        uint256 notionalNow = p.size * px / VALUE_SCALE;
        // slither-disable-next-line divide-before-multiply -- rounding of a few base units, reviewed (SECURITY.md, Slither triage)
        return equity < int256(notionalNow * maintenanceBps / BPS);
    }

    function _equity(Position memory p, Market storage m, uint256 px) internal view returns (int256) {
        Market memory mm = m;
        return _equityMem(p, mm, px);
    }

    function _equityMem(Position memory p, Market memory m, uint256 px) internal pure returns (int256) {
        int256 value = int256(p.size * px / VALUE_SCALE);
        int256 dIdx = m.fundingIdx - p.entryFunding;
        int256 funding = int256(p.size) * dIdx / int256(FUNDING_SCALE);
        if (p.long) return int256(p.collateral) + value - int256(p.entryNotional) - funding;
        return int256(p.collateral) + int256(p.entryNotional) - value + funding;
    }

    /// @dev skew-based funding (B§7): rate = maxFundingPerDay · (L − S)/(L + S), longs pay when positive.
    function _pendingFunding(Market storage m, uint256 px) internal view returns (int256) {
        if (m.lastFunding == 0 || block.timestamp <= m.lastFunding || px == 0) return 0;
        uint256 l = m.longSize * px / VALUE_SCALE;
        uint256 s = m.shortSize * px / VALUE_SCALE;
        if (l + s == 0) return 0;
        // slither-disable-next-line divide-before-multiply -- rounding of a few base units, reviewed (SECURITY.md, Slither triage)
        int256 skew1e18 = (int256(l) - int256(s)) * 1e18 / int256(l + s);
        // slither-disable-next-line divide-before-multiply -- rounding of a few base units, reviewed (SECURITY.md, Slither triage)
        int256 ratePerSec1e18 = skew1e18 * int256(maxFundingPerDay1e18) / 1e18 / 1 days;
        // slither-disable-next-line divide-before-multiply -- rounding of a few base units, reviewed (SECURITY.md, Slither triage)
        return ratePerSec1e18 * int256(px) * int256(block.timestamp - m.lastFunding);
    }

    function _accrue(bytes32, Market storage m, uint256 px) internal {
        m.fundingIdx += _pendingFunding(m, px);
        m.lastFunding = uint64(block.timestamp);
    }

    function _netValue(Market storage m, uint256 px) internal view returns (int256) {
        return int256(m.longSize * px / VALUE_SCALE) - int256(m.shortSize * px / VALUE_SCALE);
    }

    function _sportNet(bytes32 sport) internal view returns (int256 net) {
        for (uint256 i; i < active.length; ++i) {
            Market storage m = markets[active[i]];
            if (m.sport != sport) continue;
            // slither-disable-next-line unused-return -- unneeded return value, reviewed (SECURITY.md, Slither triage)
            (uint256 px,,) = oracle.priceOf(active[i]);
            net += _netValue(m, px);
        }
    }

    function _remove(uint256 posId, Position memory p, Market storage m) internal {
        int256 base = int256(p.size) * p.entryFunding;
        if (p.long) {
            m.longSize -= p.size;
            m.longCost -= p.entryNotional;
            m.longFundingBase -= base;
        } else {
            m.shortSize -= p.size;
            m.shortCost -= p.entryNotional;
            m.shortFundingBase -= base;
        }
        totalCollateral -= p.collateral;
        delete positions[posId];
        if (m.longSize == 0 && m.shortSize == 0) _deactivate(p.clubId);
    }

    function _activate(bytes32 clubId, Market storage) internal {
        if (activeIdx[clubId] == 0) {
            active.push(clubId);
            activeIdx[clubId] = active.length;
        }
    }

    function _deactivate(bytes32 clubId) internal {
        uint256 i = activeIdx[clubId];
        if (i == 0) return;
        bytes32 last = active[active.length - 1];
        active[i - 1] = last;
        activeIdx[last] = i;
        active.pop();
        activeIdx[clubId] = 0;
    }

    function _unqueue(uint256 posId) internal {
        uint256 i = pendingIdx[posId];
        uint256 last = pending[pending.length - 1];
        pending[i - 1] = last;
        pendingIdx[last] = i;
        pending.pop();
        delete pendingIdx[posId];
        delete closeQueued[posId];
    }

    function _abs(int256 x) internal pure returns (uint256) {
        return uint256(x >= 0 ? x : -x);
    }

    /// @notice CLBRStaking: "staking cuts trading fees" (O). Unset = no discount (M6, N-073).
    IStakingDiscount public staking;

    /// @notice queued closes (N-091)
    mapping(uint256 => bool) public closeQueued;
    uint256[] internal pending;
    mapping(uint256 => uint256) internal pendingIdx; // 1-based

    uint256[36] private __gap;
}
