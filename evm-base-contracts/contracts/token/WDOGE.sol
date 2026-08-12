pragma solidity ^0.8.17;

import "../token/WrappedToken.sol";


contract WDOGE is WrappedToken {
	constructor() WrappedToken("Wrapped DOGE", "WDOGE", 8) {}
}

