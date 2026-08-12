pragma solidity ^0.8.17;

import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";


// empty block is used as this contract just inherits others.
contract OwnableContract is Ownable {
	address private pendingOwner;
	function transferOwnership(address newOwner) public override onlyOwner {
		require(newOwner != address(0), "Ownable: new owner is the zero address");
		pendingOwner = newOwner;
	}
	function claimOwnership() external {
		require(msg.sender == pendingOwner, "not pending owner");
		_transferOwnership(msg.sender);
		pendingOwner = address(0);
	}
	function reclaimToken(IERC20 token) external onlyOwner {
		token.transfer(owner(), token.balanceOf(address(this)));
	}
}
