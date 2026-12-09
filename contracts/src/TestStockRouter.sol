// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Owned, TestUSDC, TestStock} from "./Tokens.sol";

/// Testnet stand-in for a DEX swap. On mainnet the escrow would route USDC through a real
/// DEX/aggregator into Coinbase tokenized stocks on Base. Here the owner sets a demo USD price
/// per stock, swap() keeps the USDC and mints the mock stock at that price.
contract TestStockRouter is Owned {
    TestUSDC public immutable usdc;
    /// price in USDC base units (6 decimals) per 1 whole stock token (1e18 units)
    mapping(address => uint256) public priceOf;

    event PriceSet(address indexed stock, uint256 price);
    event Swapped(address indexed payer, address indexed stock, address indexed to, uint256 usdcIn, uint256 stockOut);
    error NoPrice();

    constructor(address o, TestUSDC u) Owned(o) { usdc = u; }

    function setPrice(address stock, uint256 price) external onlyOwner { priceOf[stock] = price; emit PriceSet(stock, price); }

    function quote(address stock, uint256 usdcIn) public view returns (uint256) {
        uint256 p = priceOf[stock];
        if (p == 0) revert NoPrice();
        return usdcIn * 1e18 / p;
    }

    function swap(address stock, uint256 usdcIn, address to) external returns (uint256 out) {
        out = quote(stock, usdcIn);
        usdc.transferFrom(msg.sender, address(this), usdcIn);
        TestStock(stock).mint(to, out);
        emit Swapped(msg.sender, stock, to, usdcIn, out);
    }
}
