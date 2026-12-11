// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestUSDC, TestStock} from "../src/Tokens.sol";
import {TestStockRouter} from "../src/TestStockRouter.sol";
import {StockjackEscrow} from "../src/StockjackEscrow.sol";
import {IStockRouter} from "../src/IStockRouter.sol";

// Minimal cheatcode interface (no forge-std vendored, keeps the repo small).
interface Vm {
    function addr(uint256) external returns (address);
    function sign(uint256, bytes32) external returns (uint8, bytes32, bytes32);
    function warp(uint256) external;
    function prank(address) external;
    function startPrank(address) external;
    function stopPrank() external;
    function expectRevert(bytes4) external;
    function expectRevert(bytes calldata) external;
    function expectRevert() external;
}

/// Stock whose transfer returns false instead of reverting (to prove transfers are checked).
contract FalseStock {
    mapping(address => uint256) public balanceOf;
    function mint(address to, uint256 a) external { balanceOf[to] += a; }
    function transfer(address, uint256) external pure returns (bool) { return false; }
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
        esc = new StockjackEscrow(address(this), usdc, IStockRouter(address(router)), oracle);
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
        uint256[] memory mo = _min(st, am); // before prank: prank applies to the next external call
        vm.prank(host);
        id = esc.openPot(bytes32("ROOM"), st, am, mo);
    }

    /// 6 gifts with uneven amounts [5,10,25,50,5,5] over 3 stocks (repeats allowed)
    function _openUneven() internal returns (uint256 id, address[] memory st, uint256[] memory am) {
        st = new address[](6); am = new uint256[](6);
        st[0] = address(nvda); st[1] = address(aapl); st[2] = address(tsla); st[3] = address(nvda); st[4] = address(aapl); st[5] = address(tsla);
        am[0] = 5e6; am[1] = 10e6; am[2] = 25e6; am[3] = 50e6; am[4] = 5e6; am[5] = 5e6;
        uint256[] memory mo = _min(st, am);
        vm.prank(host);
        id = esc.openPot(bytes32("ROOM6"), st, am, mo);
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
        esc.openPot(bytes32("X"), st, am, new uint256[](2));
        uint256[] memory am2 = new uint256[](2); am2[0] = 10e6; am2[1] = 0;
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.Empty.selector);
        esc.openPot(bytes32("X"), st, am2, new uint256[](2));
        uint256[] memory am3 = new uint256[](2); am3[0] = 10e6; am3[1] = 10e6;
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.Empty.selector);
        esc.openPot(bytes32("X"), st, am3, new uint256[](1));
    }

    /// router quote minus 1% (what the server passes)
    function _min(address[] memory st, uint256[] memory am) internal view returns (uint256[] memory m) {
        m = new uint256[](st.length);
        for (uint256 i; i < st.length; ++i) m[i] = router.quote(st[i], am[i]) * 99 / 100;
    }

    uint256 dl; // deadline of the last cancel ticket (v6: Cancel(potId, deadline), the server uses now + 10 minutes)
    function _csig(uint256 pk, uint256 potId) internal returns (bytes memory) {
        dl = block.timestamp + 10 minutes;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, esc.cancelDigest(potId, dl));
        return abi.encodePacked(r, s, v);
    }

    function test_minout_reverts_when_price_moves() public {
        address[] memory st = new address[](2); st[0] = address(nvda); st[1] = address(aapl);
        uint256[] memory am = new uint256[](2); am[0] = 10e6; am[1] = 20e6;
        uint256[] memory mo = _min(st, am);
        router.setPrice(address(aapl), 300e6); // price jumps 20% after the quote
        uint256 out = router.quote(address(aapl), 20e6);
        vm.prank(host);
        vm.expectRevert(abi.encodeWithSelector(StockjackEscrow.Slippage.selector, uint256(1), out, mo[1]));
        esc.openPot(bytes32("SLIP"), st, am, mo);
        _eq(usdc.balanceOf(host), 1000e6, "nothing pulled on revert");
        router.setPrice(address(aapl), 252e6); // within 1%: fine
        vm.prank(host);
        uint256 id = esc.openPot(bytes32("SLIP"), st, am, mo);
        _eq(esc.getGifts(id).length, 2, "opened within slippage");
    }

    function test_checked_transfer() public {
        FalseStock bad = new FalseStock();
        router.setPrice(address(bad), 100e6);
        address[] memory st = new address[](1); st[0] = address(bad);
        uint256[] memory am = new uint256[](1); am[0] = 10e6;
        uint256[] memory mo = new uint256[](1); mo[0] = 1;
        vm.prank(host);
        uint256 id = esc.openPot(bytes32("BAD"), st, am, mo);
        bytes memory sig = _sig(ORACLE_PK, id, 0, winner);
        vm.expectRevert(StockjackEscrow.TransferFailed.selector);
        esc.claim(id, 0, winner, sig);
        require(!esc.getGift(id, 0).claimed, "not marked claimed when the transfer failed");
    }

    function test_cancel_before_claims() public {
        uint256 id = _open();
        bytes memory sig = _csig(ORACLE_PK, id);
        vm.prank(winner);
        vm.expectRevert(StockjackEscrow.NotHost.selector);
        esc.cancel(id, dl, sig);
        bytes memory own = _csig(HOST_PK, id);
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.BadSig.selector);
        esc.cancel(id, dl, own); // host cannot sign their own cancel
        vm.prank(host);
        esc.cancel(id, dl, sig);
        require(esc.cancelled(id), "cancelled");
        _eq(nvda.balanceOf(host), uint256(10e6) * 1e18 / 180e6, "nvda back to host");
        _eq(aapl.balanceOf(host), uint256(10e6) * 1e18 / 250e6, "aapl back to host");
        _eq(tsla.balanceOf(host), uint256(10e6) * 1e18 / 400e6, "tsla back to host");
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.Cancelled.selector);
        esc.cancel(id, dl, sig);
        bytes memory late = _sig(ORACLE_PK, id, 0, winner);
        vm.expectRevert(StockjackEscrow.AlreadyClaimed.selector);
        esc.claim(id, 0, winner, late);
    }

    function test_cancel_blocked_after_a_claim() public {
        uint256 id = _open();
        esc.claim(id, 0, winner, _sig(ORACLE_PK, id, 0, winner));
        bytes memory sig = _csig(ORACLE_PK, id);
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.HasClaims.selector);
        esc.cancel(id, dl, sig);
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

    /* ---- v4 guards ---- */
    function _one(uint256 amt) internal view returns (address[] memory st, uint256[] memory am, uint256[] memory mo) {
        st = new address[](1); st[0] = address(nvda);
        am = new uint256[](1); am[0] = amt;
        mo = _min(st, am);
    }

    function test_v4_defaults_and_no_standing_allowance() public {
        _eq(esc.VERSION(), 6, "version");
        _eq(esc.maxPot(), 0, "no pot cap by default");
        _eq(esc.maxGift(), 0, "no gift cap by default");
        require(!esc.openPaused() && !esc.allowlistOn(), "switches off by default");
        _eq(usdc.allowance(address(esc), address(router)), 0, "no allowance before");
        _open();
        _eq(usdc.allowance(address(esc), address(router)), 0, "no allowance after");
    }

    function test_maxPot() public {
        esc.setMaxPot(25e6);
        address[] memory st = new address[](3);
        st[0] = address(nvda); st[1] = address(aapl); st[2] = address(tsla);
        uint256[] memory am = new uint256[](3);
        am[0] = 10e6; am[1] = 10e6; am[2] = 5e6 + 1;
        uint256[] memory mo = _min(st, am);
        vm.prank(host);
        vm.expectRevert(abi.encodeWithSelector(StockjackEscrow.PotTooBig.selector, uint256(25e6 + 1), uint256(25e6)));
        esc.openPot(bytes32("CAP"), st, am, mo);
        am[2] = 5e6; // exactly at the cap is fine
        mo = _min(st, am);
        vm.prank(host);
        uint256 id = esc.openPot(bytes32("CAP"), st, am, mo);
        _eq(esc.getPot(id).total, 25e6, "pot at the cap");
        esc.setMaxPot(0); // 0 = no cap
        _openUneven();
    }

    function test_maxGift() public {
        esc.setMaxGift(10e6);
        (address[] memory st, uint256[] memory am, uint256[] memory mo) = _one(10e6 + 1);
        vm.prank(host);
        vm.expectRevert(abi.encodeWithSelector(StockjackEscrow.GiftTooBig.selector, uint256(0), uint256(10e6 + 1), uint256(10e6)));
        esc.openPot(bytes32("GIFT"), st, am, mo);
        _open(); // 3 x $10 is fine
        esc.setMaxGift(0);
        _openUneven(); // has a $50 gift
    }

    function test_openPaused_blocks_only_open() public {
        uint256 a = _open(); uint256 b = _open(); uint256 c = _open();
        esc.setOpenPaused(true);
        (address[] memory st, uint256[] memory am, uint256[] memory mo) = _one(5e6);
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.OpenPaused.selector);
        esc.openPot(bytes32("P"), st, am, mo);
        // claim, cancel and reclaim all still work while paused
        esc.claim(a, 0, winner, _sig(ORACLE_PK, a, 0, winner));
        _eq(nvda.balanceOf(winner), uint256(10e6) * 1e18 / 180e6, "claim while paused");
        bytes memory cs = _csig(ORACLE_PK, b);
        vm.prank(host); esc.cancel(b, dl, cs);
        require(esc.cancelled(b), "cancel while paused");
        vm.warp(block.timestamp + 14 days);
        vm.prank(host); esc.reclaim(c);
        require(esc.getGift(c, 2).claimed, "reclaim while paused");
        esc.setOpenPaused(false);
        vm.prank(host);
        esc.openPot(bytes32("P"), st, am, mo);
    }

    function test_allowlist() public {
        esc.setAllowlistOn(true);
        (address[] memory st, uint256[] memory am, uint256[] memory mo) = _one(5e6);
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.HostNotAllowed.selector);
        esc.openPot(bytes32("A"), st, am, mo);
        esc.setHostAllowed(host, true);
        require(esc.hostAllowed(host), "getter");
        vm.prank(host);
        uint256 id = esc.openPot(bytes32("A"), st, am, mo);
        // a claim to someone who is not on the host allowlist is unaffected
        esc.claim(id, 0, winner, _sig(ORACLE_PK, id, 0, winner));
        esc.setHostAllowed(host, false);
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.HostNotAllowed.selector);
        esc.openPot(bytes32("A"), st, am, mo);
        address[] memory hs = new address[](2); hs[0] = host; hs[1] = winner;
        esc.setHostsAllowed(hs, true);
        require(esc.hostAllowed(host) && esc.hostAllowed(winner), "batch allow");
        esc.setAllowlistOn(false);
        vm.prank(host);
        esc.openPot(bytes32("A"), st, am, mo);
    }

    function test_guard_setters_are_owner_only() public {
        bytes4 no = bytes4(keccak256("NotOwner()"));
        vm.startPrank(host);
        vm.expectRevert(no); esc.setMaxPot(1);
        vm.expectRevert(no); esc.setMaxGift(1);
        vm.expectRevert(no); esc.setOpenPaused(true);
        vm.expectRevert(no); esc.setAllowlistOn(true);
        vm.expectRevert(no); esc.setHostAllowed(host, true);
        vm.expectRevert(no); esc.setHostsAllowed(new address[](0), true);
        vm.expectRevert(no); esc.setOracle(host);
        vm.stopPrank();
    }

    function test_only_owner_mints() public {
        vm.prank(host);
        vm.expectRevert(bytes4(keccak256("NotOwner()")));
        usdc.mint(host, 1);
        vm.prank(host);
        vm.expectRevert(TestStock.NotMinter.selector);
        nvda.mint(host, 1);
    }

    /* ---- v5 openPotTokens ---- */
    function _give(TestStock k, address to, uint256 amt) internal {
        k.setMinter(address(this)); k.mint(to, amt); k.setMinter(address(router));
        vm.prank(to); k.approve(address(esc), type(uint256).max);
    }
    function _tok3() internal returns (address[] memory st, uint256[] memory am) {
        _give(nvda, host, 1e18); _give(aapl, host, 1e18);
        st = new address[](3); am = new uint256[](3);
        st[0] = address(nvda); st[1] = address(aapl); st[2] = address(nvda);
        am[0] = uint256(5e6) * 1e18 / 180e6; am[1] = uint256(8e6) * 1e18 / 250e6; am[2] = uint256(2e6) * 1e18 / 180e6;
    }
    function test_tokens_open_claim_cancel() public {
        (address[] memory st, uint256[] memory am) = _tok3();
        uint256 n0 = nvda.balanceOf(host);
        vm.prank(host);
        uint256 id = esc.openPotTokens(bytes32("TOK"), st, am);
        _eq(esc.getGifts(id).length, 3, "3 gifts");
        _eq(nvda.balanceOf(address(esc)), am[0] + am[2], "escrow holds nvda");
        _eq(nvda.balanceOf(host), n0 - am[0] - am[2], "host paid nvda");
        _eq(usdc.balanceOf(host), 1000e6, "no usdc used");
        StockjackEscrow.Pot memory p = esc.getPot(id);
        require(p.total >= 14e6 && p.total <= 15e6, "total ~ $15 value");
        esc.claim(id, 1, winner, _sig(ORACLE_PK, id, 1, winner));
        _eq(aapl.balanceOf(winner), am[1], "winner got the deposited aapl");
        // a second pot can be cancelled back to the host
        vm.prank(host);
        uint256 id2 = esc.openPotTokens(bytes32("TOK2"), st, am);
        uint256 before = nvda.balanceOf(host);
        bytes memory sig = _csig(ORACLE_PK, id2);
        vm.prank(host); esc.cancel(id2, dl, sig);
        _eq(nvda.balanceOf(host), before + am[0] + am[2], "cancel returns tokens");
    }
    function test_tokens_caps_and_guards() public {
        (address[] memory st, uint256[] memory am) = _tok3();
        esc.setMaxGift(6e6);
        vm.prank(host);
        vm.expectRevert(abi.encodeWithSelector(StockjackEscrow.GiftTooBig.selector, uint256(1), uint256(8e6), uint256(6e6)));
        esc.openPotTokens(bytes32("T"), st, am);
        esc.setMaxGift(0); esc.setMaxPot(10e6);
        vm.prank(host);
        vm.expectRevert(abi.encodeWithSelector(StockjackEscrow.PotTooBig.selector, uint256(15e6), uint256(10e6)));
        esc.openPotTokens(bytes32("T"), st, am);
        esc.setMaxPot(0);
        TestStock rogue = new TestStock(address(this), "Rogue", "RGE", "RGE");
        rogue.setMinter(address(this)); rogue.mint(host, 1e18);
        address[] memory st1 = new address[](1); uint256[] memory am1 = new uint256[](1);
        st1[0] = address(rogue); am1[0] = 1e18;
        vm.prank(host);
        vm.expectRevert(); // router cannot price it
        esc.openPotTokens(bytes32("T"), st1, am1);
        esc.setOpenPaused(true);
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.OpenPaused.selector);
        esc.openPotTokens(bytes32("T"), st, am);
        esc.setOpenPaused(false); esc.setAllowlistOn(true);
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.HostNotAllowed.selector);
        esc.openPotTokens(bytes32("T"), st, am);
        am[0] = 0;
        esc.setHostAllowed(host, true);
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.Empty.selector);
        esc.openPotTokens(bytes32("T"), st, am);
    }
}
