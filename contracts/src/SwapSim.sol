// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface ISimToken {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

interface ISimRouter {
    function swap(address stock, uint256 usdcIn, address to) external returns (uint256);
}

/// NEVER DEPLOYED. The server puts this runtime code at a throwaway address inside one eth_call (state override,
/// together with a USDC balance for that address) to learn what StockjackEscrow.openPot would really get:
/// the same router swaps, in the same order, to the same recipient (the escrow), measured by the recipient's
/// balance change exactly like the escrow books a gift. Repeats of one stock in a pot see the price the earlier
/// swaps left behind. Nothing is ever sent: an eth_call changes no state. (Audit F-04.)
contract SwapSim {
    function sim(address usdc, address router, address to, address[] calldata stocks, uint256[] calldata amounts)
        external returns (uint256[] memory outs)
    {
        uint256 n = stocks.length;
        outs = new uint256[](n);
        uint256 total;
        for (uint256 i; i < n; ++i) total += amounts[i];
        ISimToken(usdc).approve(router, total);
        for (uint256 i; i < n; ++i) {
            uint256 before = ISimToken(stocks[i]).balanceOf(to);
            ISimRouter(router).swap(stocks[i], amounts[i], to);
            outs[i] = ISimToken(stocks[i]).balanceOf(to) - before;
        }
    }
}
