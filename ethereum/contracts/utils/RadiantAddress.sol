pragma solidity ^0.8.17;

library RadiantAddress {
    /// @notice Validates a canonical Base58Check P2PKH or P2SH address for the Ethereum/Radiant pair.
    function isValid(string memory address_, bool mainnet) internal pure returns (bool) {
        bytes memory encoded = bytes(address_);
        bytes memory alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
        if (encoded.length < 25 || encoded.length > 35) return false;

        uint value;
        uint leadingZeros;
        while (leadingZeros < encoded.length && encoded[leadingZeros] == "1") ++leadingZeros;
        for (uint i = leadingZeros; i < encoded.length; ++i) {
            uint digit;
            while (digit < alphabet.length && alphabet[digit] != encoded[i]) ++digit;
            if (digit == alphabet.length) return false;
            value = value * 58 + digit;
        }
        if (value >> 200 != 0) return false;

        bytes25 decoded = bytes25(uint200(value));
        uint padding;
        while (padding < decoded.length && decoded[padding] == 0) ++padding;
        if (padding != leadingZeros) return false;
        uint8 version = uint8(decoded[0]);
        if (mainnet ? (version != 0 && version != 5) : (version != 111 && version != 196)) return false;
        return uint32(value) == uint32(bytes4(sha256(abi.encodePacked(sha256(abi.encodePacked(bytes21(decoded)))))));
    }
}
