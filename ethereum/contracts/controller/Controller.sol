pragma solidity ^0.8.17;

import "../utils/OwnableContract.sol";
import "../utils/OwnableContractOwner.sol";
import "../controller/ControllerInterface.sol";
import "../token/WRXD.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "../factory/MembersInterface.sol";


interface BurnRecoveryFactory {
    function recoverBurnRequest(bytes32 requestHash, string calldata conflictingTxid) external;
}

contract Controller is ControllerInterface, OwnableContract, OwnableContractOwner {

    WRXD public token;
    MembersInterface public members;
    address public factory;

    constructor(WRXD _token) public {
        require(address(_token) != address(0), "invalid _token address");
        token = _token;
    }

    modifier onlyFactory() {
        require(msg.sender == factory, "sender not authorized for minting or burning.");
        _;
    }

    // setters
    event MembersSet(MembersInterface indexed members);

    function setMembers(MembersInterface _members) external onlyOwner returns (bool) {
        require(address(_members) != address(0), "invalid _members address");
        members = _members;
        emit MembersSet(members);
        return true;
    }

    event FactorySet(address indexed factory);

    function setFactory(address _factory) external onlyOwner returns (bool) {
        require(_factory != address(0), "invalid _factory address");
        factory = _factory;
        emit FactorySet(factory);
        return true;
    }

    // only owner actions on token
    event Paused();

    function pause() external onlyOwner returns (bool) {
        token.pause();
        emit Paused();
        return true;
    }

    event Unpaused();

    function unpause() external onlyOwner returns (bool) {
        token.unpause();
        emit Unpaused();
        return true;
    }

    // only factory actions on token
    function mint(address to, uint amount) external onlyFactory returns (bool) {
        require(to != address(0), "invalid to address");
        require(!token.paused(), "token is paused.");
        require(token.mint(to, amount), "minting failed.");
        return true;
    }

    function burn(uint value) external onlyFactory returns (bool) {
        require(!token.paused(), "token is paused.");
        token.burn(value);
        return true;
    }

    /// @notice Permanently blocks newly issued WRXD while preserving burn refunds.
    function finishMinting() external onlyOwner returns (bool) {
        return token.finishMinting();
    }

    /// @notice Reports whether new issuance has been permanently closed.
    function mintingFinished() external view returns (bool) {
        return token.mintingFinished();
    }

    /// @notice Forwards a governance-approved recovery to the configured Factory.
    function recoverBurn(bytes32 requestHash, string calldata conflictingTxid) external onlyOwner {
        BurnRecoveryFactory(factory).recoverBurnRequest(requestHash, conflictingTxid);
    }

    /// @notice Restores WRXD previously destroyed by a canceled redemption.
    function refundBurn(address to, uint amount) external onlyFactory returns (bool) {
        return token.restoreBurn(to, amount);
    }

    // all accessible
    function isCustodian(address addr) external view returns (bool) {
        return members.isCustodian(addr);
    }

    function isMerchant(address addr) external view returns (bool) {
        return members.isMerchant(addr);
    }

    function getWRXD() external view returns (IERC20) {
        return token;
    }

    // overriding
    function renounceOwnership() public override onlyOwner {
        revert("renouncing ownership is blocked.");
    }
}
