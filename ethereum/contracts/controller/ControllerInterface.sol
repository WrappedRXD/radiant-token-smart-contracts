pragma solidity ^0.8.17;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";


interface ControllerInterface {
    function mint(address to, uint amount) external returns (bool);
    function mintingFinished() external view returns (bool);
    function refundBurn(address to, uint amount) external returns (bool);
    function burn(uint value) external returns (bool);
    function isCustodian(address addr) external view returns (bool);
    function isMerchant(address addr) external view returns (bool);
    function getWRXD() external view returns (IERC20);
}
