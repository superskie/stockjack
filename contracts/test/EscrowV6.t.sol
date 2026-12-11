// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Escrow v6: audit F-09 (zero oracle / garbage signature), F-10 (one failing gift must not brick cancel / reclaim,
// reclaimGift), F-02 contract side (cancel ticket deadline), nonReentrant. Includes the audit PoCs
// (review/mainnet/audit/poc/test/Audit.t.sol) turned around: each exploit must now FAIL.
import {TestUSDC, TestStock} from "../src/Tokens.sol";
import {TestStockRouter} from "../src/TestStockRouter.sol";
import {StockjackEscrow} from "../src/StockjackEscrow.sol";
import {IStockRouter} from "../src/IStockRouter.sol";

interface Vm {
    function addr(uint256) external returns (address);
    function sign(uint256, bytes32) external returns (uint8, bytes32, bytes32);
    function warp(uint256) external;
    function prank(address) external;
    function store(address, bytes32, bytes32) external;
    function expectRevert(bytes4) external;
    function expectRevert() external;
    function expectEmit(bool, bool, bool, bool, address) external;
}

/// Stock with switches: mode 0 = normal ERC20, 1 = transfer reverts (issuer freeze / pause), 2 = returns false,
/// 3 = returns 1 junk byte, 4 = returns the word 2 (not a bool), 5 = burns all gas, 6 = re-enters the escrow.
contract TrickyStock {
    mapping(address => uint256) public balanceOf;
    uint256 public mode;
    address public target; bytes public payload; bytes public reply; bool public replyOk;
    function mint(address to, uint256 a) external { balanceOf[to] += a; }
    function setMode(uint256 m) external { mode = m; }
    function setReenter(address t, bytes calldata p) external { target = t; payload = p; }
    function transfer(address to, uint256 a) external returns (bool) {
        if (mode == 1) revert("frozen");
        if (mode == 2) return false;
        if (mode == 3) { assembly { mstore(0, 0x0100000000000000000000000000000000000000000000000000000000000000) return(0, 1) } }
        if (mode == 4) { assembly { mstore(0, 2) return(0, 32) } }
        if (mode == 5) { while (true) {} }
        if (mode == 6) { (replyOk, reply) = target.call(payload); }
        balanceOf[msg.sender] -= a; balanceOf[to] += a;
        return true;
    }
}

contract EscrowV6Test {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint256 constant ORACLE_PK = 0xA11CE;
    uint256 constant HOST_PK = 0xB0B;
    address oracle; address host;
    address winner = address(0xBEEF);
    address thief = address(0xBAD);
    TestUSDC usdc; TestStockRouter router; StockjackEscrow esc;
    TestStock nvda; TestStock tsla; TrickyStock bad;

    event GiftReclaimed(uint256 indexed potId, uint256 indexed giftIdx, address indexed host, address token, uint256 amount);
    event GiftReturnFailed(uint256 indexed potId, uint256 indexed giftIdx, address indexed host, address token, uint256 amount);

    function setUp() public {
        oracle = vm.addr(ORACLE_PK); host = vm.addr(HOST_PK);
        usdc = new TestUSDC(address(this));
        router = new TestStockRouter(address(this), usdc);
        esc = new StockjackEscrow(address(this), usdc, IStockRouter(address(router)), oracle);
        nvda = new TestStock(address(this), "N", "tNVDA", "NVDA"); nvda.setMinter(address(router)); router.setPrice(address(nvda), 180e6);
        tsla = new TestStock(address(this), "T", "tTSLA", "TSLA"); tsla.setMinter(address(router)); router.setPrice(address(tsla), 400e6);
        bad = new TrickyStock(); router.setPrice(address(bad), 100e6);
        usdc.mint(host, 1000e6);
        vm.prank(host); usdc.approve(address(esc), type(uint256).max);
    }

    function _eq(uint256 a, uint256 b, string memory m) internal pure { require(a == b, m); }
    /// pot of 3 x $10: gift 0 NVDA, gift 1 the tricky stock, gift 2 TSLA
    function _open() internal returns (uint256 id) {
        address[] memory st = new address[](3); st[0] = address(nvda); st[1] = address(bad); st[2] = address(tsla);
        uint256[] memory am = new uint256[](3); am[0] = 10e6; am[1] = 10e6; am[2] = 10e6;
        uint256[] memory mo = new uint256[](3); mo[0] = 1; mo[1] = 1; mo[2] = 1;
        vm.prank(host);
        id = esc.openPot(bytes32("V6"), st, am, mo);
    }
    function _sig(uint256 pk, bytes32 digest) internal returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }
    function _claimSig(uint256 id, uint256 i, address to) internal returns (bytes memory) { return _sig(ORACLE_PK, esc.claimDigest(id, i, to)); }
    function _cancelSig(uint256 id, uint256 deadline) internal returns (bytes memory) { return _sig(ORACLE_PK, esc.cancelDigest(id, deadline)); }
    uint256 constant N_OUT = uint256(10e6) * 1e18 / 180e6;
    uint256 constant B_OUT = uint256(10e6) * 1e18 / 100e6;
    uint256 constant T_OUT = uint256(10e6) * 1e18 / 400e6;

    /* ================= F-09: zero oracle / garbage signature ================= */

    function test_version_6() public view { _eq(esc.VERSION(), 6, "VERSION"); }

    function test_F09_constructor_rejects_zero_oracle() public {
        // the audit PoC started with `new StockjackEscrow(owner, usdc, router, address(0))`: no longer deployable
        vm.expectRevert(StockjackEscrow.ZeroAddress.selector);
        new StockjackEscrow(address(this), usdc, IStockRouter(address(router)), address(0));
    }

    function test_F09_setOracle_rejects_zero() public {
        vm.expectRevert(StockjackEscrow.ZeroAddress.selector);
        esc.setOracle(address(0));
        require(esc.oracle() == oracle, "oracle unchanged");
        address o2 = address(0x0AC1E);
        esc.setOracle(o2);
        require(esc.oracle() == o2, "a real oracle can still be set");
        vm.prank(thief);
        vm.expectRevert(); // NotOwner
        esc.setOracle(thief);
    }

    /// Audit PoC test_zero_oracle_accepts_garbage_sig, ported. Even if a pot's oracle WERE the zero address (forced
    /// here by writing the storage slot, impossible through the contract), 65 zero bytes no longer pay anyone.
    function test_F09_poc_zero_oracle_garbage_sig_now_fails() public {
        vm.store(address(esc), bytes32(uint256(1)), bytes32(0)); // slot 1 = oracle
        require(esc.oracle() == address(0), "oracle forced to zero");
        uint256 id = _open();
        require(esc.getPot(id).oracle == address(0), "pot snapshot has the zero oracle");
        bytes memory garbage = new bytes(65); // r = s = v = 0 -> ecrecover gives address(0)
        vm.expectRevert(StockjackEscrow.BadSig.selector);
        esc.claim(id, 0, thief, garbage);
        bytes memory junk = hex"1234";
        vm.expectRevert(StockjackEscrow.BadSig.selector);
        esc.claim(id, 0, thief, junk); // wrong length also recovers to zero
        garbage[64] = bytes1(uint8(27));
        vm.expectRevert(StockjackEscrow.BadSig.selector);
        esc.claim(id, 0, thief, garbage);
        // same for cancel: the host cannot self-cancel a zero-oracle pot with garbage
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.BadSig.selector);
        esc.cancel(id, block.timestamp + 600, new bytes(65));
        _eq(nvda.balanceOf(thief), 0, "thief got nothing");
        require(!esc.getGift(id, 0).claimed && !esc.cancelled(id), "pot untouched");
    }

    function test_F09_garbage_sig_on_normal_pot() public {
        uint256 id = _open();
        vm.expectRevert(StockjackEscrow.BadSig.selector);
        esc.claim(id, 0, thief, new bytes(65));
        // the real oracle still works
        esc.claim(id, 0, winner, _claimSig(id, 0, winner));
        _eq(nvda.balanceOf(winner), N_OUT, "winner paid");
    }

    /* ================= F-02 (contract side): cancel ticket deadline ================= */

    function test_F02_cancel_within_deadline() public {
        uint256 id = _open();
        uint256 dl = block.timestamp + 10 minutes;
        bytes memory sig = _cancelSig(id, dl);
        vm.warp(dl); // the last valid second
        vm.prank(host);
        esc.cancel(id, dl, sig);
        require(esc.cancelled(id), "cancelled");
        _eq(nvda.balanceOf(host), N_OUT, "nvda back"); _eq(bad.balanceOf(host), B_OUT, "bad back"); _eq(tsla.balanceOf(host), T_OUT, "tsla back");
    }

    /// Audit F-02 exploit: the host takes a ticket on turn 1, keeps it, waits for the result and cancels before the first claim.
    function test_F02_poc_hoarded_ticket_expires() public {
        uint256 id = _open();
        uint256 dl = block.timestamp + 10 minutes;
        bytes memory sig = _cancelSig(id, dl);
        vm.warp(dl + 1); // the game went on, the host comes back with the old ticket
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.Expired.selector);
        esc.cancel(id, dl, sig);
        // lying about the deadline does not help: the signature covers it
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.BadSig.selector);
        esc.cancel(id, block.timestamp + 1 days, sig);
        require(!esc.cancelled(id), "not cancelled");
        // the winners are paid
        esc.claim(id, 0, winner, _claimSig(id, 0, winner));
        _eq(nvda.balanceOf(winner), N_OUT, "winner paid after the ticket expired");
        _eq(nvda.balanceOf(host), 0, "host pulled nothing");
    }

    function test_F02_v5_style_ticket_without_deadline_is_rejected() public {
        uint256 id = _open();
        // what a v5 server would sign: Cancel(uint256 potId)
        bytes32 d = keccak256(abi.encodePacked("\x19\x01", esc.DOMAIN_SEPARATOR(), keccak256(abi.encode(keccak256("Cancel(uint256 potId)"), id))));
        bytes memory old = _sig(ORACLE_PK, d);
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.BadSig.selector);
        esc.cancel(id, type(uint256).max, old);
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.BadSig.selector);
        esc.cancel(id, block.timestamp, old);
    }

    function test_F02_ticket_is_per_pot_and_host_only() public {
        uint256 a = _open(); uint256 b = _open();
        uint256 dl = block.timestamp + 600;
        bytes memory sig = _cancelSig(a, dl);
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.BadSig.selector);
        esc.cancel(b, dl, sig);
        vm.prank(thief);
        vm.expectRevert(StockjackEscrow.NotHost.selector);
        esc.cancel(a, dl, sig);
        bytes memory own = _sig(HOST_PK, esc.cancelDigest(a, dl));
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.BadSig.selector);
        esc.cancel(a, dl, own);
        esc.claim(a, 2, winner, _claimSig(a, 2, winner));
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.HasClaims.selector);
        esc.cancel(a, dl, sig);
    }

    /* ================= F-10: one failing gift cannot brick cancel / reclaim ================= */

    function _cancel(uint256 id) internal {
        uint256 dl = block.timestamp + 600;
        bytes memory sig = _cancelSig(id, dl);
        vm.prank(host);
        esc.cancel(id, dl, sig);
    }
    function _stuckAfterCancel(uint256 mode) internal returns (uint256 id) {
        id = _open();
        bad.setMode(mode);
        _cancel(id);
        require(esc.cancelled(id), "cancelled");
        _eq(nvda.balanceOf(host), N_OUT, "gift 0 returned"); _eq(tsla.balanceOf(host), T_OUT, "gift 2 returned");
        _eq(bad.balanceOf(host), 0, "failed gift not returned");
        _eq(bad.balanceOf(address(esc)), B_OUT, "failed gift still in the escrow");
        require(esc.getGift(id, 0).claimed && !esc.getGift(id, 1).claimed && esc.getGift(id, 2).claimed, "only the failed gift is left unclaimed");
    }

    /// v5: _returnAll reverted here and NO gift of the pot could be cancelled.
    function test_F10_cancel_skips_frozen_token() public { _stuckAfterCancel(1); }
    function test_F10_cancel_skips_token_returning_false() public { _stuckAfterCancel(2); }
    function test_F10_cancel_skips_token_returning_1_junk_byte() public { _stuckAfterCancel(3); }
    function test_F10_cancel_skips_token_returning_a_non_bool_word() public { _stuckAfterCancel(4); }

    /// A token that burns all the gas it is given: it only gets RETURN_GAS, the other gifts still go back.
    function test_F10_cancel_survives_gas_burning_token() public {
        uint256 id = _open();
        bad.setMode(5);
        uint256 dl = block.timestamp + 600;
        bytes memory sig = _cancelSig(id, dl);
        vm.prank(host);
        uint256 g = gasleft();
        esc.cancel{gas: 1_500_000}(id, dl, sig);
        g -= gasleft();
        require(g < 700_000, "the burner cost at most its budget");
        require(esc.getGift(id, 0).claimed && !esc.getGift(id, 1).claimed && esc.getGift(id, 2).claimed, "others returned");
        _eq(nvda.balanceOf(host), N_OUT, "gift 0 back"); _eq(tsla.balanceOf(host), T_OUT, "gift 2 back");
    }

    /// Too little gas must revert the whole call, never "skip" gifts that would have gone through
    /// (otherwise a low wallet gas estimate could cancel a pot and return nothing).
    function test_F10_low_gas_reverts_instead_of_skipping() public {
        uint256 id = _open();
        uint256 dl = block.timestamp + 600;
        bytes memory sig = _cancelSig(id, dl);
        for (uint256 gas_ = 60_000; gas_ <= 420_000; gas_ += 40_000) {
            vm.prank(host);
            (bool ok,) = address(esc).call{gas: gas_}(abi.encodeCall(esc.cancel, (id, dl, sig)));
            require(!ok, "reverts when gas is short");
            require(!esc.cancelled(id) && !esc.getGift(id, 0).claimed && !esc.getGift(id, 2).claimed, "nothing changed");
        }
        vm.prank(host);
        (bool ok2, bytes memory ret) = address(esc).call{gas: 300_000}(abi.encodeCall(esc.cancel, (id, dl, sig)));
        require(!ok2 && bytes4(ret) == StockjackEscrow.NotEnoughGas.selector, "NotEnoughGas");
        vm.prank(host);
        esc.cancel{gas: 1_000_000}(id, dl, sig);
        require(esc.getGift(id, 0).claimed && esc.getGift(id, 1).claimed && esc.getGift(id, 2).claimed, "all three returned with enough gas");
        _eq(esc.RETURN_GAS(), 400_000, "budget");
    }

    function test_F10_events() public {
        uint256 id = _open();
        bad.setMode(1);
        uint256 dl = block.timestamp + 600;
        bytes memory sig = _cancelSig(id, dl);
        vm.expectEmit(true, true, true, true, address(esc)); emit GiftReclaimed(id, 0, host, address(nvda), N_OUT);
        vm.expectEmit(true, true, true, true, address(esc)); emit GiftReturnFailed(id, 1, host, address(bad), B_OUT);
        vm.expectEmit(true, true, true, true, address(esc)); emit GiftReclaimed(id, 2, host, address(tsla), T_OUT);
        vm.prank(host);
        esc.cancel(id, dl, sig);
        bad.setMode(0);
        vm.expectEmit(true, true, true, true, address(esc)); emit GiftReclaimed(id, 1, host, address(bad), B_OUT);
        vm.prank(host);
        esc.reclaimGift(id, 1);
    }

    function test_F10_reclaimGift_after_cancel() public {
        uint256 id = _stuckAfterCancel(1);
        // still frozen: reclaimGift reverts and changes nothing
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.TransferFailed.selector);
        esc.reclaimGift(id, 1);
        require(!esc.getGift(id, 1).claimed, "still unclaimed");
        bad.setMode(0); // issuer lifts the freeze
        vm.prank(thief);
        vm.expectRevert(StockjackEscrow.NotHost.selector);
        esc.reclaimGift(id, 1);
        vm.prank(host);
        esc.reclaimGift(id, 1); // no 14 day wait once the pot is cancelled
        _eq(bad.balanceOf(host), B_OUT, "stuck gift back with the host");
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.AlreadyClaimed.selector);
        esc.reclaimGift(id, 1);
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.BadGift.selector);
        esc.reclaimGift(id, 3);
        uint256 dl = block.timestamp + 600;
        bytes memory again = _cancelSig(id, dl);
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.Cancelled.selector);
        esc.cancel(id, dl, again);
    }

    function test_F10_reclaim_all_after_cancel_retries_the_stuck_gift() public {
        uint256 id = _stuckAfterCancel(2);
        vm.prank(host);
        esc.reclaim(id); // still failing: no revert, nothing moves
        require(!esc.getGift(id, 1).claimed, "still unclaimed");
        bad.setMode(0);
        vm.prank(host);
        esc.reclaim(id);
        _eq(bad.balanceOf(host), B_OUT, "back");
        _eq(nvda.balanceOf(host), N_OUT, "no double return");
    }

    function test_F10_stuck_gift_can_still_leave_by_oracle_claim() public {
        // host address is the one the token refuses: the oracle can route the gift elsewhere
        uint256 id = _stuckAfterCancel(1);
        bad.setMode(0);
        esc.claim(id, 1, winner, _claimSig(id, 1, winner));
        _eq(bad.balanceOf(winner), B_OUT, "routed out with a claim ticket");
    }

    function test_F10_reclaimGift_timing_without_cancel() public {
        uint256 id = _open();
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.TooEarly.selector);
        esc.reclaimGift(id, 0);
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.TooEarly.selector);
        esc.reclaim(id);
        esc.claim(id, 0, winner, _claimSig(id, 0, winner));
        vm.warp(block.timestamp + 14 days - 1);
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.TooEarly.selector);
        esc.reclaimGift(id, 2);
        vm.warp(block.timestamp + 1);
        vm.prank(thief);
        vm.expectRevert(StockjackEscrow.NotHost.selector);
        esc.reclaimGift(id, 2);
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.AlreadyClaimed.selector);
        esc.reclaimGift(id, 0); // the winner's gift
        vm.prank(host);
        esc.reclaimGift(id, 2);
        _eq(tsla.balanceOf(host), T_OUT, "gift 2 reclaimed alone");
        require(!esc.getGift(id, 1).claimed, "gift 1 untouched");
        vm.expectRevert(StockjackEscrow.BadPot.selector);
        esc.reclaimGift(99, 0);
    }

    /// v5: reclaim() after 14 days reverted for the whole pot when one token was frozen.
    function test_F10_reclaim_after_14_days_skips_frozen_token() public {
        uint256 id = _open();
        bad.setMode(1);
        vm.warp(block.timestamp + 14 days);
        vm.prank(host);
        esc.reclaim(id);
        _eq(nvda.balanceOf(host), N_OUT, "gift 0 back"); _eq(tsla.balanceOf(host), T_OUT, "gift 2 back");
        require(!esc.getGift(id, 1).claimed, "frozen gift left unclaimed");
        bad.setMode(0);
        vm.prank(host);
        esc.reclaimGift(id, 1);
        _eq(bad.balanceOf(host), B_OUT, "frozen gift back later");
    }

    function test_F10_claim_of_bad_token_still_reverts_cleanly() public {
        uint256 id = _open();
        bad.setMode(2);
        bytes memory sig = _claimSig(id, 1, winner);
        vm.expectRevert(StockjackEscrow.TransferFailed.selector);
        esc.claim(id, 1, winner, sig);
        require(!esc.getGift(id, 1).claimed, "claim not burned by a failed transfer");
        _eq(esc.claimedCount(id), 0, "claimedCount unchanged");
    }

    /* ================= nonReentrant ================= */

    function test_reentrancy_guard() public {
        uint256 id = _open();
        // the token re-enters claim() for another gift with a VALID oracle ticket while gift 1 is being paid
        bad.setMode(6);
        bad.setReenter(address(esc), abi.encodeCall(esc.claim, (id, 0, thief, _claimSig(id, 0, thief))));
        esc.claim(id, 1, winner, _claimSig(id, 1, winner));
        require(!bad.replyOk(), "inner call failed");
        require(bytes4(bad.reply()) == StockjackEscrow.Reentrancy.selector, "blocked by the guard");
        _eq(nvda.balanceOf(thief), 0, "nothing paid in the nested call");
        _eq(bad.balanceOf(winner), B_OUT, "outer claim completed");
        // and during a cancel / reclaim return
        uint256 id2 = _open();
        bad.setReenter(address(esc), abi.encodeCall(esc.reclaim, (id2)));
        _cancel(id2);
        require(!bad.replyOk() && bytes4(bad.reply()) == StockjackEscrow.Reentrancy.selector, "blocked during cancel");
        require(esc.getGift(id2, 0).claimed && esc.getGift(id2, 1).claimed && esc.getGift(id2, 2).claimed, "cancel returned all three");
        // the lock is released afterwards
        uint256 id3 = _open();
        bad.setMode(0);
        esc.claim(id3, 1, winner, _claimSig(id3, 1, winner));
    }

    /* ================= everything else unchanged ================= */

    function test_v5_surface_unchanged() public {
        _eq(esc.RECLAIM_AFTER(), 14 days, "14 days");
        require(esc.CLAIM_TYPEHASH() == keccak256("Claim(uint256 potId,uint256 giftIdx,address to)"), "claim typehash unchanged");
        require(esc.CANCEL_TYPEHASH() == keccak256("Cancel(uint256 potId,uint256 deadline)"), "cancel typehash v6");
        _eq(esc.maxPot(), 0, "no cap by default"); require(!esc.allowlistOn() && !esc.openPaused(), "switches off by default");
        esc.setMaxPot(50e6); esc.setMaxGift(20e6); esc.setAllowlistOn(true); esc.setHostAllowed(host, true);
        uint256 id = _open();
        _eq(esc.getPot(id).total, 30e6, "pot under the caps opens for the allowlisted host");
        esc.setOpenPaused(true);
        _cancel(id); // cancel is never paused
        require(esc.cancelled(id), "cancel while paused");
    }
}
