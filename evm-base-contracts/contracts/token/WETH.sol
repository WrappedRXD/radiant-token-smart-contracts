pragma solidity ^0.8.17;

import "../token/WrappedToken.sol";


contract WETH is WrappedToken {
	constructor() WrappedToken("Wrapped ETH", "WETH", 18) {}
}

