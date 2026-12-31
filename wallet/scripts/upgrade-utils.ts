/** The checks of upgrade-confidential-token.ts, shared with the tests. */
import hre from "hardhat";
import type { Provider } from "ethers";
import { BUBBLE_GETTERS, bubbleAddress } from "../test/helpers/bubbleAddresses";
import { GCACL_ABI, findEventsInReceipt } from "../test/helpers/testHelpers";

/** keccak256("eip1967.proxy.implementation") - 1 */
export const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

/** The implementation an ERC-1967 proxy points to. */
export async function implementationOf(provider: Provider, proxy: string): Promise<string> {
  return hre.ethers.getAddress(hre.ethers.dataSlice(await provider.getStorage(proxy, IMPLEMENTATION_SLOT), 12));
}

/** The implementation the upgrade in `receipt` set, from its event: a node that lags behind could still read the old one. */
export function upgradedTo(receipt: any, token: any): string | undefined {
  return findEventsInReceipt(receipt, token, "Upgraded").at(-1)?.args.implementation;
}

/** Fails unless `address` runs `contract` of this source: the compiled code, with its own address as the only immutable. */
export async function checkCode(contract: string, address: string): Promise<void> {
  const { sourceName, deployedBytecode } = await hre.artifacts.readArtifact(contract);
  const build = await hre.artifacts.getBuildInfo(`${sourceName}:${contract}`);
  const immutables = (build!.output.contracts[sourceName][contract].evm.deployedBytecode as any).immutableReferences ?? {};
  const expected = hre.ethers.getBytes(deployedBytecode);
  for (const { start } of Object.values(immutables).flat() as { start: number; length: number }[]) {
    expected.set(hre.ethers.getBytes(hre.ethers.zeroPadValue(address, 32)), start);
  }
  if ((await hre.ethers.provider.getCode(address)) !== hre.ethers.hexlify(expected)) {
    throw new Error(`The code at ${address} is not this source's ${contract}`);
  }
}

/**
 * Fails unless `code` contains the Bubble addresses this source uses on `chainId`. It does not tell for which chain the
 * code uses them: `checkAcl` does, for the ACL.
 */
export function checkBubbleAddresses(code: string, chainId: number): void {
  for (const getter of BUBBLE_GETTERS) {
    const address = bubbleAddress(getter, chainId);
    if (!code.toLowerCase().includes(address.slice(2).toLowerCase())) {
      throw new Error(`The deployed token does not use this source's ${getter} ${address}`);
    }
  }
}

/** Fails unless the ACL this source uses on `chainId` lets `token` use its own supply: with another, it loses its handles. */
export async function checkAcl(token: any, chainId: number): Promise<void> {
  const acl = bubbleAddress("gcAcl", chainId);
  const supply = BigInt(await token.confidentialTotalSupply());
  const contract = new hre.ethers.Contract(acl, GCACL_ABI, hre.ethers.provider);
  if ((await hre.ethers.provider.getCode(acl)) === "0x" || !(await contract.isPermitted(supply, await token.getAddress()))) {
    throw new Error(`The deployed token does not use this source's gcAcl ${acl}`);
  }
}

const REVERTS = "reverts";

/** Every getter without arguments, by name. One that reverts, e.g. as the deployed code lacks it, reads as "reverts". */
export async function readState(token: any, blockTag: number | "latest" = "latest"): Promise<Record<string, string>> {
  const getters = token.interface.fragments.filter((f: any) => f.type === "function" && f.constant && !f.inputs.length);
  const state: Record<string, string> = {};
  for (const f of getters) {
    try {
      state[f.name] = String(await token[f.format()]({ blockTag }));
    } catch (e: any) {
      if (e?.code !== "CALL_EXCEPTION" && !/revert/i.test(String(e?.message))) throw e;
      state[f.name] = REVERTS;
    }
  }
  return state;
}

/** Getters that wraps, unwraps, claims and direct transfers of the underlying change at any time. */
const MOVES_WITH_USE = ["confidentialTotalSupply", "inferredTotalSupply", "totalParkedUnwrap"];

/** The getters whose change between two reads the token's use does not explain. */
export function unexpectedChanges(before: Record<string, string>, after: Record<string, string>): string[] {
  return Object.keys(before).filter(
    (name) => before[name] !== REVERTS && before[name] !== after[name] && !MOVES_WITH_USE.includes(name)
  );
}
