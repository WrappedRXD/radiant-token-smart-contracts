pragma solidity 0.8.17;

import "../evm-base-contracts/contracts/token/WrappedToken.sol";


contract WRXD is WrappedToken {
	constructor() WrappedToken("Wrapped Radiant", "WRXD", 8) {}
}

