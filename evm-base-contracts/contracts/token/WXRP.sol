pragma solidity ^0.8.17;

import "../token/WrappedToken.sol";


contract WXRP is WrappedToken {
	constructor() WrappedToken("Wrapped XRP", "WXRP", 6) {}
}

