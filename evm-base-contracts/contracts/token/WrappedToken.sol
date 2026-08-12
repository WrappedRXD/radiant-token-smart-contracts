pragma solidity ^0.8.17;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/ERC20Pausable.sol";
import "../utils/OwnableContract.sol";


contract WrappedToken is ERC20, ERC20Pausable, OwnableContract {

    uint8 private immutable tokenDecimals;
    event Mint(address indexed to, uint256 amount);
    event Burn(address indexed burner, uint256 value);

    constructor(string memory tokenName, string memory tokenSymbol, uint8 decimals_) ERC20(tokenName, tokenSymbol) {
        tokenDecimals = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return tokenDecimals;
    }

    function mint(address account, uint256 amount) external onlyOwner returns (bool) {
        emit Mint(account, amount);
        _mint(account, amount);
        return true;
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    function burn(uint256 amount) public onlyOwner {
        _burn(msg.sender, amount);
        emit Burn(msg.sender, amount);
    }

    function finishMinting() public onlyOwner returns (bool) {
        return false;
    }

    function mintingFinished() external pure returns (bool) {
        return false;
    }

    function renounceOwnership() public override onlyOwner {
        revert("renouncing ownership is blocked");
    }

    function _beforeTokenTransfer(address from, address to, uint256 amount)
        internal
        override(ERC20, ERC20Pausable)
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

