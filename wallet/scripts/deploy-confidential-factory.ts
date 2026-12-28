/**
 * Deploy the ERC-7984 stack on the selected network: the ConfidentialERC20Wrapper and ConfidentialNotePool
 * implementations and the ConfidentialERC20WrapperFactory that deploys tokens from them (see
 * create-confidential-token.ts).
 *
 * Records them under `confidentialFactory` in scripts/deployments/<network>.json, keeping the file's other sections.
 *
 * Environment:
 *   MIN_NOTE_CONFIRMATIONS  required: the fewest blocks every pool of this implementation waits before releasing a
 *                           new note's x and y. Fixed in the pool implementation; at least as deep as the chain can
 *                           reorganise.
 *
 * Example:
 *   MIN_NOTE_CONFIRMATIONS=20 npx hardhat run scripts/deploy-confidential-factory.ts --network sepolia-arbitrum
 */

import hre from "hardhat";
import { waitForDeploymentConfirmation } from "./deploy-utils";
import { saveDeploymentRecord } from "./deployment-io";

function requireUint32(name: string): number {
  const raw = process.env[name]?.trim();
  if (!raw || !/^\d+$/.test(raw) || Number(raw) > 0xffffffff) {
    throw new Error(`Set ${name} to a uint32`);
  }
  return Number(raw);
}

async function deploy(name: string, args: unknown[]): Promise<string> {
  const contract = await hre.ethers.deployContract(name, args);
  await contract.waitForDeployment();
  await waitForDeploymentConfirmation(contract, hre);
  const address = await contract.getAddress();
  console.log(`${name}:`, address);
  return address;
}

async function main() {
  const minNoteConfirmations = requireUint32("MIN_NOTE_CONFIRMATIONS");
  const [deployer] = await hre.ethers.getSigners();
  const chainId = Number((await hre.ethers.provider.getNetwork()).chainId);
  const networkName = hre.network.name;

  console.log("Network:", networkName, "chainId:", chainId);
  console.log("Deployer:", deployer.address);
  console.log("Balance:", hre.ethers.formatEther(await hre.ethers.provider.getBalance(deployer.address)), "(native token)");

  const tokenImplementation = await deploy("ConfidentialERC20Wrapper", []);
  const poolImplementation = await deploy("ConfidentialNotePool", [minNoteConfirmations]);
  const factoryAddress = await deploy("ConfidentialERC20WrapperFactory", [tokenImplementation, poolImplementation]);

  const factory = await hre.ethers.getContractAt("ConfidentialERC20WrapperFactory", factoryAddress);
  if ((await factory.tokenImplementation()) !== tokenImplementation || (await factory.poolImplementation()) !== poolImplementation) {
    throw new Error("The factory does not point at the implementations just deployed");
  }

  const deploymentPath = saveDeploymentRecord(
    {
      network: networkName,
      chainId,
      confidentialFactory: {
        tokenImplementation,
        poolImplementation,
        minNoteConfirmations,
        factory: factoryAddress,
        blockNumber: await hre.ethers.provider.getBlockNumber(),
        deployedAt: new Date().toISOString(),
      },
    },
    networkName
  );
  console.log("\nWrote", deploymentPath);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
