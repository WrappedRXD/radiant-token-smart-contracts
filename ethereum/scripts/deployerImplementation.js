module.exports.deploy = async function (inputFile, gasPriceGwei, rpcUrl, dontSendTx) {

    const Web3 = require("web3");
    const fs = require("fs");
    const path = require('path');
    const RLP = require('rlp');
    const BigNumber = require('bignumber.js')
    const solc = require('solc')

    let custodianBtcDepositAddress = "1Dcm9hCtXSwKvwL3wapouupDoJ2AQPG87h"; //RXD custodian address
    let merchantBtcDepositAddress = "16Dwdw7QvZhsz2p6Bes6yf8zy2yLTeZRkr"; //RXD merchant address

    const web3 = new Web3(new Web3.providers.HttpProvider(rpcUrl));
    const gasPrice = BigNumber(gasPriceGwei).times(10 ** 9);
    const signedTxs = [];
    let chainId;

    let nonce;
    let privateKey, account, sender;
    let privateKeyCustodian, accountCustodian, accountCustodianAddress;
    let privateKeyMerchant, accountMerchant, accountMerchantAddress;
    let accountMultiSigAddress;

    const controllerContractPath = path.join(__dirname, "../contracts/controller/");
    const factoryContractPath = path.join(__dirname, "../contracts/factory/");
    const tokenContractPath = path.join(__dirname, "../contracts/token/");
    const utilsContractPath = path.join(__dirname, "../contracts/utils/");

    const compilationInput = {
        "OwnableContract.sol" : fs.readFileSync(utilsContractPath + 'OwnableContract.sol', 'utf8'),
        "OwnableContractOwner.sol" : fs.readFileSync(utilsContractPath + 'OwnableContractOwner.sol', 'utf8'),
        "IndexedMapping.sol" : fs.readFileSync(utilsContractPath + 'IndexedMapping.sol', 'utf8'),
        "Controller.sol" : fs.readFileSync(controllerContractPath + 'Controller.sol', 'utf8'),
        "ControllerInterface.sol" : fs.readFileSync(controllerContractPath + 'ControllerInterface.sol', 'utf8'),
        "Factory.sol" : fs.readFileSync(factoryContractPath + 'Factory.sol', 'utf8'),
        "Members.sol" : fs.readFileSync(factoryContractPath + 'Members.sol', 'utf8'),
        "MembersInterface.sol" : fs.readFileSync(factoryContractPath + 'MembersInterface.sol', 'utf8'),
        "WRXD.sol" : fs.readFileSync(tokenContractPath + 'WRXD.sol', 'utf8')
    };

    function findImports (_path) {
        if(_path.includes("openzeppelin-solidity") || _path.includes("@openzeppelin"))
            return { contents: fs.readFileSync(path.join(__dirname, "../node_modules/", _path), 'utf8') }
        else
            return { contents: fs.readFileSync(path.join(__dirname, "../contracts/", _path), 'utf8') }
    }

    function sleep(ms){
        return new Promise(resolve=>{
            setTimeout(resolve,ms)
        })
    }

    function getKeyAndAccounts() {

        let content = JSON.parse(fs.readFileSync(inputFile, 'utf8'));
        privateKey = content["privateKey"]
        privateKeyCustodian = content["privateKeyCustodian"] 
        privateKeyMerchant = content["privateKeyMerchant"]
        accountMultiSigAddress = content["accountMultiSigAddress"]

        account = web3.eth.accounts.privateKeyToAccount(privateKey);
        sender = account.address;
        console.log("from",sender);

        accountCustodian = web3.eth.accounts.privateKeyToAccount(privateKeyCustodian);
        accountCustodianAddress = accountCustodian.address;
        console.log("accountCustodianAddress", accountCustodianAddress);

        accountMerchant = web3.eth.accounts.privateKeyToAccount(privateKeyMerchant);
        accountMerchantAddress = accountMerchant.address;
        console.log("accountMerchantAddress", accountMerchantAddress);

        console.log("accountMultiSigAddress", accountMultiSigAddress);
    }

    async function sendTx(txObject, fromAccount) {
        const txTo = txObject._parent.options.address;

        let gasLimit;
        try {
            gasLimit = await txObject.estimateGas();
        }
        catch (e) {
            gasLimit = 500 * 1000;
        }

        if(txTo !== null) {
            gasLimit = 500 * 1000;
        }

        gasLimit *= 1.2;
        gasLimit -= gasLimit % 1;

        const txData = txObject.encodeABI();
        const txFrom = fromAccount.address;
        const txKey = fromAccount.privateKey;

        const tx = {
            from : txFrom,
            to : txTo,
            nonce : nonce,
            data : txData,
            gas : gasLimit,
            chainId,
            gasPrice
        };

        const signedTx = await web3.eth.accounts.signTransaction(tx, txKey);
        nonce++;
        // don't wait for confirmation
        signedTxs.push(signedTx.rawTransaction)
        if (!dontSendTx) {
            await web3.eth.sendSignedTransaction(signedTx.rawTransaction, {from:fromAccount.address});
        }
    }

    async function deployContract(solcOutput, contractName, ctorArgs) {

        const actualName = contractName;
        const bytecode = solcOutput.contracts[actualName].bytecode;
        const abi = solcOutput.contracts[actualName].interface;
        const myContract = new web3.eth.Contract(JSON.parse(abi));
        const deploy = myContract.deploy({data:"0x" + bytecode, arguments: ctorArgs});

        let address = "0x" + web3.utils.sha3(RLP.encode([sender,nonce])).slice(12).substring(14);
        address = web3.utils.toChecksumAddress(address);

        await sendTx(deploy, account);

        myContract.options.address = address;

        return [address, myContract];
    }

    async function waitForEth(address) {
        const balance = await web3.eth.getBalance(address);
        console.log("checking balance for account " + address + ": " + balance.toString() + " wei");
        if(balance.toString() !== "0") {
            console.log("received " + balance.toString() + " wei");
            return;
        }
        throw new Error(
            "The address " + address + " has no ETH on this network. " +
            "This RPC does not expose unlocked accounts, so the script cannot fund it automatically. " +
            "Fund the deployer, custodian and merchant addresses with a faucet or run against a local test RPC."
        );
    }

    async function fundTestRpcAccounts() {
        const accounts = await web3.eth.getAccounts();
        console.log("accounts", accounts, accounts.length);
        if (!accounts || accounts.length === 0) {
            console.log("No unlocked accounts are available on this RPC; skipping auto-fund.");
            console.log("The deployer will continue using the private keys from the JSON file.");
            return;
        }

        const amount = BigNumber(1).times(10 ** 18) // 1 eth
        await web3.eth.sendTransaction({to: sender, from: accounts[0], value: amount});
        await web3.eth.sendTransaction({to: accountCustodianAddress, from: accounts[0], value: amount});
        await web3.eth.sendTransaction({to: accountMerchantAddress, from: accounts[0], value: amount});
    }

    async function main() {

        getKeyAndAccounts();

        /////////////////////////////////////////////////////////////
        networkType = await web3.eth.net.getNetworkType();
        if (networkType == "private") {
            await fundTestRpcAccounts();
        } else {
            console.log("Public RPC detected. getAccounts() is empty by design on public providers.");
            console.log("The script will continue with private-key-signed transactions only.");
            console.log("Seed these addresses with ETH first:");
            console.log("- deployer:", sender);
            console.log("- custodian:", accountCustodianAddress);
            console.log("- merchant:", accountMerchantAddress);
        }

        /////////////////////////////////////////////////////////////

        nonce = await web3.eth.getTransactionCount(sender, "pending");
        console.log("nonce",nonce);

        chainId = await web3.eth.net.getId()
        console.log('chainId', chainId);

        console.log("starting compilation");
        const standardInput = {
            language: "Solidity",
            sources: Object.fromEntries(Object.entries(compilationInput).map(([file, content]) => [file, { content }])),
            settings: { outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } }
        };
        const compiled = JSON.parse(solc.compile(JSON.stringify(standardInput), { import: findImports }));
        const output = { contracts: {} };
        for (const [file, contracts] of Object.entries(compiled.contracts || {})) {
            for (const [name, contract] of Object.entries(contracts)) {
                output.contracts[`${file}:${name}`] = {
                    bytecode: contract.evm.bytecode.object,
                    interface: JSON.stringify(contract.abi)
                };
            }
        }
        if (compiled.errors) console.log(compiled.errors);
        console.log("finished compilation");

        if (!dontSendTx) {
            await waitForEth(sender);
            await waitForEth(accountCustodianAddress);
            await waitForEth(accountMerchantAddress);
        }

        /////////////////////////////////////////////////////////////

        let tokenAddress, tokenContract;
        [tokenAddress, tokenContract] = await deployContract(output, "WRXD.sol:WRXD", []);
        console.log("tokenAddress: " + tokenAddress);

        let controllerAddress, controllerContract;
        [controllerAddress, controllerContract] = await deployContract(output, "Controller.sol:Controller", [tokenAddress]);
        console.log("controllerAddress: " + controllerAddress)

        let membersAddress, membersContract;
        // set sender as owner here, can use controller in final deployment.
        [membersAddress, membersContract] = await deployContract(output, "Members.sol:Members", [sender]);
        console.log("membersAddress: " + membersAddress)

        let factoryAddress, factoryContract;
        [factoryAddress, factoryContract] = await deployContract(output, "Factory.sol:Factory", [controllerAddress]);
        console.log("factoryAddress: " + factoryAddress)

        ////////////////////////////////////////////////////////////

        console.log("controllerContract.methods.setFactory: " + factoryAddress)
        await sendTx(controllerContract.methods.setFactory(factoryAddress), account);

        console.log("controllerContract.methods.setMembers: " + membersAddress)
        await sendTx(controllerContract.methods.setMembers(membersAddress), account);

        ////////////////////////////////////////////////////////////

        console.log("tokenContract.methods.transferOwnership: " + controllerAddress)
        await sendTx(tokenContract.methods.transferOwnership(controllerAddress), account);

        console.log("controllerContract.methods.callClaimOwnership: " + tokenAddress)
        await sendTx(controllerContract.methods.callClaimOwnership(tokenAddress), account);

        ////////////////////////////////////////////////////////////

        console.log("membersContract.methods.setCustodian: " + accountCustodianAddress)
        await sendTx(membersContract.methods.setCustodian(accountCustodianAddress), account);

        console.log("membersContract.methods.addMerchant: " + accountMerchantAddress)
        await sendTx(membersContract.methods.addMerchant(accountMerchantAddress), account);

        ////////////////////////////////////////////////////////////

        console.log("controllerContract.methods.transferOwnership: " + accountMultiSigAddress)
        await sendTx(controllerContract.methods.transferOwnership(accountMultiSigAddress), account);

        console.log("membersContract.methods.transferOwnership: " + accountMultiSigAddress)
        await sendTx(membersContract.methods.transferOwnership(accountMultiSigAddress), account);

        ////////////////////////////////////////////////////////////

        console.log("waiting to make sure the custodian and merchant were added on chain.")
        await sleep(20000)

        nonce = await web3.eth.getTransactionCount(accountCustodianAddress);
        console.log("accountCustodianAddress nonce: " + nonce);
        console.log("factoryContract.methods.setCustodianBtcDepositAddress: " + accountMerchantAddress + ", " + custodianBtcDepositAddress);
        await sendTx(factoryContract.methods.setCustodianBtcDepositAddress(accountMerchantAddress, custodianBtcDepositAddress), accountCustodian);

        nonce = await web3.eth.getTransactionCount(accountMerchantAddress);
        console.log("accountMerchantAddress nonce: " + nonce);
        console.log("factoryContract.methods.setMerchantBtcDepositAddress: " + merchantBtcDepositAddress);
        await sendTx(factoryContract.methods.setMerchantBtcDepositAddress(merchantBtcDepositAddress), accountMerchant);

        nonce = await web3.eth.getTransactionCount(sender);

        ////////////////////////////////////////////////////////////

        console.log("last nonce is", nonce);

        ////////////////////////////////////////////////////////////

        console.log("next step: multisig should claim ownership for controller and members.")
    }

    await main();
};
