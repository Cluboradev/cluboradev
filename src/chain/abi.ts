import { parseAbi } from "viem";

/** Minimal ABIs of the Elysium contracts (contracts/src). */
export const clubOracleAbi = parseAbi([
  "function post(bytes32 clubId, uint256 formPrice1e8, uint64 resultId, bytes sigA, bytes sigB)",
  "function setHold(bytes32 clubId, bool held, uint64 nonce, bytes sigA, bytes sigB)",
  "function priceOf(bytes32 clubId) view returns (uint256 px, uint64 updatedAt, bool held)",
  "function lastResultId(bytes32 clubId) view returns (uint64)",
  "function holdNonce(bytes32 clubId) view returns (uint64)",
  "event Posted(bytes32 indexed clubId, uint256 formPrice1e8, uint64 resultId)",
  "event Hold(bytes32 indexed clubId, bool held, uint64 nonce)",
]);

export const perpEngineAbi = parseAbi([
  "function open(bytes32 clubId, bool long, uint256 collateral, uint256 leverage1e2) returns (uint256 posId)",
  "function close(uint256 posId)",
  "function liquidate(uint256 posId)",
  "function fundingIndex(bytes32 clubId) view returns (int256)",
  "function isLiquidatable(uint256 posId) view returns (bool)",
  "function equityOf(uint256 posId) view returns (int256)",
  "function netExposure(bytes32 clubId) view returns (int256)",
  "function positions(uint256) view returns (address owner, bytes32 clubId, bool long, uint256 collateral, uint256 size, uint256 entryNotional, int256 entryFunding)",
  "event Opened(uint256 indexed posId, address indexed owner, bytes32 indexed clubId, bool long, uint256 collateral, uint256 size, uint256 notional, uint256 fee)",
  "function setStaking(address _staking)",
  "function openingFee(address trader, uint256 collateral, uint256 leverage1e2) view returns (uint256)",
  "event Closed(uint256 indexed posId, int256 equity, uint256 paid)",
  "event Liquidated(uint256 indexed posId, address indexed keeper, uint256 remaining, uint256 bounty)",
]);

export const liquidityPoolAbi = parseAbi([
  "function deposit(uint256 usdc) returns (uint256 shares)",
  "function requestWithdraw(uint256 shares)",
  "function processWithdraw(uint256 requestId)",
  "function openWindow(bytes32 clubId, uint64 endsAt) returns (uint256 id)",
  "function windowClosed(uint256 id) view returns (bool)",
  "function requestCount() view returns (uint256)",
  "function requests(uint256) view returns (address owner, uint256 shares, uint256 windowId, bool done)",
  "function nav() view returns (uint256)",
  "event WithdrawQueued(uint256 indexed requestId, address indexed lp, uint256 shares, uint256 windowId)",
  "event Deposit(address indexed lp, uint256 usdc, uint256 shares)",
  "event Withdraw(address indexed lp, uint256 shares, uint256 usdc)",
]);

export const erc20Abi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
]);
