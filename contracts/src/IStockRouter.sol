// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// What the escrow and the server need from a router. TestStockRouter (testnet mock) and
/// AeroStockRouter (Base mainnet, Aerodrome Slipstream) both expose it.
interface IStockRouter {
    /// best-effort estimate of the stock units received for usdcIn (raw units of the stock token)
    function quote(address stock, uint256 usdcIn) external view returns (uint256);
    /// pulls usdcIn USDC from msg.sender, sends the bought stock to `to`
    function swap(address stock, uint256 usdcIn, address to) external returns (uint256 out);
}
