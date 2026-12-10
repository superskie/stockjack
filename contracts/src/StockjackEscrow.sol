// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Owned, ERC20} from "./Tokens.sol";
import {TestStockRouter} from "./TestStockRouter.sol";

/// Stockjack pot escrow (v3). The host funds one pot in USDC from their own wallet, it is swapped
/// into one stock gift per amount (the host picks how many gifts and what each one is worth).
/// Gifts sit here, never in a Stockjack wallet. A winner claims with an EIP-712 ticket signed by
/// the game oracle (the server that ran the game). Anyone may submit the claim (gasless for the
/// player). Gifts left unopened at the end go back to the host with oracle tickets. Unclaimed gifts
/// go back to the host after 14 days. Before any claim the host may cancel with an oracle-signed
/// ticket (game aborted) and gets every gift back.
/// v3 hardening: checked token transfers, per-gift minimum swap output, host cancel.
contract StockjackEscrow is Owned {
    struct Gift { address token; uint256 amount; bool claimed; }
    struct Pot { address host; address oracle; bytes32 room; uint64 createdAt; uint256 total; }

    uint256 public constant RECLAIM_AFTER = 14 days;
    bytes32 public constant CLAIM_TYPEHASH = keccak256("Claim(uint256 potId,uint256 giftIdx,address to)");
    bytes32 public constant CANCEL_TYPEHASH = keccak256("Cancel(uint256 potId)");

    ERC20 public immutable usdc;
    TestStockRouter public immutable router;
    address public oracle;
    bytes32 public immutable DOMAIN_SEPARATOR;

    uint256 public potCount;
    mapping(uint256 => Pot) internal _pots;
    mapping(uint256 => Gift[]) internal _gifts;
    /// number of gifts that left the escrow by claim (cancel is only possible while this is 0)
    mapping(uint256 => uint256) public claimedCount;
    mapping(uint256 => bool) public cancelled;

    event OracleChanged(address indexed oracle);
    event PotOpened(uint256 indexed potId, bytes32 indexed room, address indexed host, uint256 total, uint256 gifts);
    event GiftFunded(uint256 indexed potId, uint256 indexed giftIdx, address token, uint256 amount);
    event GiftClaimed(uint256 indexed potId, uint256 indexed giftIdx, address indexed to, address token, uint256 amount);
    event GiftReclaimed(uint256 indexed potId, uint256 indexed giftIdx, address indexed host, address token, uint256 amount);
    event PotCancelled(uint256 indexed potId, address indexed host);

    error BadPot();
    error BadGift();
    error AlreadyClaimed();
    error BadSig();
    error NotHost();
    error TooEarly();
    error Empty();
    error Slippage(uint256 giftIdx, uint256 out, uint256 minOut);
    error TransferFailed();
    error HasClaims();
    error Cancelled();

    constructor(address o, ERC20 u, TestStockRouter r, address oracle_) Owned(o) {
        usdc = u; router = r; oracle = oracle_;
        emit OracleChanged(oracle_);
        DOMAIN_SEPARATOR = keccak256(abi.encode(
            keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
            keccak256("Stockjack"), keccak256("1"), block.chainid, address(this)));
        _safeApprove(address(u), address(r), type(uint256).max);
    }

    function setOracle(address o) external onlyOwner { oracle = o; emit OracleChanged(o); }

    /// Host (msg.sender) pulls sum(amounts) USDC. Gift i is amounts[i] USDC swapped into stocks[i]
    /// and must yield at least minOut[i] stock units (measured by balance change), else the whole
    /// call reverts. Pass minOut = router quote minus slippage.
    function openPot(bytes32 room, address[] calldata stocks, uint256[] calldata amounts, uint256[] calldata minOut)
        external returns (uint256 potId)
    {
        uint256 n = stocks.length;
        if (n == 0 || amounts.length != n || minOut.length != n) revert Empty();
        uint256 total;
        for (uint256 i; i < n; ++i) { if (amounts[i] == 0) revert Empty(); total += amounts[i]; }
        potId = ++potCount;
        _pots[potId] = Pot(msg.sender, oracle, room, uint64(block.timestamp), total);
        _safeTransferFrom(address(usdc), msg.sender, address(this), total);
        emit PotOpened(potId, room, msg.sender, total, n);
        for (uint256 i; i < n; ++i) {
            uint256 before = ERC20(stocks[i]).balanceOf(address(this));
            router.swap(stocks[i], amounts[i], address(this));
            uint256 out = ERC20(stocks[i]).balanceOf(address(this)) - before;
            if (out < minOut[i] || out == 0) revert Slippage(i, out, minOut[i]);
            _gifts[potId].push(Gift(stocks[i], out, false));
            emit GiftFunded(potId, i, stocks[i], out);
        }
    }

    function claimDigest(uint256 potId, uint256 giftIdx, address to) public view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR, keccak256(abi.encode(CLAIM_TYPEHASH, potId, giftIdx, to))));
    }

    function cancelDigest(uint256 potId) public view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR, keccak256(abi.encode(CANCEL_TYPEHASH, potId))));
    }

    function claim(uint256 potId, uint256 giftIdx, address to, bytes calldata sig) external {
        Pot storage p = _pots[potId];
        if (p.host == address(0)) revert BadPot();
        if (giftIdx >= _gifts[potId].length) revert BadGift();
        Gift storage g = _gifts[potId][giftIdx];
        if (g.claimed) revert AlreadyClaimed();
        if (to == address(0) || _recover(claimDigest(potId, giftIdx, to), sig) != p.oracle) revert BadSig();
        g.claimed = true;
        ++claimedCount[potId];
        _safeTransfer(g.token, to, g.amount);
        emit GiftClaimed(potId, giftIdx, to, g.token, g.amount);
    }

    /// The game was aborted before anyone claimed: the host takes every gift back right away.
    /// Needs a Cancel(potId) ticket from the pot's oracle (the server only signs while the game is
    /// not over), so a host cannot pull gifts away from winners after the game.
    function cancel(uint256 potId, bytes calldata sig) external {
        Pot storage p = _pots[potId];
        if (p.host == address(0)) revert BadPot();
        if (msg.sender != p.host) revert NotHost();
        if (cancelled[potId]) revert Cancelled();
        if (claimedCount[potId] != 0) revert HasClaims();
        if (_recover(cancelDigest(potId), sig) != p.oracle) revert BadSig();
        cancelled[potId] = true;
        emit PotCancelled(potId, p.host);
        _returnAll(potId, p.host);
    }

    /// After 14 days the host takes back every unclaimed gift.
    function reclaim(uint256 potId) external {
        Pot storage p = _pots[potId];
        if (p.host == address(0)) revert BadPot();
        if (msg.sender != p.host) revert NotHost();
        if (block.timestamp < p.createdAt + RECLAIM_AFTER) revert TooEarly();
        _returnAll(potId, p.host);
    }

    function _returnAll(uint256 potId, address host) internal {
        Gift[] storage gs = _gifts[potId];
        for (uint256 i; i < gs.length; ++i) {
            if (gs[i].claimed) continue;
            gs[i].claimed = true;
            _safeTransfer(gs[i].token, host, gs[i].amount);
            emit GiftReclaimed(potId, i, host, gs[i].token, gs[i].amount);
        }
    }

    function getPot(uint256 potId) external view returns (Pot memory) { return _pots[potId]; }
    function getGifts(uint256 potId) external view returns (Gift[] memory) { return _gifts[potId]; }
    function getGift(uint256 potId, uint256 i) external view returns (Gift memory) { return _gifts[potId][i]; }

    /* ---- checked token calls (SafeTransfer pattern: call must succeed and return nothing or true) ---- */
    function _call(address token, bytes memory data) private {
        if (token.code.length == 0) revert TransferFailed();
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
    function _safeTransfer(address token, address to, uint256 amount) internal {
        _call(token, abi.encodeWithSelector(ERC20.transfer.selector, to, amount));
    }
    function _safeTransferFrom(address token, address from, address to, uint256 amount) internal {
        _call(token, abi.encodeWithSelector(ERC20.transferFrom.selector, from, to, amount));
    }
    function _safeApprove(address token, address spender, uint256 amount) internal {
        _call(token, abi.encodeWithSelector(ERC20.approve.selector, spender, amount));
    }

    function _recover(bytes32 h, bytes calldata sig) internal pure returns (address) {
        if (sig.length != 65) return address(0);
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (v < 27) v += 27;
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) return address(0);
        return ecrecover(h, v, r, s);
    }
}
