// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Owned} from "./Tokens.sol";
import {IStockRouter} from "./IStockRouter.sol";

interface IERC20Min {
    function balanceOf(address) external view returns (uint256);
    function allowance(address, address) external view returns (uint256);
}

interface ICLFactory {
    function getPool(address tokenA, address tokenB, int24 tickSpacing) external view returns (address);
}

interface ICLPool {
    function factory() external view returns (address);
    function token0() external view returns (address);
    function token1() external view returns (address);
    function tickSpacing() external view returns (int24);
    function fee() external view returns (uint24);
    function liquidity() external view returns (uint128);
    function slot0() external view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex,
        uint16 observationCardinality, uint16 observationCardinalityNext, bool unlocked);
}

/// Aerodrome Slipstream SwapRouter (pools are keyed by tickSpacing, not fee)
interface ICLSwapRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        int24 tickSpacing;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }
    function factory() external view returns (address);
    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

/// Base mainnet router for Stockjack: USDC -> Coinbase tokenized stock (B20) through one
/// Aerodrome Slipstream pool. Same interface as TestStockRouter (quote, swap), so the escrow and
/// the server do not care which one they talk to.
/// - Only stocks the owner registered with setStock can be bought (allowlist). The pool is checked
///   against the Aerodrome factory, so the owner cannot point a stock at a fake pool.
/// - swap() uses amountOutMinimum 0 on purpose: the caller (StockjackEscrow) enforces its own
///   per-gift minOut by balance change and reverts the whole pot. Do NOT call swap() from an EOA
///   or a contract without its own minimum-output check.
/// - The router never keeps funds: exact approval per swap, the full input must be spent, and the
///   allowance is back to 0 afterwards.
contract AeroStockRouter is Owned, IStockRouter {
    struct StockPool { address pool; int24 tickSpacing; bool usdcIsToken0; }

    address public immutable usdc;
    ICLSwapRouter public immutable aeroRouter;
    address public immutable factory;
    mapping(address => StockPool) public stockPool;

    event StockSet(address indexed stock, address indexed pool, int24 tickSpacing);
    event Swapped(address indexed payer, address indexed stock, address indexed to, uint256 usdcIn, uint256 stockOut);

    error NoPool();
    error BadPool();
    error TransferFailed();
    error PartialFill();

    constructor(address o, address usdc_, ICLSwapRouter aeroRouter_) Owned(o) {
        usdc = usdc_; aeroRouter = aeroRouter_; factory = aeroRouter_.factory();
    }

    /// Register (or with pool = address(0) remove) the USDC/stock pool used for `stock`.
    function setStock(address stock, address pool, int24 tickSpacing) external onlyOwner {
        if (pool == address(0)) {
            delete stockPool[stock];
            emit StockSet(stock, address(0), 0);
            return;
        }
        if (stock == usdc || stock == address(0)) revert BadPool();
        ICLPool p = ICLPool(pool);
        if (p.factory() != factory) revert BadPool();
        if (ICLFactory(factory).getPool(usdc, stock, tickSpacing) != pool) revert BadPool();
        if (p.tickSpacing() != tickSpacing) revert BadPool();
        address t0 = p.token0(); address t1 = p.token1();
        bool u0 = t0 == usdc && t1 == stock;
        if (!u0 && !(t0 == stock && t1 == usdc)) revert BadPool();
        stockPool[stock] = StockPool(pool, tickSpacing, u0);
        emit StockSet(stock, pool, tickSpacing);
    }

    /// Spot estimate from the pool's current price minus the pool fee, in raw stock units.
    /// Ignores price impact (negligible for a few dollars in these pools) and is NOT manipulation
    /// resistant: use it offchain to build minOut, never as an onchain price oracle.
    function quote(address stock, uint256 usdcIn) external view returns (uint256) {
        StockPool memory sp = stockPool[stock];
        if (sp.pool == address(0)) revert NoPool();
        (uint160 sqrtP,,,,,) = ICLPool(sp.pool).slot0();
        uint256 fee = ICLPool(sp.pool).fee(); // 1e6 = 100%
        if (fee >= 1e6 || sqrtP == 0) return 0;
        uint256 net = usdcIn * (1e6 - fee) / 1e6;
        // price of token0 in token1 = sqrtP^2 / 2^192
        if (sp.usdcIsToken0) return _mulDiv(_mulDiv(net, sqrtP, 1 << 96), sqrtP, 1 << 96);
        return _mulDiv(_mulDiv(net, 1 << 96, sqrtP), 1 << 96, sqrtP);
    }

    function swap(address stock, uint256 usdcIn, address to) external returns (uint256 out) {
        StockPool memory sp = stockPool[stock];
        if (sp.pool == address(0)) revert NoPool();
        uint256 bal0 = IERC20Min(usdc).balanceOf(address(this));
        _call(usdc, abi.encodeWithSelector(0x23b872dd, msg.sender, address(this), usdcIn)); // transferFrom
        _call(usdc, abi.encodeWithSelector(0x095ea7b3, address(aeroRouter), usdcIn)); // approve (exact)
        out = aeroRouter.exactInputSingle(ICLSwapRouter.ExactInputSingleParams({
            tokenIn: usdc, tokenOut: stock, tickSpacing: sp.tickSpacing, recipient: to,
            deadline: block.timestamp, amountIn: usdcIn, amountOutMinimum: 0, sqrtPriceLimitX96: 0
        }));
        // all of the input must be gone (no partial fill left behind) and no allowance may linger
        if (IERC20Min(usdc).balanceOf(address(this)) != bal0) revert PartialFill();
        if (IERC20Min(usdc).allowance(address(this), address(aeroRouter)) != 0) revert PartialFill();
        emit Swapped(msg.sender, stock, to, usdcIn, out);
    }

    function _call(address token, bytes memory data) private {
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || token.code.length == 0 || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }

    /// floor(a * b / d) with a 512-bit intermediate (Uniswap FullMath / Remco Bloemen, MIT)
    function _mulDiv(uint256 a, uint256 b, uint256 d) private pure returns (uint256 r) {
        unchecked {
            uint256 p0; uint256 p1;
            assembly { let mm := mulmod(a, b, not(0)) p0 := mul(a, b) p1 := sub(sub(mm, p0), lt(mm, p0)) }
            if (p1 == 0) { require(d > 0); return p0 / d; }
            require(d > p1);
            uint256 rem;
            assembly { rem := mulmod(a, b, d) p1 := sub(p1, gt(rem, p0)) p0 := sub(p0, rem) }
            uint256 twos = d & (~d + 1);
            assembly { d := div(d, twos) p0 := div(p0, twos) twos := add(div(sub(0, twos), twos), 1) }
            p0 |= p1 * twos;
            uint256 inv = (3 * d) ^ 2;
            inv *= 2 - d * inv; inv *= 2 - d * inv; inv *= 2 - d * inv;
            inv *= 2 - d * inv; inv *= 2 - d * inv; inv *= 2 - d * inv;
            r = p0 * inv;
        }
    }
}
