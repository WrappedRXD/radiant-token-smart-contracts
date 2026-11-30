pragma solidity ^0.8.17;

import "../utils/OwnableContract.sol";
import "../utils/RadiantAddress.sol";
import "../controller/ControllerInterface.sol";


contract Factory is OwnableContract {

    enum RequestStatus {PENDING, CANCELED, APPROVED, REJECTED}

    struct Request {
        address requester; // sender of the request.
        uint amount; // amount of WRXD to mint/burn.
        string rxdDepositAddress; // custodian's rxd address in mint, merchant's rxd address in burn.
        string rxdTxid; // bitcoin txid for sending/redeeming rxd in the mint/burn process.
        uint nonce; // serial number allocated for each request.
        uint timestamp; // time of the request creation.
        RequestStatus status; // status of the request.
    }

    ControllerInterface public controller;

    // mapping between merchant to the corresponding custodian deposit address, used in the minting process.
    // by using a different deposit address per merchant the custodian can identify which merchant deposited.
    mapping(address=>string) public custodianBtcDepositAddress;

    // mapping between merchant to the its deposit address where rxd should be moved to, used in the burning process.
    mapping(address=>string) public merchantBtcDepositAddress;

    // mapping between a mint request hash and the corresponding request nonce. 
    mapping(bytes32=>uint) public mintRequestNonce;

    // mapping between a burn request hash and the corresponding request nonce.
    mapping(bytes32=>uint) public burnRequestNonce;

    Request[] public mintRequests;
    Request[] public burnRequests;

    mapping(bytes32 => bool) public usedRxdTransactions;
    mapping(bytes32 => bytes32) public burnPayout;
    mapping(bytes32 => bool) private reservedRxdPayouts;
    mapping(bytes32 => address) private depositAddressMerchant;
    uint public outstandingRedemptions;

    constructor(ControllerInterface _controller) public {
        require(address(_controller) != address(0), "invalid _controller address");
        controller = _controller;
        _transferOwnership(address(_controller));
    }

    modifier onlyMerchant() {
        require(controller.isMerchant(msg.sender), "sender not a merchant.");
        _;
    }

    modifier onlyCustodian() {
        require(controller.isCustodian(msg.sender), "sender not a custodian.");
        _;
    }

    event CustodianBtcDepositAddressSet(address indexed merchant, address indexed sender, string rxdDepositAddress);

    function setCustodianBtcDepositAddress(
        address merchant,
        string calldata rxdDepositAddress
    )
        external
        onlyCustodian
        returns (bool) 
    {
        require(merchant != address(0), "invalid merchant address");
        require(controller.isMerchant(merchant), "merchant address is not a real merchant.");
        require(!isEmptyString(rxdDepositAddress), "invalid rxd deposit address");
        bytes32 addressHash = keccak256(bytes(rxdDepositAddress));
        address assignedMerchant = depositAddressMerchant[addressHash];
        require(assignedMerchant == address(0) || assignedMerchant == merchant, "deposit address already assigned");
        depositAddressMerchant[addressHash] = merchant;
        custodianBtcDepositAddress[merchant] = rxdDepositAddress;
        emit CustodianBtcDepositAddressSet(merchant, msg.sender, rxdDepositAddress);
        return true;
    }

    event MerchantBtcDepositAddressSet(address indexed merchant, string rxdDepositAddress);

    function setMerchantBtcDepositAddress(string calldata rxdDepositAddress) external onlyMerchant returns (bool) {
        require(RadiantAddress.isValid(rxdDepositAddress, block.chainid == 1), "invalid RXD payout address");

        merchantBtcDepositAddress[msg.sender] = rxdDepositAddress;
        emit MerchantBtcDepositAddressSet(msg.sender, rxdDepositAddress);
        return true; 
    }

    event MintRequestAdd(
        uint indexed nonce,
        address indexed requester,
        uint amount,
        string rxdDepositAddress,
        string rxdTxid,
        uint timestamp,
        bytes32 requestHash
    );

    function addMintRequest(
        uint amount,
        string calldata rxdTxid,
        string calldata rxdDepositAddress
    )
        external
        onlyMerchant
        returns (bool)
    {
        require(amount > 0, "amount is zero");
        require(!controller.mintingFinished(), "minting is finished");
        require(!isEmptyString(rxdDepositAddress), "invalid rxd deposit address"); 
        require(compareStrings(rxdDepositAddress, custodianBtcDepositAddress[msg.sender]), "wrong rxd deposit address");
        bytes32 txid = parseRxdTxid(rxdTxid);
        require(!usedRxdTransactions[txid] && !reservedRxdPayouts[txid], "RXD transaction already used");

        uint nonce = mintRequests.length;
        uint timestamp = getTimestamp();

        Request memory request = Request({
            requester: msg.sender,
            amount: amount,
            rxdDepositAddress: rxdDepositAddress,
            rxdTxid: rxdTxid,
            nonce: nonce,
            timestamp: timestamp,
            status: RequestStatus.PENDING
        });

        bytes32 requestHash = calcRequestHash(request);
        mintRequestNonce[requestHash] = nonce; 
        mintRequests.push(request);

        emit MintRequestAdd(nonce, msg.sender, amount, rxdDepositAddress, rxdTxid, timestamp, requestHash);
        return true;
    }

    event MintRequestCancel(uint indexed nonce, address indexed requester, bytes32 requestHash);

    function cancelMintRequest(bytes32 requestHash) external onlyMerchant returns (bool) {
        uint nonce;
        Request memory request;

        (nonce, request) = getPendingMintRequest(requestHash);

        require(msg.sender == request.requester, "cancel sender is different than pending request initiator");
        mintRequests[nonce].status = RequestStatus.CANCELED;

        emit MintRequestCancel(nonce, msg.sender, requestHash);
        return true;
    }

    event MintConfirmed(
        uint indexed nonce,
        address indexed requester,
        uint amount,
        string rxdDepositAddress,
        string rxdTxid,
        uint timestamp,
        bytes32 requestHash
    );

    function confirmMintRequest(bytes32 requestHash) external onlyCustodian returns (bool) {
        uint nonce;
        Request memory request;

        (nonce, request) = getPendingMintRequest(requestHash);
        require(controller.isMerchant(request.requester), "requester is no longer a merchant");

        bytes32 txid = parseRxdTxid(request.rxdTxid);
        require(!reservedRxdPayouts[txid], "RXD transaction already reserved");
        consumeRxdTxid(txid);
        mintRequests[nonce].status = RequestStatus.APPROVED;
        require(controller.mint(request.requester, request.amount), "mint failed");

        emit MintConfirmed(
            request.nonce,
            request.requester,
            request.amount,
            request.rxdDepositAddress,
            request.rxdTxid,
            request.timestamp,
            requestHash
        );
        return true;
    }

    event MintRejected(
        uint indexed nonce,
        address indexed requester,
        uint amount,
        string rxdDepositAddress,
        string rxdTxid,
        uint timestamp,
        bytes32 requestHash
    );

    function rejectMintRequest(bytes32 requestHash) external onlyCustodian returns (bool) {
        uint nonce;
        Request memory request;

        (nonce, request) = getPendingMintRequest(requestHash);

        mintRequests[nonce].status = RequestStatus.REJECTED;

        emit MintRejected(
            request.nonce,
            request.requester,
            request.amount,
            request.rxdDepositAddress,
            request.rxdTxid,
            request.timestamp,
            requestHash
        );
        return true;
    }

    event Burned(
        uint indexed nonce,
        address indexed requester,
        uint amount,
        string rxdDepositAddress,
        uint timestamp,
        bytes32 requestHash
    );

    function burn(uint amount) external onlyMerchant returns (bool) {
        require(amount > 0, "amount is zero");
        string memory rxdDepositAddress = merchantBtcDepositAddress[msg.sender];
        require(!isEmptyString(rxdDepositAddress), "merchant rxd deposit address was not set"); 

        uint nonce = burnRequests.length;
        uint timestamp = getTimestamp();

        // set txid as empty since it is not known yet.
        string memory rxdTxid = "";

        Request memory request = Request({
            requester: msg.sender,
            amount: amount,
            rxdDepositAddress: rxdDepositAddress,
            rxdTxid: rxdTxid,
            nonce: nonce,
            timestamp: timestamp,
            status: RequestStatus.PENDING
        });

        bytes32 requestHash = calcRequestHash(request);
        burnRequestNonce[requestHash] = nonce; 
        burnRequests.push(request);
        outstandingRedemptions += amount;

        require(controller.getWRXD().transferFrom(msg.sender, address(controller), amount), "trasnfer tokens to burn failed");
        require(controller.burn(amount), "burn failed");

        emit Burned(nonce, msg.sender, amount, rxdDepositAddress, timestamp, requestHash);
        return true;
    }

    event BurnConfirmed(
        uint indexed nonce,
        address indexed requester,
        uint amount,
        string rxdDepositAddress,
        string rxdTxid,
        uint timestamp,
        bytes32 inputRequestHash
    );

    event BurnPayoutRegistered(bytes32 indexed requestHash, bytes32 indexed txid);

    /// @notice Records the prepared payout before its signed Radiant transaction is broadcast.
    function registerBurnPayout(bytes32 requestHash, string calldata rxdTxid) external onlyCustodian {
        getPendingBurnRequest(requestHash);
        bytes32 txid = parseRxdTxid(rxdTxid);
        require(burnPayout[requestHash] == 0, "burn already has a payout");
        require(!usedRxdTransactions[txid] && !reservedRxdPayouts[txid], "RXD transaction already used");
        burnPayout[requestHash] = txid;
        reservedRxdPayouts[txid] = true;
        emit BurnPayoutRegistered(requestHash, txid);
    }

    event BurnRefunded(bytes32 indexed requestHash, bytes32 indexed conflictingTxid, address indexed merchant, uint amount);

    /// @notice Returns the burn amount to its requester as long as no payout was registered.
    function cancelBurnRequest(bytes32 requestHash) external {
        (uint nonce, Request memory request) = getPendingBurnRequest(requestHash);
        require(msg.sender == request.requester, "only the burn requester can cancel");
        require(burnPayout[requestHash] == 0, "burn already has a payout");
        refundBurn(requestHash, nonce, request, bytes32(0));
    }

    /// @notice Records a governance-attested Radiant conflict and restores the original burn amount.
    function recoverBurnRequest(bytes32 requestHash, string calldata conflictingTxid) external onlyOwner {
        (uint nonce, Request memory request) = getPendingBurnRequest(requestHash);
        bytes32 payout = burnPayout[requestHash];
        require(payout != 0, "burn has no registered payout");
        bytes32 conflict = parseRxdTxid(conflictingTxid);
        require(conflict != payout && !usedRxdTransactions[conflict], "invalid payout conflict");
        // Keep the original payout reserved forever.
        refundBurn(requestHash, nonce, request, conflict);
    }

    /// @dev Closes the pending obligation before restoring the exact amount to the original requester.
    function refundBurn(bytes32 requestHash, uint nonce, Request memory request, bytes32 conflict) internal {
        burnRequests[nonce].status = RequestStatus.CANCELED;
        outstandingRedemptions -= request.amount;
        require(controller.refundBurn(request.requester, request.amount), "burn refund failed");
        emit BurnRefunded(requestHash, conflict, request.requester, request.amount);
    }

    function confirmBurnRequest(bytes32 requestHash, string calldata rxdTxid) external onlyCustodian returns (bool) {
        uint nonce;
        Request memory request;

        (nonce, request) = getPendingBurnRequest(requestHash);

        bytes32 txid = parseRxdTxid(rxdTxid);
        require(burnPayout[requestHash] == txid, "RXD payout is not registered");
        consumeRxdTxid(txid);
        outstandingRedemptions -= request.amount;
        burnRequests[nonce].rxdTxid = rxdTxid;
        burnRequests[nonce].status = RequestStatus.APPROVED;
        burnRequestNonce[calcRequestHash(burnRequests[nonce])] = nonce;

        emit BurnConfirmed(
            request.nonce,
            request.requester,
            request.amount,
            request.rxdDepositAddress,
            rxdTxid,
            request.timestamp,
            requestHash
        );
        return true;
    }

    function getMintRequest(uint nonce)
        external
        view
        returns (
            uint requestNonce,
            address requester,
            uint amount,
            string memory rxdDepositAddress,
            string memory rxdTxid,
            uint timestamp,
            string memory status,
            bytes32 requestHash
        )
    {
        Request memory request = mintRequests[nonce];
        string memory statusString = getStatusString(request.status); 

        requestNonce = request.nonce;
        requester = request.requester;
        amount = request.amount;
        rxdDepositAddress = request.rxdDepositAddress;
        rxdTxid = request.rxdTxid;
        timestamp = request.timestamp;
        status = statusString;
        requestHash = calcRequestHash(request);
    }

    function getMintRequestsLength() external view returns (uint length) {
        return mintRequests.length;
    }

    function getBurnRequest(uint nonce)
        external
        view
        returns (
            uint requestNonce,
            address requester,
            uint amount,
            string memory rxdDepositAddress,
            string memory rxdTxid,
            uint timestamp,
            string memory status,
            bytes32 requestHash
        )
    {
        Request storage request = burnRequests[nonce];
        string memory statusString = getStatusString(request.status); 

        requestNonce = request.nonce;
        requester = request.requester;
        amount = request.amount;
        rxdDepositAddress = request.rxdDepositAddress;
        rxdTxid = request.rxdTxid;
        timestamp = request.timestamp;
        status = statusString;
        requestHash = calcRequestHash(request);
    }

    function getBurnRequestsLength() external view returns (uint length) {
        return burnRequests.length;
    }

    /// @dev Consumes one Radiant transaction for either a mint or a redemption.
    function consumeRxdTxid(bytes32 txid) internal {
        require(!usedRxdTransactions[txid], "RXD transaction already used");
        usedRxdTransactions[txid] = true;
    }

    /// @dev Parses the case-insensitive 64-character Radiant transaction ID.
    function parseRxdTxid(string memory txid) internal pure returns (bytes32) {
        bytes memory encoded = bytes(txid);
        require(encoded.length == 64, "invalid RXD transaction ID");
        uint value;
        for (uint i = 0; i < encoded.length; i++) {
            uint digit = uint8(encoded[i]);
            if (digit >= 48 && digit <= 57) digit -= 48;
            else if (digit >= 65 && digit <= 70) digit -= 55;
            else if (digit >= 97 && digit <= 102) digit -= 87;
            else revert("invalid RXD transaction ID");
            value = (value << 4) | digit;
        }
        require(value != 0, "invalid RXD transaction ID");
        return bytes32(value);
    }

    function getTimestamp() internal view returns (uint) {
        // timestamp is only used for data maintaining purpose, it is not relied on for critical logic.
        return block.timestamp; // solhint-disable-line not-rely-on-time
    }

    function getPendingMintRequest(bytes32 requestHash) internal view returns (uint nonce, Request memory request) {
        require(requestHash != 0, "request hash is 0");
        nonce = mintRequestNonce[requestHash];
        request = mintRequests[nonce];
        validatePendingRequest(request, requestHash);
    }

    function getPendingBurnRequest(bytes32 requestHash) internal view returns (uint nonce, Request memory request) {
        require(requestHash != 0, "request hash is 0");
        nonce = burnRequestNonce[requestHash];
        request = burnRequests[nonce];
        validatePendingRequest(request, requestHash);
    }

    function validatePendingRequest(Request memory request, bytes32 requestHash) internal pure {
        require(request.status == RequestStatus.PENDING, "request is not pending");
        require(requestHash == calcRequestHash(request), "given request hash does not match a pending request");
    }

    function calcRequestHash(Request memory request) internal pure returns (bytes32) {
        return keccak256(abi.encode(
            request.requester,
            request.amount,
            request.rxdDepositAddress,
            request.rxdTxid,
            request.nonce,
            request.timestamp
        ));
    }

    function compareStrings (string memory a, string memory b) internal pure returns (bool) {
        return (keccak256(abi.encodePacked(a)) == keccak256(abi.encodePacked(b)));
    }

    function isEmptyString (string memory a) internal pure returns (bool) {
        return (compareStrings(a, ""));
    }

    function getStatusString(RequestStatus status) internal pure returns (string memory) {
        if (status == RequestStatus.PENDING) {
            return "pending";
        } else if (status == RequestStatus.CANCELED) {
            return "canceled";
        } else if (status == RequestStatus.APPROVED) {
            return "approved";
        } else if (status == RequestStatus.REJECTED) {
            return "rejected";
        } else {
            // this fallback can never be reached.
            return "unknown";
        }
    }
}
