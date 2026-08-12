pragma solidity ^0.8.17;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/ERC20Pausable.sol";
import "../../ethereum/contracts/utils/OwnableContract.sol";


contract WRXD is ERC20, ERC20Pausable, OwnableContract {

    uint8 private immutable tokenDecimals;

    constructor() ERC20("Wrapped Radiant", "WRXD") {
        tokenDecimals = 8;
    }

    function decimals() public view override returns (uint8) {
        return tokenDecimals;
    }

    function mint(address account, uint256 amount) external onlyOwner returns (bool) {
        _mint(account, amount);
        return true;
    }

    function pause() external onlyOwner { _pause(); }
    function unpause() external onlyOwner { _unpause(); }

    function burn(uint256 amount) public onlyOwner {
        _burn(msg.sender, amount);
    }

    function finishMinting() public onlyOwner returns (bool) {
        return false;
    }

    function renounceOwnership() public override onlyOwner {
        revert("renouncing ownership is blocked");
    }

    function _beforeTokenTransfer(address from, address to, uint256 amount)
        internal override(ERC20, ERC20Pausable)
    {
        super._beforeTokenTransfer(from, to, amount);
    }
}

