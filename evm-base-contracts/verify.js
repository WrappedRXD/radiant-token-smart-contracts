//web3 modules
const Web3 = require('web3');

//general purpose npm moudles
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const solc = require('solc');
const rxdBalance = require('crypto-balances');

process.on('unhandledRejection', console.error.bind(console))

//contract sources
const controllerContractPath = path.join(__dirname, "./../contracts/controller/")
const factoryContractPath = path.join(__dirname, "./../contracts/factory/")
const tokenContractPath = path.join(__dirname, "./../contracts/token/")
const utilsContractPath = path.join(__dirname, "./../contracts/utils/")

const compilationInput = {
    "OwnableContract.sol" : fs.readFileSync(utilsContractPath + 'OwnableContract.sol', 'ascii'),
    "OwnableContractOwner.sol" : fs.readFileSync(utilsContractPath + 'OwnableContractOwner.sol', 'ascii'),
    "IndexedMapping.sol" : fs.readFileSync(utilsContractPath + 'IndexedMapping.sol', 'ascii'),
    "Controller.sol" : fs.readFileSync(controllerContractPath + 'Controller.sol', 'ascii'),
    "ControllerInterface.sol" : fs.readFileSync(controllerContractPath + 'ControllerInterface.sol', 'ascii'),
    "Factory.sol" : fs.readFileSync(factoryContractPath + 'Factory.sol', 'ascii'),
    "Members.sol" : fs.readFileSync(factoryContractPath + 'Members.sol', 'ascii'),
    "MembersInterface.sol" : fs.readFileSync(factoryContractPath + 'MembersInterface.sol', 'ascii'),
    "WRXD.sol" : fs.readFileSync(tokenContractPath + 'WRXD.sol', 'ascii')
};

function findImports (_path) {
    if(_path.includes("openzeppelin-solidity"))
        return { contents: fs.readFileSync(path.join(__dirname, "./../node_modules/" + _path), 'ascii') }
    else
        return { contents: fs.readFileSync(path.join(__dirname, "./../contracts/" + _path), 'ascii') }
}

const mainnetUrls = ['https://mainnet.infura.io',
                     'https://api.mycryptoapi.com/eth'];


const WRXDAddress = "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599";

checkAll();

async function checkAll() {
  await(check(mainnetUrls[0]));
  await(check(mainnetUrls[1]));
}


async function check(mainnetUrl) {
    console.log("WRXD address", WRXDAddress);
    console.log("web3 url", mainnetUrl);

    let WRXDTotalSupply = 0;
    let rxdTotalInventory = 0;

    web3 = new Web3(new Web3.providers.HttpProvider(mainnetUrl));
    /////////////////////////////////////////////////////////////
    console.log("starting compilation");
    const solcOutput = await solc.compile({ sources: compilationInput }, 1, findImports);
    if(solcOutput.errors == undefined) console.log("no complication errors");
    else console.log(solcOutput.errors);
    console.log("finished compilation");

    const WRXDContract = await getContractAndCompareCode("WRXD",WRXDAddress,solcOutput);
    const totalSupply = await WRXDContract.methods.totalSupply().call();
    console.log("totalSupply", totalSupply.toString());

    WRXDTotalSupply = parseFloat(totalSupply) / (10**8);

    const controllerAddress = await WRXDContract.methods.owner().call();
    console.log("Controller", controllerAddress);
    const controllerContract = await getContractAndCompareCode("Controller",controllerAddress,solcOutput);
    console.log("Controller owner", await controllerContract.methods.owner().call());

    const membersAddress = await controllerContract.methods.members().call();
    console.log("Members", membersAddress);
    const membersContract = await getContractAndCompareCode("Members",membersAddress,solcOutput);
    console.log("members owner", await membersContract.methods.owner().call());
    const merchants = await membersContract.methods.getMerchants().call();
    console.log("merchants", merchants);
    const custodian = await membersContract.methods.custodian().call();
    console.log("custodian", custodian);

    const factoryAddress = await controllerContract.methods.factory().call();
    console.log("Factory address", factoryAddress);
    const factoryContract = await getContractAndCompareCode("Factory",factoryAddress,solcOutput);
    for(let i = 0 ; i < merchants.length; i++) {
      const merchantDepostAddress = await factoryContract.methods.merchantBtcDepositAddress(merchants[i]).call();
      if(merchantDepostAddress == "") console.log("warning: merchant", merchants[i],"deposit address undefined!!!");
      else console.log("merchant", merchants[i],"deposit address",merchantDepostAddress);

      const custodianDepositAddress = await factoryContract.methods.custodianBtcDepositAddress(merchants[i]).call();
      if(custodianDepositAddress == "") console.log("warning: merchant", merchants[i],"custodian deposit address undefined!!!");
      else {
        console.log("merchant", merchants[i],"custodian deposit address",custodianDepositAddress);
        const balanceResult = await rxdBalance(custodianDepositAddress);
        const balanceQty = parseFloat(balanceResult[0]["quantity"]);
        rxdTotalInventory += balanceQty;
      }
    }

    console.log("RXD in custoday", rxdTotalInventory);
    console.log("WRXD total supply", WRXDTotalSupply);
    if(rxdTotalInventory >= WRXDTotalSupply) console.log("RXD in custody >= WRXD total supply, ok");
    else console.log("error: RXD in custody < WRXD total supply");

    console.log("\n\n\n");
}


async function getContractAndCompareCode(contractName, address, solcOutput){
  const abi = solcOutput.contracts[contractName + ".sol:" + contractName].interface;
  const contract = await new web3.eth.Contract(JSON.parse(abi), address);
  const contractSolcCode = '0x' + (solcOutput.contracts[contractName + ".sol:" + contractName].runtimeBytecode);
  const contractDeployedCode = await web3.eth.getCode(address);

  if(contractSolcCode != contractDeployedCode){
    console.log(contractName, "code missmach");
    return null;
  }

  console.log(contractName, "code ok");
  return contract;
}
