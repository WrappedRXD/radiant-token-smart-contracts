pragma solidity ^0.8.17;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/ERC20Pausable.sol";
import "../utils/OwnableContract.sol";


contract WRXD is ERC20, ERC20Pausable, OwnableContract {

    uint8 private immutable tokenDecimals;
    bool public mintingFinished;
    event MintFinished();
    event BurnRestored(address indexed account, uint256 amount);
    event Mint(address indexed to, uint256 amount);
    event Burn(address indexed burner, uint256 value);

    constructor() ERC20("Wrapped Radiant", "WRXD") {
        tokenDecimals = 8;
    }

    function decimals() public view override returns (uint8) {
        return tokenDecimals;
    }

    function mint(address account, uint256 amount) external onlyOwner returns (bool) {
        require(!mintingFinished, "minting is finished");
        emit Mint(account, amount);
        _mint(account, amount);
        return true;
    }

    function pause() external onlyOwner { _pause(); }
    function unpause() external onlyOwner { _unpause(); }

    function burn(uint256 amount) public onlyOwner {
        _burn(msg.sender, amount);
        emit Burn(msg.sender, amount);
    }

    /// @notice Permanently ends new issuance.
    function finishMinting() public onlyOwner returns (bool) {
        require(!mintingFinished, "minting is finished");
        mintingFinished = true;
        emit MintFinished();
        return true;
    }

    /// @notice Restores a canceled burn even when new issuance has ended.
    function restoreBurn(address account, uint256 amount) external onlyOwner returns (bool) {
        _mint(account, amount);
        emit BurnRestored(account, amount);
        return true;
    }

    function renounceOwnership() public override onlyOwner {
        revert("renouncing ownership is blocked");
    }

    function _beforeTokenTransfer(address from, address to, uint256 amount)
        internal override(ERC20, ERC20Pausable)
    {
        super._beforeTokenTransfer(from, to, amount);
    }

    function _approve(address owner_, address spender, uint256 amount) internal override {
        require(!paused(), "Pausable: paused");
        super._approve(owner_, spender, amount);
    }

    function decreaseApproval(address spender, uint256 subtractedValue) external returns (bool) {
        uint256 currentAllowance = allowance(msg.sender, spender);
        uint256 newAllowance = subtractedValue >= currentAllowance ? 0 : currentAllowance - subtractedValue;
        _approve(msg.sender, spender, newAllowance);
        return true;
    }

    function increaseApproval(address spender, uint256 addedValue) external returns (bool) {
        _approve(msg.sender, spender, allowance(msg.sender, spender) + addedValue);
        return true;
    }
}

