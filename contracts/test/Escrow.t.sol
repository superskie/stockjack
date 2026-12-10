// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestUSDC, TestStock} from "../src/Tokens.sol";
import {TestStockRouter} from "../src/TestStockRouter.sol";
import {StockjackEscrow} from "../src/StockjackEscrow.sol";

// Minimal cheatcode interface (no forge-std vendored, keeps the repo small).
interface Vm {
    function addr(uint256) external returns (address);
    function sign(uint256, bytes32) external returns (uint8, bytes32, bytes32);
    function warp(uint256) external;
    function prank(address) external;
    function startPrank(address) external;
    function stopPrank() external;
    function expectRevert(bytes4) external;
}

contract EscrowTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint256 constant ORACLE_PK = 0xA11CE;
    uint256 constant HOST_PK = 0xB0B;
    address oracle; address host;
    address winner = address(0xBEEF);
    TestUSDC usdc; TestStockRouter router; StockjackEscrow esc;
    TestStock nvda; TestStock aapl; TestStock tsla;

    function setUp() public {
        oracle = vm.addr(ORACLE_PK); host = vm.addr(HOST_PK);
        usdc = new TestUSDC(address(this));
        router = new TestStockRouter(address(this), usdc);
        esc = new StockjackEscrow(address(this), usdc, router, oracle);
        nvda = _stock("NVIDIA testnet stock (Stockjack)", "tNVDA", "NVDA", 180e6);
        aapl = _stock("Apple testnet stock (Stockjack)", "tAAPL", "AAPL", 250e6);
        tsla = _stock("Tesla testnet stock (Stockjack)", "tTSLA", "TSLA", 400e6);
        usdc.mint(host, 1000e6);
        vm.prank(host); usdc.approve(address(esc), type(uint256).max);
    }

    function _stock(string memory n, string memory s, string memory t, uint256 price) internal returns (TestStock k) {
        k = new TestStock(address(this), n, s, t);
        k.setMinter(address(router));
        router.setPrice(address(k), price);
    }

    function _open() internal returns (uint256 id) {
        address[] memory st = new address[](3);
        st[0] = address(nvda); st[1] = address(aapl); st[2] = address(tsla);
        uint256[] memory am = new uint256[](3);
        am[0] = 10e6; am[1] = 10e6; am[2] = 10e6;
        vm.prank(host);
        id = esc.openPot(bytes32("ROOM"), st, am);
    }

    /// 6 gifts with uneven amounts [5,10,25,50,5,5] over 3 stocks (repeats allowed)
    function _openUneven() internal returns (uint256 id, address[] memory st, uint256[] memory am) {
        st = new address[](6); am = new uint256[](6);
        st[0] = address(nvda); st[1] = address(aapl); st[2] = address(tsla); st[3] = address(nvda); st[4] = address(aapl); st[5] = address(tsla);
        am[0] = 5e6; am[1] = 10e6; am[2] = 25e6; am[3] = 50e6; am[4] = 5e6; am[5] = 5e6;
        vm.prank(host);
        id = esc.openPot(bytes32("ROOM6"), st, am);
    }

    function test_open_uneven() public {
        (uint256 id, address[] memory st, uint256[] memory am) = _openUneven();
        _eq(usdc.balanceOf(host), 1000e6 - 100e6, "host paid the sum (100)");
        _eq(usdc.balanceOf(address(router)), 100e6, "router got the sum");
        _eq(usdc.balanceOf(address(esc)), 0, "escrow keeps no usdc");
        StockjackEscrow.Gift[] memory g = esc.getGifts(id);
        _eq(g.length, 6, "6 gifts");
        for (uint256 i; i < 6; ++i) {
            require(g[i].token == st[i], "token order");
            _eq(g[i].amount, am[i] * 1e18 / router.priceOf(st[i]), "gift amount at router price");
        }
        _eq(esc.getPot(id).total, 100e6, "pot total");
        _eq(nvda.balanceOf(address(esc)), g[0].amount + g[3].amount, "escrow holds both nvda gifts");
        // a winner claims gift 3 ($50 NVDA), two leftovers go back to the host via oracle claims
        esc.claim(id, 3, winner, _sig(ORACLE_PK, id, 3, winner));
        _eq(nvda.balanceOf(winner), uint256(50e6) * 1e18 / 180e6, "winner got $50 of nvda");
        esc.claim(id, 4, host, _sig(ORACLE_PK, id, 4, host));
        esc.claim(id, 5, host, _sig(ORACLE_PK, id, 5, host));
        _eq(aapl.balanceOf(host), uint256(5e6) * 1e18 / 250e6, "leftover aapl back to host");
        _eq(tsla.balanceOf(host), uint256(5e6) * 1e18 / 400e6, "leftover tsla back to host");
    }

    function test_open_rejects_bad_input() public {
        address[] memory st = new address[](2); st[0] = address(nvda); st[1] = address(aapl);
        uint256[] memory am = new uint256[](1); am[0] = 10e6;
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.Empty.selector);
        esc.openPot(bytes32("X"), st, am);
        uint256[] memory am2 = new uint256[](2); am2[0] = 10e6; am2[1] = 0;
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.Empty.selector);
        esc.openPot(bytes32("X"), st, am2);
    }

    function _sig(uint256 pk, uint256 potId, uint256 idx, address to) internal returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, esc.claimDigest(potId, idx, to));
        return abi.encodePacked(r, s, v);
    }

    function _eq(uint256 a, uint256 b, string memory m) internal pure { require(a == b, m); }

    function test_open() public {
        uint256 id = _open();
        _eq(id, 1, "pot id");
        _eq(usdc.balanceOf(host), 970e6, "host paid 30");
        _eq(usdc.balanceOf(address(router)), 30e6, "router kept usdc");
        StockjackEscrow.Gift[] memory g = esc.getGifts(id);
        _eq(g.length, 3, "gifts");
        _eq(g[0].amount, uint256(10e6) * 1e18 / 180e6, "nvda amount");
        _eq(nvda.balanceOf(address(esc)), g[0].amount, "escrow holds");
        StockjackEscrow.Pot memory p = esc.getPot(id);
        require(p.host == host && p.oracle == oracle && p.room == bytes32("ROOM"), "pot meta");
    }

    function test_claim_valid() public {
        uint256 id = _open();
        bytes memory sig = _sig(ORACLE_PK, id, 1, winner);
        vm.prank(address(0xCAFE)); // anyone may relay
        esc.claim(id, 1, winner, sig);
        _eq(aapl.balanceOf(winner), uint256(10e6) * 1e18 / 250e6, "winner got aapl");
        require(esc.getGift(id, 1).claimed, "marked");
    }

    function test_claim_bad_signer() public {
        uint256 id = _open();
        bytes memory sig = _sig(HOST_PK, id, 0, winner);
        vm.expectRevert(StockjackEscrow.BadSig.selector);
        esc.claim(id, 0, winner, sig);
    }

    function test_claim_sig_for_other_recipient() public {
        uint256 id = _open();
        bytes memory sig = _sig(ORACLE_PK, id, 0, winner);
        vm.expectRevert(StockjackEscrow.BadSig.selector);
        esc.claim(id, 0, address(0xD00D), sig);
    }

    function test_claim_sig_for_other_gift() public {
        uint256 id = _open();
        bytes memory sig = _sig(ORACLE_PK, id, 0, winner);
        vm.expectRevert(StockjackEscrow.BadSig.selector);
        esc.claim(id, 2, winner, sig);
    }

    function test_claim_replay() public {
        uint256 id = _open();
        bytes memory sig = _sig(ORACLE_PK, id, 0, winner);
        esc.claim(id, 0, winner, sig);
        vm.expectRevert(StockjackEscrow.AlreadyClaimed.selector);
        esc.claim(id, 0, winner, sig);
    }

    function test_claim_bad_pot_and_gift() public {
        uint256 id = _open();
        bytes memory sig = _sig(ORACLE_PK, id, 0, winner);
        vm.expectRevert(StockjackEscrow.BadPot.selector);
        esc.claim(99, 0, winner, sig);
        vm.expectRevert(StockjackEscrow.BadGift.selector);
        esc.claim(id, 7, winner, sig);
    }

    function test_reclaim_timing() public {
        uint256 id = _open();
        esc.claim(id, 0, winner, _sig(ORACLE_PK, id, 0, winner));
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.TooEarly.selector);
        esc.reclaim(id);
        vm.warp(block.timestamp + 14 days);
        vm.prank(winner);
        vm.expectRevert(StockjackEscrow.NotHost.selector);
        esc.reclaim(id);
        vm.prank(host);
        esc.reclaim(id);
        _eq(nvda.balanceOf(host), 0, "claimed gift stays with winner");
        _eq(aapl.balanceOf(host), uint256(10e6) * 1e18 / 250e6, "aapl back");
        _eq(tsla.balanceOf(host), uint256(10e6) * 1e18 / 400e6, "tsla back");
        bytes memory late = _sig(ORACLE_PK, id, 1, winner);
        vm.expectRevert(StockjackEscrow.AlreadyClaimed.selector);
        esc.claim(id, 1, winner, late);
    }

    function test_only_owner_mints() public {
        vm.prank(host);
        vm.expectRevert(bytes4(keccak256("NotOwner()")));
        usdc.mint(host, 1);
        vm.prank(host);
        vm.expectRevert(TestStock.NotMinter.selector);
        nvda.mint(host, 1);
    }
}
