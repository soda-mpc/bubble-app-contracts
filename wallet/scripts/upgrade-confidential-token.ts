/**
 * Upgrade a token recorded under `confidentialTokens.<SYMBOL>` in scripts/deployments/<network>.json to this source's
 * ConfidentialERC20Wrapper, and record its new implementation there. The signer must own the token. The note pool and
 * the forwarders are not touched.
 *
 * `npm run upgrade:confidential-token` runs `test:layout` first: it checks that this source reads the storage of the
 * deployed one.
 *
 * Environment:
 *   SYMBOL                 required: the token to upgrade, e.g. cSODA
 *   IMPLEMENTATION         an implementation already deployed from this source; default: deploy one. For the other
 *                          tokens of a network, pass the one the first run printed
 *
 * Example:
 *   SYMBOL=cSODA npm run upgrade:confidential-token -- --network sepolia-arbitrum
 */

import hre from "hardhat";
import { getDeploymentFilePath, loadDeploymentResult, saveDeploymentRecord } from "./deployment-io";
import { waitForDeploymentConfirmation } from "./deploy-utils";
import { checkAcl, checkBubbleAddresses, checkCode, implementationOf, readState, unexpectedChanges, upgradedTo } from "./upgrade-utils";

const CONTRACT = "ConfidentialERC20Wrapper";

async function main() {
  const symbol = process.env.SYMBOL?.trim();
  if (!symbol) throw new Error("Set SYMBOL");
  const [signer] = await hre.ethers.getSigners();
  const networkName = hre.network.name;
  const record = loadDeploymentResult(getDeploymentFilePath(networkName));
  const deployed = record.confidentialTokens?.[symbol];
  if (!deployed) throw new Error(`No ${symbol} recorded on ${networkName}`);

  const chainId = Number((await hre.ethers.provider.getNetwork()).chainId);
  if (chainId !== record.chainId) throw new Error(`Connected to chain ${chainId}, but the record is for ${record.chainId}`);
  const token = await hre.ethers.getContractAt(CONTRACT, deployed.token, signer);
  const before = await readState(token);
  if (before.symbol !== symbol) throw new Error(`${deployed.token} is ${before.symbol}, not ${symbol}`);
  if (before.owner !== signer.address) throw new Error(`${before.owner} owns ${symbol}; the signer is ${signer.address}`);
  const previous = await implementationOf(hre.ethers.provider, deployed.token);
  checkBubbleAddresses(await hre.ethers.provider.getCode(previous), chainId);
  await checkAcl(token, chainId);
  console.log("Network:", networkName, "chainId:", chainId);
  console.log("Token:", symbol, deployed.token);
  console.log("Current implementation:", previous);

  let implementation = process.env.IMPLEMENTATION?.trim();
  if (!implementation) {
    const contract = await hre.ethers.deployContract(CONTRACT, signer);
    await waitForDeploymentConfirmation(contract, hre);
    implementation = await contract.getAddress();
  }
  implementation = hre.ethers.getAddress(implementation);
  console.log("New implementation:    ", implementation);
  await checkCode(CONTRACT, implementation);
  if (implementation === previous) throw new Error(`${symbol} already runs ${implementation}`);

  await token.upgradeToAndCall.staticCall(implementation, "0x");
  const receipt = await (await token.upgradeToAndCall(implementation, "0x")).wait();
  console.log("Upgraded in:", receipt!.hash, "block", receipt!.blockNumber);

  if (upgradedTo(receipt, token) !== implementation) {
    throw new Error("The proxy does not run the new implementation");
  }
  // Before the state is compared: whatever that finds, the token runs the new implementation.
  saveDeploymentRecord(
    {
      confidentialTokens: {
        ...record.confidentialTokens,
        [symbol]: { ...deployed, implementation, upgradeBlockNumber: receipt!.blockNumber, upgradeTransactionHash: receipt!.hash },
      },
    },
    networkName
  );
  console.log(`To roll back, the owner calls upgradeToAndCall(${previous}, "0x"), and the record is edited by hand.`);

  const after = await readState(token, receipt!.blockNumber);
  for (const name of Object.keys(before)) {
    if (before[name] !== after[name]) console.log(`${name}: ${before[name]} -> ${after[name]}`);
  }
  const unexpected = unexpectedChanges(before, after);
  if (unexpected.length) throw new Error(`The token's state changed with the upgrade: ${unexpected.join(", ")}`);
  console.log("State unchanged, apart from what the token's use changes.");
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
