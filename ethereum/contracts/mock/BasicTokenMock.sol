pragma solidity ^0.8.17;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";


contract BasicTokenMock is ERC20 {

    constructor(address _initialAccount, uint256 _initialBalance) ERC20("Basic Token", "BASIC") {
        _mint(_initialAccount, _initialBalance);
    }
}
