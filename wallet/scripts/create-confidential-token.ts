/**
 * Create a ConfidentialERC20Wrapper, its note pool and their forwarders through the ConfidentialERC20WrapperFactory
 * recorded by deploy-confidential-factory.ts, and record the addresses under `confidentialTokens.<SYMBOL>` in
 * scripts/deployments/<network>.json.
 *
 * Environment:
 *   UNDERLYING             required: the ERC-20 to wrap
 *   NAME, SYMBOL           required: the token's name and symbol (the token's forwarder signs under NAME, the
 *                          pool's under "NAME Note Pool")
 *   NOTE_CONFIRMATIONS     required: the pool's confirmation count, at least the implementation's minimum
 *   OWNER                  owner of the token and the pool; default: the deployer
 *   PAUSER                 the account allowed to pause; default: the owner. Set it to 0x0000000000000000000000000000000000000000 to disable pausing
 *   DENYLIST_SELECTOR      the underlying's `(address) -> bool` blacklist getter, e.g. 0xfe575a87 (USDC
 *                          isBlacklisted); default: none
 *   CONTRACT_URI           ERC-7572 contract metadata URI; default: empty
 *   FACTORY                the factory; default: the recorded `confidentialFactory.factory`
 *
 * Example:
 *   UNDERLYING=0x4Ed6d719D16C157F90331dd438F70C9119056876 NAME="Confidential Test USDC" SYMBOL=cTUSDC \
 *   NOTE_CONFIRMATIONS=20 npx hardhat run scripts/create-confidential-token.ts --network sepolia-arbitrum
 */

import * as fs from "fs";
import hre from "hardhat";
import { DeploymentRecord } from "./deployment-types";
import { getDeploymentFilePath, loadDeploymentResult, saveDeploymentRecord } from "./deployment-io";

function env(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

function requireEnv(name: string): string {
  const value = env(name);
  if (!value) throw new Error(`Set ${name}`);
  return value;
}

async function main() {
  const [deployer] = await hre.ethers.getSigners();
  const chainId = Number((await hre.ethers.provider.getNetwork()).chainId);
  const networkName = hre.network.name;
  const deploymentPath = getDeploymentFilePath(networkName);
  const record: Partial<DeploymentRecord> = fs.existsSync(deploymentPath) ? loadDeploymentResult(deploymentPath) : {};

  const factoryAddress = hre.ethers.getAddress(env("FACTORY") ?? record.confidentialFactory?.factory ?? "");
  const owner = hre.ethers.getAddress(env("OWNER") ?? deployer.address);
  const config = {
    underlying: hre.ethers.getAddress(requireEnv("UNDERLYING")),
    name: requireEnv("NAME"),
    symbol: requireEnv("SYMBOL"),
    contractURI: env("CONTRACT_URI") ?? "",
    owner,
    pauser: hre.ethers.getAddress(env("PAUSER") ?? owner),
    underlyingDenyListSelector: env("DENYLIST_SELECTOR") ?? "0x00000000",
  };
  const noteConfirmations = Number(requireEnv("NOTE_CONFIRMATIONS"));

  console.log("Network:", networkName, "chainId:", chainId);
  console.log("Deployer:", deployer.address);
  console.log("Factory:", factoryAddress);
  console.log("Config:", { ...config, noteConfirmations });

  const factory = await hre.ethers.getContractAt("ConfidentialERC20WrapperFactory", factoryAddress, deployer);
  const receipt = await (await factory.createToken(config, noteConfirmations)).wait();
  const event = receipt!.logs
    .map((log: any) => {
      try {
        return factory.interface.parseLog(log);
      } catch {
        return null;
      }
    })
    .find((parsed: any) => parsed?.name === "ConfidentialTokenCreated");
  if (!event) throw new Error("No ConfidentialTokenCreated event in the receipt");
  const [token, underlying, , tokenForwarder, pool, poolForwarder] = event.args;

  const deployed = {
    token,
    tokenForwarder,
    pool,
    poolForwarder,
    underlying,
    name: config.name,
    symbol: config.symbol,
    owner: config.owner,
    pauser: config.pauser,
    noteConfirmations,
    underlyingDenyListSelector: config.underlyingDenyListSelector,
    contractURI: config.contractURI,
    factory: factoryAddress,
    blockNumber: receipt!.blockNumber,
    transactionHash: receipt!.hash,
  };
  saveDeploymentRecord(
    {
      network: networkName,
      chainId,
      confidentialTokens: { ...(record.confidentialTokens ?? {}), [config.symbol]: deployed },
    },
    networkName
  );

  console.log("\n=== Addresses ===");
  console.log("Token:          ", token);
  console.log("Token forwarder:", tokenForwarder);
  console.log("Pool:           ", pool);
  console.log("Pool forwarder: ", poolForwarder);
  console.log("\nWrote", deploymentPath);
  console.log(
    `\nThe token runs the factory's implementation. If that is older than this source, its owner upgrades it with\n` +
      `SYMBOL='${config.symbol}' npm run upgrade:confidential-token -- --network ${networkName}`
  );
  if (owner !== deployer.address) {
    console.log(`\n${owner} owns the token and the pool; the deployer holds no role.`);
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
