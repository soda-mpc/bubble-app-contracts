/**
 * Shared test harness: delays, receipt parsing, the GCACL contract and unsigned ITs.
 * Transport + crypto (proxy HTTP, encrypt/decrypt message prep): sibling `bubbleCryptoTransport.ts` in this folder.
 */
import { Contract, ZeroAddress, getAddress } from "ethers";
import type { HDNodeWallet, Interface, Provider, Wallet } from "ethers";
import { bubbleAddress } from "./bubbleAddresses";
import { prepareMessageForBubble256 } from "./bubbleCryptoTransport";
import { ERC1967_PROXY_FQN } from "../../scripts/deploy-utils";

// Deployment building blocks live in scripts/ so deploy scripts need nothing from test/. Re-exported for tests.
export { ERC1967_PROXY_FQN };

/** Wait for balances to settle after an MPC transaction. */
export const DELAY_BALANCE_SYNC_MS = 5000;
/** Long settle waits against live MPC (note burns and pool payouts). */
export const DELAY_MPC_EXTENDED_MS = 20000;

export async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** keccak256("eip1967.proxy.implementation") - 1 */
export const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

/** The implementation an ERC-1967 proxy points to. */
export async function implementationOf(provider: Provider, proxy: string): Promise<string> {
  return getAddress("0x" + (await provider.getStorage(proxy, IMPLEMENTATION_SLOT)).slice(26));
}

/**
 * The errors of Bubble's GCVerifier, which its callers pass up; only their ABI is used. A signature over another
 * digest recovers to an address that is no MPC signer (InvalidSigner); signers that fall short of the threshold give
 * InvalidNoteSignatures for a note and InvalidInputSignatures for an input.
 */
export const GC_VERIFIER_ERRORS = new Contract(ZeroAddress, [
  "error InvalidSigner(address invalidSigner)",
  "error InvalidNoteSignatures(uint128 y)",
  "error InvalidInputSignatures(uint256 handle)",
]);

/**
 * Simulates a call: "no revert", or the name of the error it reverts with (the reason, for a revert string). Looks the
 * error up in `interfaces` and GC_VERIFIER_ERRORS. Throws on a failure that carries no revert data, such as an RPC error.
 */
export async function revertOf(
  provider: Provider,
  call: { from: string; to: string; data: string },
  interfaces: Interface[]
): Promise<string> {
  try {
    await provider.call(call);
  } catch (e: any) {
    const raw = [e?.data?.data, e?.data, e?.error?.data, e?.info?.error?.data].find((d) => typeof d === "string");
    if (raw === undefined) throw e;
    for (const iface of [...interfaces, GC_VERIFIER_ERRORS.interface]) {
      const parsed = iface.parseError(raw);
      if (parsed) return parsed.name === "Error" ? parsed.args[0] : parsed.name;
    }
    return `unknown error ${raw}`;
  }
  return "no revert";
}

type ParsableContract = { interface: { parseLog: (log: any) => { name?: string; args?: readonly unknown[] } | null } };

function parseReceiptLogs(
  receipt: { logs?: readonly any[] } | null | undefined,
  contract: ParsableContract
): Array<{ parsed: { name?: string; args?: readonly unknown[] }; name?: string }> {
  if (!receipt?.logs?.length) return [];
  return receipt.logs.flatMap((log) => {
    try {
      const parsed = contract.interface.parseLog(log) as { name?: string; args?: readonly unknown[] };
      return [{ parsed, name: parsed?.name }];
    } catch {
      return [];
    }
  });
}

/** Every `eventName` event in the receipt, already parsed. */
export function findEventsInReceipt(
  receipt: { logs?: readonly any[] } | null | undefined,
  contract: ParsableContract,
  eventName: string
): any[] {
  return parseReceiptLogs(receipt, contract)
    .filter((entry) => entry.name === eventName)
    .map((entry) => entry.parsed);
}

export const GCACL_ABI = [
  "function isPermitted(uint256 handle, address account) view returns (bool)",
  "function transientInsertNonce(address user) view returns (uint256)",
  "function isFullViewPermitted(address permitter, address permittee) view returns (bool)",
  "function isPermittedToView(address permitter, address permittee, uint256 handle) view returns (bool)",
  "function releaseBlock(uint256 handle, address account) view returns (uint64)",
] as const;

/** GCACL on `chainId`, read from the installed BubbleAddresses.sol. */
export function getGcAclAddress(chainId: number): string {
  return bubbleAddress("gcAcl", chainId);
}

export async function getGcAclContract(
  hre: {
    ethers: {
      provider: { getNetwork: () => Promise<{ chainId: bigint }> };
      getContractAt: (...args: any[]) => Promise<any>;
    };
  },
  signer: Wallet | HDNodeWallet
) {
  const network = await hre.ethers.provider.getNetwork();
  const address = getGcAclAddress(Number(network.chainId));
  return hre.ethers.getContractAt([...GCACL_ABI], address, signer);
}

/** Unsigned ciphertext-only `itUint256` (some integration paths omit signatures). */
export function buildUnsignedItUint256(params: {
  value: bigint;
  userAddress: string;
  userAesKeyHex: string;
  contractAddress: string;
}): {
  userAddress: string;
  ciphertext: { ciphertextHigh: bigint; ciphertextLow: bigint };
} {
  const { value, userAddress, userAesKeyHex, contractAddress } = params;
  const { encryptedHigh, encryptedLow } = prepareMessageForBubble256(value, userAddress, userAesKeyHex, contractAddress);
  return {
    userAddress,
    ciphertext: { ciphertextHigh: encryptedHigh, ciphertextLow: encryptedLow },
  };
}
