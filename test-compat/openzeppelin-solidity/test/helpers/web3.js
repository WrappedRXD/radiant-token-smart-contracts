function ethSendTransaction(transaction) {
  return web3.eth.sendTransaction(transaction);
}

function ethGetBalance(address) {
  return web3.eth.getBalance(address);
}

module.exports = { ethSendTransaction, ethGetBalance };
