const Web3 = require("web3");

function hardhatProvider() {
  const provider = new Web3.providers.HttpProvider("http://127.0.0.1:8545");
  const normalize = payload => {
    if (payload.method === "eth_getBlockByNumber" && typeof payload.params[0] === "number") {
      payload.params[0] = `0x${payload.params[0].toString(16)}`;
    }
    return payload;
  };
  const send = provider.send.bind(provider);

  provider.send = (payload, callback) => send(normalize(payload), callback);
  provider.sendAsync = (payload, callback) => send(normalize(payload), callback);

  return provider;
}

module.exports = {
  solc: {
    optimizer: {
      enabled: true,
      runs: 200
    }
  },

  compilers: {
	solc: {
	  version: "0.8.17",
	}
  },
  contracts_directory: "./contracts",
  networks: {
    development: {
      provider: hardhatProvider,
      gas: 6000000,
      gasPrice: 40000000000,
      network_id: "*" // Match any network id
    },
    coverage: {
      host: "localhost",
      network_id: "*",
      port: 8555,         // <-- If you change this, also set the port option in .solcover.js.
      gas: 0xfffffffffff, // <-- Use this high gas value
      gasPrice: 0x01      // <-- Use this low gas price
    },
  },
};
