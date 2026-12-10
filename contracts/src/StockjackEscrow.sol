// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Owned, ERC20} from "./Tokens.sol";
import {TestStockRouter} from "./TestStockRouter.sol";

/// Stockjack pot escrow. A host (sponsor) funds one pot in USDC, it is swapped into one stock
/// gift per amount (the host picks how many gifts and what each one is worth). Gifts left
/// unopened at the end of a game are claimed back to the host by the oracle. Gifts sit here, never in a Stockjack wallet. A winner claims with an
/// EIP-712 ticket signed by the game oracle (the server that ran the game). Anyone may submit
/// the claim (gasless for the player). Unclaimed gifts go back to the host after 14 days.
contract StockjackEscrow is Owned {
    struct Gift { address token; uint256 amount; bool claimed; }
    struct Pot { address host; address oracle; bytes32 room; uint64 createdAt; uint256 total; }

    uint256 public constant RECLAIM_AFTER = 14 days;
    bytes32 public constant CLAIM_TYPEHASH = keccak256("Claim(uint256 potId,uint256 giftIdx,address to)");

    ERC20 public immutable usdc;
    TestStockRouter public immutable router;
    address public oracle;
    bytes32 public immutable DOMAIN_SEPARATOR;

    uint256 public potCount;
    mapping(uint256 => Pot) internal _pots;
    mapping(uint256 => Gift[]) internal _gifts;

    event OracleChanged(address indexed oracle);
    event PotOpened(uint256 indexed potId, bytes32 indexed room, address indexed host, uint256 total, uint256 gifts);
    event GiftFunded(uint256 indexed potId, uint256 indexed giftIdx, address token, uint256 amount);
    event GiftClaimed(uint256 indexed potId, uint256 indexed giftIdx, address indexed to, address token, uint256 amount);
    event GiftReclaimed(uint256 indexed potId, uint256 indexed giftIdx, address indexed host, address token, uint256 amount);

    error BadPot();
    error BadGift();
    error AlreadyClaimed();
    error BadSig();
    error NotHost();
    error TooEarly();
    error Empty();

    constructor(address o, ERC20 u, TestStockRouter r, address oracle_) Owned(o) {
        usdc = u; router = r; oracle = oracle_;
        emit OracleChanged(oracle_);
        DOMAIN_SEPARATOR = keccak256(abi.encode(
            keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
            keccak256("Stockjack"), keccak256("1"), block.chainid, address(this)));
        u.approve(address(r), type(uint256).max);
    }

    function setOracle(address o) external onlyOwner { oracle = o; emit OracleChanged(o); }

    /// Host pulls sum(amounts) USDC, gift i is amounts[i] USDC swapped into stocks[i].
    function openPot(bytes32 room, address[] calldata stocks, uint256[] calldata amounts) external returns (uint256 potId) {
        uint256 n = stocks.length;
        if (n == 0 || amounts.length != n) revert Empty();
        uint256 total;
        for (uint256 i; i < n; ++i) { if (amounts[i] == 0) revert Empty(); total += amounts[i]; }
        potId = ++potCount;
        _pots[potId] = Pot(msg.sender, oracle, room, uint64(block.timestamp), total);
        usdc.transferFrom(msg.sender, address(this), total);
        emit PotOpened(potId, room, msg.sender, total, n);
        for (uint256 i; i < n; ++i) {
            uint256 out = router.swap(stocks[i], amounts[i], address(this));
            _gifts[potId].push(Gift(stocks[i], out, false));
            emit GiftFunded(potId, i, stocks[i], out);
        }
    }

    function claimDigest(uint256 potId, uint256 giftIdx, address to) public view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR, keccak256(abi.encode(CLAIM_TYPEHASH, potId, giftIdx, to))));
    }

    function claim(uint256 potId, uint256 giftIdx, address to, bytes calldata sig) external {
        Pot storage p = _pots[potId];
        if (p.host == address(0)) revert BadPot();
        if (giftIdx >= _gifts[potId].length) revert BadGift();
        Gift storage g = _gifts[potId][giftIdx];
        if (g.claimed) revert AlreadyClaimed();
        if (to == address(0) || _recover(claimDigest(potId, giftIdx, to), sig) != p.oracle) revert BadSig();
        g.claimed = true;
        ERC20(g.token).transfer(to, g.amount);
        emit GiftClaimed(potId, giftIdx, to, g.token, g.amount);
    }

    /// After 14 days the host takes back every unclaimed gift.
    function reclaim(uint256 potId) external {
        Pot storage p = _pots[potId];
        if (p.host == address(0)) revert BadPot();
        if (msg.sender != p.host) revert NotHost();
        if (block.timestamp < p.createdAt + RECLAIM_AFTER) revert TooEarly();
        Gift[] storage gs = _gifts[potId];
        for (uint256 i; i < gs.length; ++i) {
            if (gs[i].claimed) continue;
            gs[i].claimed = true;
            ERC20(gs[i].token).transfer(p.host, gs[i].amount);
            emit GiftReclaimed(potId, i, p.host, gs[i].token, gs[i].amount);
        }
    }

    function getPot(uint256 potId) external view returns (Pot memory) { return _pots[potId]; }
    function getGifts(uint256 potId) external view returns (Gift[] memory) { return _gifts[potId]; }
    function getGift(uint256 potId, uint256 i) external view returns (Gift memory) { return _gifts[potId][i]; }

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
