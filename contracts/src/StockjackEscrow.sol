// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Owned, ERC20} from "./Tokens.sol";
import {IStockRouter} from "./IStockRouter.sol";

/// Stockjack pot escrow (v6). The host funds one pot in USDC from their own wallet, it is swapped
/// into one stock gift per amount (the host picks how many gifts and what each one is worth).
/// Gifts sit here, never in a Stockjack wallet. A winner claims with an EIP-712 ticket signed by
/// the game oracle (the server that ran the game). Anyone may submit the claim (gasless for the
/// player). Gifts left unopened at the end go back to the host with oracle tickets. Unclaimed gifts
/// go back to the host after 14 days. Before any claim the host may cancel with an oracle-signed
/// ticket (game aborted) and gets every gift back.
/// v3 hardening: checked token transfers, per-gift minimum swap output, host cancel.
/// v4 (mainnet): the router is any IStockRouter (testnet mock or the Aerodrome adapter), USDC is
/// approved to the router per pot for the exact total (no standing allowance), and the owner has
/// safety switches that only ever restrict openPot: maxPot, maxGift, openPaused, host allowlist.
/// The owner can NOT touch funded gifts: claim, cancel and reclaim have no owner gate or pause.
/// v5: openPotTokens, the host deposits stock tokens they already hold instead of USDC.
/// v6 (audit F-02, F-09, F-10): the cancel ticket carries a deadline, a signature never verifies against
/// the zero address and the oracle can never be the zero address, one gift whose token refuses the
/// transfer no longer blocks cancel / reclaim of the others (it stays unclaimed, see reclaimGift), and
/// every entry point is nonReentrant.
contract StockjackEscrow is Owned {
    struct Gift { address token; uint256 amount; bool claimed; }
    struct Pot { address host; address oracle; bytes32 room; uint64 createdAt; uint256 total; }

    uint256 public constant VERSION = 6;
    uint256 public constant RECLAIM_AFTER = 14 days;
    /// gas budget of one token transfer inside cancel / reclaim (a real B20 transfer measures under 100k on a Base fork)
    uint256 public constant RETURN_GAS = 400_000;
    bytes32 public constant CLAIM_TYPEHASH = keccak256("Claim(uint256 potId,uint256 giftIdx,address to)");
    bytes32 public constant CANCEL_TYPEHASH = keccak256("Cancel(uint256 potId,uint256 deadline)");

    ERC20 public immutable usdc;
    IStockRouter public immutable router;
    address public oracle;
    bytes32 public immutable DOMAIN_SEPARATOR;

    uint256 public potCount;
    mapping(uint256 => Pot) internal _pots;
    mapping(uint256 => Gift[]) internal _gifts;
    /// number of gifts that left the escrow by claim (cancel is only possible while this is 0)
    mapping(uint256 => uint256) public claimedCount;
    mapping(uint256 => bool) public cancelled;

    /* ---- owner safety switches (v4). They gate openPot only. ---- */
    /// largest pot total in USDC base units (0 = no cap)
    uint256 public maxPot;
    /// largest single gift in USDC base units (0 = no cap)
    uint256 public maxGift;
    /// true = no new pots. Never blocks claim, cancel or reclaim.
    bool public openPaused;
    /// true = only hostAllowed addresses may open a pot
    bool public allowlistOn;
    mapping(address => bool) public hostAllowed;

    event OracleChanged(address indexed oracle);
    event PotOpened(uint256 indexed potId, bytes32 indexed room, address indexed host, uint256 total, uint256 gifts);
    event GiftFunded(uint256 indexed potId, uint256 indexed giftIdx, address token, uint256 amount);
    event GiftClaimed(uint256 indexed potId, uint256 indexed giftIdx, address indexed to, address token, uint256 amount);
    event GiftReclaimed(uint256 indexed potId, uint256 indexed giftIdx, address indexed host, address token, uint256 amount);
    event PotCancelled(uint256 indexed potId, address indexed host);
    /// cancel / reclaim could not send this gift to the host (token refused the transfer). It stays unclaimed.
    event GiftReturnFailed(uint256 indexed potId, uint256 indexed giftIdx, address indexed host, address token, uint256 amount);
    event CapsChanged(uint256 maxPot, uint256 maxGift);
    event OpenPausedChanged(bool paused);
    event AllowlistChanged(bool on);
    event HostAllowedChanged(address indexed host, bool allowed);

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
    error OpenPaused();
    error HostNotAllowed();
    error PotTooBig(uint256 total, uint256 maxPot);
    error GiftTooBig(uint256 giftIdx, uint256 amount, uint256 maxGift);
    error ZeroAddress();
    error Expired();
    error Reentrancy();
    error NotEnoughGas();

    uint256 private _lock = 1;
    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address o, ERC20 u, IStockRouter r, address oracle_) Owned(o) {
        if (oracle_ == address(0)) revert ZeroAddress();
        usdc = u; router = r; oracle = oracle_;
        emit OracleChanged(oracle_);
        DOMAIN_SEPARATOR = keccak256(abi.encode(
            keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
            keccak256("Stockjack"), keccak256("1"), block.chainid, address(this)));
    }

    function setOracle(address o) external onlyOwner { if (o == address(0)) revert ZeroAddress(); oracle = o; emit OracleChanged(o); }
    function setMaxPot(uint256 v) external onlyOwner { maxPot = v; emit CapsChanged(v, maxGift); }
    function setMaxGift(uint256 v) external onlyOwner { maxGift = v; emit CapsChanged(maxPot, v); }
    function setOpenPaused(bool v) external onlyOwner { openPaused = v; emit OpenPausedChanged(v); }
    function setAllowlistOn(bool v) external onlyOwner { allowlistOn = v; emit AllowlistChanged(v); }
    function setHostAllowed(address host, bool v) external onlyOwner { hostAllowed[host] = v; emit HostAllowedChanged(host, v); }
    function setHostsAllowed(address[] calldata hosts, bool v) external onlyOwner {
        for (uint256 i; i < hosts.length; ++i) { hostAllowed[hosts[i]] = v; emit HostAllowedChanged(hosts[i], v); }
    }

    /// Host (msg.sender) pulls sum(amounts) USDC. Gift i is amounts[i] USDC swapped into stocks[i]
    /// and must yield at least minOut[i] stock units (measured by balance change), else the whole
    /// call reverts. Pass minOut = router quote minus slippage.
    /// The pot must be opened by the host directly (or in the host's own wallet batch): do not
    /// let a third party pick minOut for you.
    function openPot(bytes32 room, address[] calldata stocks, uint256[] calldata amounts, uint256[] calldata minOut)
        external nonReentrant returns (uint256 potId)
    {
        uint256 n = stocks.length;
        if (n == 0 || amounts.length != n || minOut.length != n) revert Empty();
        if (openPaused) revert OpenPaused();
        if (allowlistOn && !hostAllowed[msg.sender]) revert HostNotAllowed();
        uint256 total;
        uint256 mg = maxGift;
        for (uint256 i; i < n; ++i) {
            if (amounts[i] == 0) revert Empty();
            if (mg != 0 && amounts[i] > mg) revert GiftTooBig(i, amounts[i], mg);
            total += amounts[i];
        }
        if (maxPot != 0 && total > maxPot) revert PotTooBig(total, maxPot);
        potId = ++potCount;
        _pots[potId] = Pot(msg.sender, oracle, room, uint64(block.timestamp), total);
        _safeTransferFrom(address(usdc), msg.sender, address(this), total);
        _safeApprove(address(usdc), address(router), total); // exact: the swaps below use all of it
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

    /// v5: host deposits stock tokens they already hold (no swap). Gift i is amounts[i] raw units of
    /// stocks[i], pulled with transferFrom (the escrow books what actually arrived). Only stocks the
    /// router can price are accepted (that is the stock allowlist). The caps are checked in USDC
    /// value at the router's spot quote: value_i = amounts[i] * 1e6 / quote(stock, 1e6).
    /// Pot.total holds that estimated USDC value.
    function openPotTokens(bytes32 room, address[] calldata stocks, uint256[] calldata amounts)
        external nonReentrant returns (uint256 potId)
    {
        uint256 n = stocks.length;
        if (n == 0 || amounts.length != n) revert Empty();
        if (openPaused) revert OpenPaused();
        if (allowlistOn && !hostAllowed[msg.sender]) revert HostNotAllowed();
        uint256 total;
        uint256 mg = maxGift;
        for (uint256 i; i < n; ++i) {
            if (amounts[i] == 0) revert Empty();
            uint256 unit = router.quote(stocks[i], 1e6); // reverts for stocks the router does not know
            if (unit == 0) revert BadGift();
            uint256 v = amounts[i] * 1e6 / unit;
            if (mg != 0 && v > mg) revert GiftTooBig(i, v, mg);
            total += v;
        }
        if (maxPot != 0 && total > maxPot) revert PotTooBig(total, maxPot);
        potId = ++potCount;
        _pots[potId] = Pot(msg.sender, oracle, room, uint64(block.timestamp), total);
        emit PotOpened(potId, room, msg.sender, total, n);
        for (uint256 i; i < n; ++i) {
            uint256 before = ERC20(stocks[i]).balanceOf(address(this));
            _safeTransferFrom(stocks[i], msg.sender, address(this), amounts[i]);
            uint256 got = ERC20(stocks[i]).balanceOf(address(this)) - before;
            if (got == 0) revert TransferFailed();
            _gifts[potId].push(Gift(stocks[i], got, false));
            emit GiftFunded(potId, i, stocks[i], got);
        }
    }

    function claimDigest(uint256 potId, uint256 giftIdx, address to) public view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR, keccak256(abi.encode(CLAIM_TYPEHASH, potId, giftIdx, to))));
    }

    function cancelDigest(uint256 potId, uint256 deadline) public view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR, keccak256(abi.encode(CANCEL_TYPEHASH, potId, deadline))));
    }

    /// v6: a signature is valid only if it recovers to a NON-ZERO address equal to the pot's oracle.
    function _signedBy(bytes32 digest, bytes calldata sig, address signer) internal pure returns (bool) {
        address rec = _recover(digest, sig);
        return rec != address(0) && rec == signer;
    }

    function claim(uint256 potId, uint256 giftIdx, address to, bytes calldata sig) external nonReentrant {
        Pot storage p = _pots[potId];
        if (p.host == address(0)) revert BadPot();
        if (giftIdx >= _gifts[potId].length) revert BadGift();
        Gift storage g = _gifts[potId][giftIdx];
        if (g.claimed) revert AlreadyClaimed();
        if (to == address(0) || !_signedBy(claimDigest(potId, giftIdx, to), sig, p.oracle)) revert BadSig();
        g.claimed = true;
        ++claimedCount[potId];
        _safeTransfer(g.token, to, g.amount);
        emit GiftClaimed(potId, giftIdx, to, g.token, g.amount);
    }

    /// The game was aborted before anyone claimed: the host takes every gift back right away.
    /// Needs a Cancel(potId, deadline) ticket from the pot's oracle (the server only signs while the
    /// game is not over, and stops the game when it does), valid until `deadline` (v6), so a host
    /// cannot keep a ticket and pull gifts away from winners later.
    /// A gift whose token refuses the transfer stays in the escrow, unclaimed (GiftReturnFailed):
    /// the host can retry it with reclaimGift / reclaim at any time once the pot is cancelled.
    function cancel(uint256 potId, uint256 deadline, bytes calldata sig) external nonReentrant {
        Pot storage p = _pots[potId];
        if (p.host == address(0)) revert BadPot();
        if (msg.sender != p.host) revert NotHost();
        if (cancelled[potId]) revert Cancelled();
        if (claimedCount[potId] != 0) revert HasClaims();
        if (block.timestamp > deadline) revert Expired();
        if (!_signedBy(cancelDigest(potId, deadline), sig, p.oracle)) revert BadSig();
        cancelled[potId] = true;
        emit PotCancelled(potId, p.host);
        _returnAll(potId, p.host);
    }

    /// Host only: after 14 days, or at any time once the pot was cancelled.
    function _hostMayReclaim(uint256 potId) internal view returns (address host) {
        Pot storage p = _pots[potId];
        host = p.host;
        if (host == address(0)) revert BadPot();
        if (msg.sender != host) revert NotHost();
        if (!cancelled[potId] && block.timestamp < p.createdAt + RECLAIM_AFTER) revert TooEarly();
    }

    /// After 14 days the host takes back every unclaimed gift (gifts that cannot be sent are skipped).
    function reclaim(uint256 potId) external nonReentrant {
        _returnAll(potId, _hostMayReclaim(potId));
    }

    /// v6: the host takes back ONE unclaimed gift (same timing as reclaim). Reverts if the token
    /// refuses the transfer, so the other gifts never depend on it.
    function reclaimGift(uint256 potId, uint256 giftIdx) external nonReentrant {
        address host = _hostMayReclaim(potId);
        if (giftIdx >= _gifts[potId].length) revert BadGift();
        Gift storage g = _gifts[potId][giftIdx];
        if (g.claimed) revert AlreadyClaimed();
        g.claimed = true;
        _safeTransfer(g.token, host, g.amount);
        emit GiftReclaimed(potId, giftIdx, host, g.token, g.amount);
    }

    /// Send every unclaimed gift to the host. One failing token cannot brick the others: its gift is
    /// left unclaimed and reported with GiftReturnFailed.
    function _returnAll(uint256 potId, address host) internal {
        Gift[] storage gs = _gifts[potId];
        for (uint256 i; i < gs.length; ++i) {
            if (gs[i].claimed) continue;
            gs[i].claimed = true; // effects first, undone below if the token says no
            if (_tryTransfer(gs[i].token, host, gs[i].amount)) {
                emit GiftReclaimed(potId, i, host, gs[i].token, gs[i].amount);
            } else {
                gs[i].claimed = false;
                emit GiftReturnFailed(potId, i, host, gs[i].token, gs[i].amount);
            }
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
    /// Transfer that reports failure instead of reverting (same success rule as _call: the call must
    /// succeed and return nothing or true). The token gets a fixed gas budget (RETURN_GAS) and at most
    /// 32 bytes of its answer are read, so a hostile or broken token can neither burn the whole
    /// transaction nor bomb it with return data. The caller must bring enough gas for that budget:
    /// otherwise the transaction reverts (NotEnoughGas) instead of skipping a gift that would have
    /// gone through, which also keeps wallet gas estimates honest.
    function _tryTransfer(address token, address to, uint256 amount) private returns (bool) {
        if (token.code.length == 0) return false;
        if (gasleft() < RETURN_GAS + RETURN_GAS / 63 + 20_000) revert NotEnoughGas();
        bytes memory data = abi.encodeWithSelector(ERC20.transfer.selector, to, amount);
        bool ok; uint256 size; uint256 word;
        assembly {
            ok := call(RETURN_GAS, token, 0, add(data, 32), mload(data), 0, 32)
            size := returndatasize()
            word := mload(0)
        }
        return ok && (size == 0 || (size >= 32 && word == 1));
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
