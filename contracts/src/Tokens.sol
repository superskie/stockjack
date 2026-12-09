// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// Minimal owner gate.
abstract contract Owned {
    address public owner;
    event OwnerChanged(address indexed owner);
    error NotOwner();

    constructor(address o) { owner = o; emit OwnerChanged(o); }
    modifier onlyOwner() { if (msg.sender != owner) revert NotOwner(); _; }
    function setOwner(address o) external onlyOwner { owner = o; emit OwnerChanged(o); }
}

/// Minimal ERC20 (no permit, no hooks). Good enough for testnet mocks.
abstract contract ERC20 {
    string public name;
    string public symbol;
    uint8 public immutable decimals;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 amount);
    event Approval(address indexed owner, address indexed spender, uint256 amount);

    constructor(string memory n, string memory s, uint8 d) { name = n; symbol = s; decimals = d; }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _move(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 a = allowance[from][msg.sender];
        if (a != type(uint256).max) allowance[from][msg.sender] = a - amount;
        _move(from, to, amount);
        return true;
    }

    function _move(address from, address to, uint256 amount) internal {
        balanceOf[from] -= amount;
        unchecked { balanceOf[to] += amount; }
        emit Transfer(from, to, amount);
    }

    function _mint(address to, uint256 amount) internal {
        totalSupply += amount;
        unchecked { balanceOf[to] += amount; }
        emit Transfer(address(0), to, amount);
    }
}

/// Testnet USDC mock (6 decimals). Only the owner (the Stockjack relayer) can mint.
contract TestUSDC is ERC20, Owned {
    constructor(address o) ERC20("Test USDC (Stockjack testnet)", "tUSDC", 6) Owned(o) {}
    function mint(address to, uint256 amount) external onlyOwner { _mint(to, amount); }
}

/// Testnet stock mock, e.g. "NVIDIA testnet stock (Stockjack)" / "tNVDA".
/// NOT a Coinbase tokenized stock. It has no value. Only the minter (the router) can mint.
contract TestStock is ERC20, Owned {
    address public minter;
    string public ticker;
    event MinterChanged(address indexed minter);
    error NotMinter();

    constructor(address o, string memory n, string memory s, string memory t) ERC20(n, s, 18) Owned(o) { ticker = t; }
    function setMinter(address m) external onlyOwner { minter = m; emit MinterChanged(m); }
    function mint(address to, uint256 amount) external {
        if (msg.sender != minter) revert NotMinter();
        _mint(to, amount);
    }
}
