// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "../src/Tokens.sol";
import {StockjackEscrow} from "../src/StockjackEscrow.sol";
import {IStockRouter} from "../src/IStockRouter.sol";
import {AeroStockRouter, ICLSwapRouter, ICLPool} from "../src/AeroStockRouter.sol";

// Base mainnet fork tests: real USDC, real Aerodrome Slipstream pools, real B20 stock tokens.
//   anvil --fork-url https://mainnet.base.org --port 8571
//   forge test --match-path test/Mainnet.fork.t.sol --fork-url http://127.0.0.1:8571 -vv
// Without a Base mainnet fork (chainid != 8453) every test here returns early (no-op pass).

interface VmF {
    function addr(uint256) external returns (address);
    function sign(uint256, bytes32) external returns (uint8, bytes32, bytes32);
    function warp(uint256) external;
    function prank(address) external;
    function store(address, bytes32, bytes32) external;
    function expectRevert() external;
    function expectRevert(bytes4) external;
    function expectRevert(bytes calldata) external;
}

/// A contract recipient with no token hooks (stands in for a smart wallet).
contract Receiver {
    function pull(address token, address to, uint256 amount) external { ERC20(token).transfer(to, amount); }
}

contract MainnetForkTest {
    VmF constant vm = VmF(address(uint160(uint256(keccak256("hevm cheat code")))));
    event log_named_uint(string key, uint256 val);

    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address constant AERO_ROUTER = 0x698Cb2b6dd822994581fEa6eA4Fc755d1363A92F;
    address constant AERO_FACTORY = 0xf8f2eB4940CFE7d13603DDDD87f123820Fc061Ef;
    address constant NVDA = 0xb20000000000000000000078ee7ce2fE4908108C;
    address constant AAPL = 0xb200000000000000000000C2e324d24d7eEcd1fb;
    address constant TSLA = 0xb2000000000000000000001e800a7f5189430cD0;
    address constant GOOGL = 0xb2000000000000000000002D0BA3164cc74f58B7;
    address constant MSFT = 0xB200000000000000000000Ab99cFa739E253872B;
    address constant AMZN = 0xb200000000000000000000d9192b6B456483C2E8;
    address constant META = 0xb2000000000000000000008bC8786B856E61707C;

    uint256 constant ORACLE_PK = 0xA11CE;
    uint256 constant HOST_PK = 0xB0B;
    address oracle; address host;
    address winner = address(0xBEEF00000000000000000000000000000000BEEf);
    AeroStockRouter router; StockjackEscrow esc;
    address[7] stocks; address[7] pools;
    bool fork;

    function setUp() public {
        fork = block.chainid == 8453;
        if (!fork) return;
        oracle = vm.addr(ORACLE_PK); host = vm.addr(HOST_PK);
        stocks = [NVDA, AAPL, TSLA, GOOGL, MSFT, AMZN, META];
        pools = [0x853F5f1B92b16714Fe6CDA67CAad0856B83C7ab9, 0xA3b1E3f9747065e2073722Ff4c9027d3eA4994F0,
            0x469337fDcc5E8f38e2E4B670B04F57865D13a7BB, 0xB1987CAD1682841b4b641d50E520777eC5Ab5542,
            0x7103eB3c9590d1281f7dc03b2A9EE27C39dF5D54, 0xd03Bc8C7F2FAedCe2aac81bF0444AEA08Ea06E9b,
            0xEAF57753BC382E0324a1D43F72E7027705a2273E];
        router = new AeroStockRouter(address(this), USDC, ICLSwapRouter(AERO_ROUTER));
        require(router.factory() == AERO_FACTORY, "factory");
        for (uint256 i; i < 7; ++i) router.setStock(stocks[i], pools[i], 10);
        esc = new StockjackEscrow(address(this), ERC20(USDC), IStockRouter(address(router)), oracle);
        esc.setMaxPot(25e6); esc.setMaxGift(10e6); esc.setAllowlistOn(true); esc.setHostAllowed(host, true);
        // real USDC for the host: FiatToken keeps balances in mapping slot 9
        vm.store(USDC, keccak256(abi.encode(host, uint256(9))), bytes32(uint256(100e6)));
        require(ERC20(USDC).balanceOf(host) == 100e6, "usdc deal");
        vm.prank(host); ERC20(USDC).approve(address(esc), type(uint256).max);
    }

    /* ---- helpers ---- */
    function _eq(uint256 a, uint256 b, string memory m) internal pure { require(a == b, m); }
    function _sig(uint256 pk, uint256 potId, uint256 idx, address to) internal returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, esc.claimDigest(potId, idx, to));
        return abi.encodePacked(r, s, v);
    }
    uint256 dl; // deadline of the last cancel ticket (v6: Cancel(potId, deadline), the server uses now + 10 minutes)
    function _csig(uint256 pk, uint256 potId) internal returns (bytes memory) {
        dl = block.timestamp + 10 minutes;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, esc.cancelDigest(potId, dl));
        return abi.encodePacked(r, s, v);
    }
    /// n gifts over the first n tickers, amounts cycle $1, $2, $5, $10, $1, $2, $4 (7 gifts = $25)
    function _plan(uint256 n) internal view returns (address[] memory st, uint256[] memory am, uint256[] memory mo) {
        uint256[7] memory usd = [uint256(1e6), 2e6, 5e6, 10e6, 1e6, 2e6, 4e6];
        st = new address[](n); am = new uint256[](n); mo = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            st[i] = stocks[i]; am[i] = usd[i];
            mo[i] = router.quote(st[i], am[i]) * 99 / 100; // what the server does: quote minus 1%
        }
    }
    function _open(uint256 n) internal returns (uint256 id, uint256 gasUsed) {
        (address[] memory st, uint256[] memory am, uint256[] memory mo) = _plan(n);
        vm.prank(host);
        uint256 g = gasleft();
        id = esc.openPot(bytes32("FORK"), st, am, mo);
        gasUsed = g - gasleft();
    }

    /* ---- tests ---- */
    function test_fork_tokens_and_pools() public view {
        if (!fork) return;
        for (uint256 i; i < 7; ++i) {
            _eq(ERC20(stocks[i]).decimals(), 8, "B20 decimals");
            require(stocks[i].code.length != 0, "B20 has code (0xef marker)");
            (address pool, int24 ts, bool u0) = router.stockPool(stocks[i]);
            require(pool == pools[i] && ts == 10 && u0, "registered");
            require(ICLPool(pool).liquidity() > 0, "pool has in-range liquidity");
        }
    }

    function test_fork_quote_matches_real_swap() public {
        if (!fork) return;
        // direct router swap from the host for every ticker at $1 and $10: quote vs real output
        vm.prank(host); ERC20(USDC).approve(address(router), type(uint256).max);
        for (uint256 i; i < 7; ++i) {
            for (uint256 k; k < 2; ++k) {
                uint256 amt = k == 0 ? 1e6 : 10e6;
                uint256 q = router.quote(stocks[i], amt);
                uint256 before = ERC20(stocks[i]).balanceOf(winner);
                vm.prank(host);
                uint256 out = router.swap(stocks[i], amt, winner);
                _eq(ERC20(stocks[i]).balanceOf(winner) - before, out, "returned out == balance change");
                require(out > 0 && q > 0, "non zero");
                // quote ignores price impact so it is >= out, and within 0.5% at these sizes
                // quote is spot minus fee and ignores price impact, so it is >= the real output.
                // Measured impact at $10: NVDAc ~0.8% (thin in-range liquidity), the rest <= 0.2%.
                require(out <= q && out * 1000 >= q * 985, "quote within 1.5% of real output");
                emit log_named_uint(k == 0 ? "impact at $1, 1e-4 bps (quote vs real out), ticker idx" : "impact at $10 after the $1 swap, 1e-4 bps, ticker idx", i);
                emit log_named_uint("   ", (q - out) * 1e8 / q);
            }
            emit log_named_uint("usdc price x1e4 per whole stock token", 10e6 * 1e8 * 1e4 / router.quote(stocks[i], 10e6) / 1e6);
        }
        _eq(ERC20(USDC).balanceOf(address(router)), 0, "router keeps no usdc");
        _eq(ERC20(USDC).allowance(address(router), AERO_ROUTER), 0, "no lingering allowance");
    }

    function test_fork_open_7_claim_eoa_and_contract() public {
        if (!fork) return;
        (uint256 id, uint256 gasOpen) = _open(7);
        emit log_named_uint("gas openPot(7)", gasOpen);
        _eq(ERC20(USDC).balanceOf(host), 100e6 - 25e6, "host paid $25");
        _eq(ERC20(USDC).balanceOf(address(esc)), 0, "escrow keeps no usdc");
        _eq(ERC20(USDC).balanceOf(address(router)), 0, "router keeps no usdc");
        _eq(ERC20(USDC).allowance(address(esc), address(router)), 0, "escrow allowance used up");
        StockjackEscrow.Gift[] memory g = esc.getGifts(id);
        _eq(g.length, 7, "7 gifts");
        for (uint256 i; i < 7; ++i) {
            require(g[i].token == stocks[i] && g[i].amount > 0, "gift");
            _eq(ERC20(stocks[i]).balanceOf(address(esc)), g[i].amount, "escrow holds the B20 gift");
        }
        // claim to an EOA (relayed by a third party)
        bytes memory sig = _sig(ORACLE_PK, id, 0, winner);
        vm.prank(address(0xCAFE));
        uint256 gs = gasleft();
        esc.claim(id, 0, winner, sig);
        emit log_named_uint("gas claim (to fresh EOA)", gs - gasleft());
        _eq(ERC20(NVDA).balanceOf(winner), g[0].amount, "EOA got NVDAc");
        _eq(ERC20(NVDA).balanceOf(address(esc)), 0, "left the escrow");
        // claim to a contract
        Receiver rc = new Receiver();
        sig = _sig(ORACLE_PK, id, 3, address(rc));
        gs = gasleft();
        esc.claim(id, 3, address(rc), sig);
        emit log_named_uint("gas claim (to contract)", gs - gasleft());
        _eq(ERC20(GOOGL).balanceOf(address(rc)), g[3].amount, "contract got GOOGLc");
        // and the contract can move it on (B20 is freely transferable)
        rc.pull(GOOGL, winner, g[3].amount);
        _eq(ERC20(GOOGL).balanceOf(winner), g[3].amount, "contract forwarded GOOGLc");
        // second claim by a holder that already has a balance (cheaper)
        sig = _sig(ORACLE_PK, id, 6, winner);
        esc.claim(id, 6, winner, sig);
        sig = _sig(ORACLE_PK, id, 0, winner);
        vm.expectRevert(StockjackEscrow.AlreadyClaimed.selector);
        esc.claim(id, 0, winner, sig);
        sig = _sig(HOST_PK, id, 1, winner);
        vm.expectRevert(StockjackEscrow.BadSig.selector);
        esc.claim(id, 1, winner, sig);
    }

    function test_fork_open_gas_3_to_7() public {
        if (!fork) return;
        string[5] memory label = ["gas openPot(3)", "gas openPot(4)", "gas openPot(5)", "gas openPot(6)", "gas openPot(7)"];
        esc.setMaxPot(0);
        for (uint256 n = 3; n <= 7; ++n) {
            (uint256 id, uint256 gasOpen) = _open(n);
            _eq(esc.getGifts(id).length, n, "gifts");
            emit log_named_uint(label[n - 3], gasOpen);
        }
    }

    function test_fork_cancel() public {
        if (!fork) return;
        (uint256 id,) = _open(3);
        StockjackEscrow.Gift[] memory g = esc.getGifts(id);
        bytes memory own = _csig(HOST_PK, id);
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.BadSig.selector);
        esc.cancel(id, dl, own);
        bytes memory sig = _csig(ORACLE_PK, id);
        vm.prank(host);
        uint256 gs = gasleft();
        esc.cancel(id, dl, sig);
        emit log_named_uint("gas cancel (3 gifts)", gs - gasleft());
        for (uint256 i; i < 3; ++i) {
            _eq(ERC20(g[i].token).balanceOf(host), g[i].amount, "gift back to host");
            _eq(ERC20(g[i].token).balanceOf(address(esc)), 0, "escrow empty");
        }
    }

    function test_fork_reclaim_after_14_days() public {
        if (!fork) return;
        (uint256 id,) = _open(4);
        StockjackEscrow.Gift[] memory g = esc.getGifts(id);
        esc.claim(id, 1, winner, _sig(ORACLE_PK, id, 1, winner));
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.TooEarly.selector);
        esc.reclaim(id);
        vm.warp(block.timestamp + 14 days);
        vm.prank(host);
        esc.reclaim(id);
        _eq(ERC20(g[0].token).balanceOf(host), g[0].amount, "nvda back");
        _eq(ERC20(g[1].token).balanceOf(host), 0, "claimed gift stays with the winner");
        _eq(ERC20(g[2].token).balanceOf(host), g[2].amount, "tsla back");
        _eq(ERC20(g[3].token).balanceOf(host), g[3].amount, "googl back");
    }

    /// v6 on real B20 tokens: expired cancel ticket, per-gift reclaim, the gas a real B20 return needs
    function test_fork_v6_deadline_and_reclaimGift() public {
        if (!fork) return;
        _eq(esc.VERSION(), 6, "v6");
        (uint256 id,) = _open(3);
        StockjackEscrow.Gift[] memory g = esc.getGifts(id);
        bytes memory sig = _csig(ORACLE_PK, id);
        uint256 t0 = block.timestamp;
        vm.warp(dl + 1);
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.Expired.selector);
        esc.cancel(id, dl, sig); // a hoarded ticket is dead after 10 minutes
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.TooEarly.selector);
        esc.reclaimGift(id, 1);
        vm.warp(t0 + 14 days);
        vm.prank(host);
        uint256 gs = gasleft();
        esc.reclaimGift(id, 1);
        emit log_named_uint("gas reclaimGift (1 real B20 gift)", gs - gasleft());
        _eq(ERC20(g[1].token).balanceOf(host), g[1].amount, "gift 1 back alone");
        _eq(ERC20(g[0].token).balanceOf(host), 0, "gift 0 still in the escrow");
        // short gas: the whole reclaim reverts, it does not skip real gifts
        vm.prank(host);
        (bool ok, bytes memory ret) = address(esc).call{gas: 350_000}(abi.encodeCall(esc.reclaim, (id)));
        require(!ok && bytes4(ret) == StockjackEscrow.NotEnoughGas.selector, "NotEnoughGas, nothing skipped");
        vm.prank(host);
        gs = gasleft();
        esc.reclaim{gas: 800_000}(id);
        emit log_named_uint("gas reclaim (2 real B20 gifts, 800k limit)", gs - gasleft());
        _eq(ERC20(g[0].token).balanceOf(host), g[0].amount, "gift 0 back");
        _eq(ERC20(g[2].token).balanceOf(host), g[2].amount, "gift 2 back");
        require(esc.getGift(id, 0).claimed && esc.getGift(id, 2).claimed, "real B20 returns pass the RETURN_GAS budget");
    }

    function test_fork_minOut_reverts() public {
        if (!fork) return;
        (address[] memory st, uint256[] memory am, uint256[] memory mo) = _plan(3);
        mo[2] = router.quote(st[2], am[2]) * 101 / 100; // asks for 1% more than the pool gives
        vm.prank(host);
        vm.expectRevert(); // Slippage(2, out, minOut)
        esc.openPot(bytes32("SLIP"), st, am, mo);
        _eq(ERC20(USDC).balanceOf(host), 100e6, "nothing pulled");
        _eq(esc.potCount(), 0, "no pot");
    }

    function test_fork_caps_pause_allowlist() public {
        if (!fork) return;
        (address[] memory st, uint256[] memory am, uint256[] memory mo) = _plan(7);
        am[0] = 1e6 + 1; // total 25.000001
        vm.prank(host);
        vm.expectRevert(abi.encodeWithSelector(StockjackEscrow.PotTooBig.selector, uint256(25e6 + 1), uint256(25e6)));
        esc.openPot(bytes32("CAP"), st, am, mo);
        am[0] = 1e6; am[3] = 10e6 + 1;
        vm.prank(host);
        vm.expectRevert(abi.encodeWithSelector(StockjackEscrow.GiftTooBig.selector, uint256(3), uint256(10e6 + 1), uint256(10e6)));
        esc.openPot(bytes32("CAP"), st, am, mo);
        am[3] = 10e6;
        esc.setOpenPaused(true);
        vm.prank(host);
        vm.expectRevert(StockjackEscrow.OpenPaused.selector);
        esc.openPot(bytes32("CAP"), st, am, mo);
        esc.setOpenPaused(false);
        vm.prank(winner); // not on the host allowlist
        vm.expectRevert(StockjackEscrow.HostNotAllowed.selector);
        esc.openPot(bytes32("CAP"), st, am, mo);
        vm.prank(host);
        esc.openPot(bytes32("CAP"), st, am, mo);
    }

    function test_fork_router_guards() public {
        if (!fork) return;
        address NFLX = 0xb20000000000000000000058B8c947e44011dFE6; // not registered
        vm.expectRevert(AeroStockRouter.NoPool.selector);
        router.quote(NFLX, 1e6);
        vm.prank(host);
        vm.expectRevert(AeroStockRouter.NoPool.selector);
        router.swap(NFLX, 1e6, host);
        vm.expectRevert(AeroStockRouter.BadPool.selector);
        router.setStock(NFLX, pools[0], 10); // NVDA pool is not the NFLX pool
        vm.expectRevert(AeroStockRouter.BadPool.selector);
        router.setStock(NVDA, pools[0], 200); // wrong tick spacing for that pool
        vm.prank(host);
        vm.expectRevert(bytes4(keccak256("NotOwner()")));
        router.setStock(NVDA, pools[0], 10);
        router.setStock(NVDA, address(0), 0); // owner removes a stock
        vm.expectRevert(AeroStockRouter.NoPool.selector);
        router.quote(NVDA, 1e6);
        // an unregistered stock makes openPot revert as a whole
        address[] memory st = new address[](2); st[0] = AAPL; st[1] = NVDA;
        uint256[] memory am = new uint256[](2); am[0] = 1e6; am[1] = 1e6;
        uint256[] memory mo = new uint256[](2);
        vm.prank(host);
        vm.expectRevert(AeroStockRouter.NoPool.selector);
        esc.openPot(bytes32("X"), st, am, mo);
    }

    /// v5: the host already holds real stock tokens (bought on Aerodrome on the fork) and deposits them.
    function test_fork_open_tokens_claim_cancel() public {
        if (!fork) return;
        vm.prank(host); ERC20(USDC).approve(address(router), type(uint256).max);
        vm.prank(host); router.swap(TSLA, 6e6, host);
        vm.prank(host); router.swap(AAPL, 6e6, host);
        uint256 t = ERC20(TSLA).balanceOf(host); uint256 a = ERC20(AAPL).balanceOf(host);
        require(t > 0 && a > 0, "host holds stock");
        vm.prank(host); ERC20(TSLA).approve(address(esc), t);
        vm.prank(host); ERC20(AAPL).approve(address(esc), a);
        address[] memory st = new address[](3); uint256[] memory am = new uint256[](3);
        st[0] = TSLA; am[0] = t / 2; st[1] = AAPL; am[1] = a; st[2] = TSLA; am[2] = t - t / 2;
        vm.prank(host);
        uint256 g = gasleft();
        uint256 id = esc.openPotTokens(bytes32("TOKF"), st, am);
        emit log_named_uint("openPotTokens(3) gas", g - gasleft());
        _eq(ERC20(TSLA).balanceOf(host), 0, "host deposited all TSLAc");
        _eq(ERC20(TSLA).balanceOf(address(esc)), t, "escrow holds TSLAc");
        StockjackEscrow.Pot memory p = esc.getPot(id);
        require(p.total > 11e6 && p.total < 13e6, "value ~ $12");
        esc.claim(id, 1, winner, _sig(ORACLE_PK, id, 1, winner));
        _eq(ERC20(AAPL).balanceOf(winner), a, "winner got the AAPLc");
        // over the $10 gift cap in value: refused
        vm.prank(host); router.swap(AAPL, 12e6, host);
        uint256 big = ERC20(AAPL).balanceOf(host);
        vm.prank(host); ERC20(AAPL).approve(address(esc), big);
        address[] memory s1 = new address[](1); uint256[] memory a1 = new uint256[](1);
        s1[0] = AAPL; a1[0] = big;
        vm.prank(host);
        vm.expectRevert();
        esc.openPotTokens(bytes32("BIG"), s1, a1);
    }
}
