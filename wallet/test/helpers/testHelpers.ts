/**
 * Shared test harness: delays, receipt parsing, the GCACL contract and unsigned ITs.
 * Transport + crypto (proxy HTTP, encrypt/decrypt message prep): sibling `bubbleCryptoTransport.ts` in this folder.
 */
import type { HDNodeWallet, Wallet } from "ethers";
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
