/**
 * Encoding helpers for Soda ERC-7984 tokens (contracts/token/ERC7984).
 */
import { AbiCoder, keccak256 } from "ethers";
import hre from "hardhat";

import { buildUnsignedItUint256, delay } from "./testHelpers";

const IT_UINT256_TYPE = "tuple(address userAddress, tuple(uint256 ciphertextHigh, uint256 ciphertextLow) ciphertext)";

/**
 * Encrypted input for the `(bytes32 amount, bytes data)` overloads: `data = abi.encode(itUint256)` and
 * `amount = keccak256(data)`. `owner` must be the account that calls the token (see `_isAuthorizedInputOwner`).
 */
export function erc7984Input(params: {
  value: bigint;
  owner: string;
  ownerAesKey: Buffer;
  token: string;
}): { amount: string; data: string } {
  const it = buildUnsignedItUint256({
    value: params.value,
    userAddress: params.owner,
    userAesKeyHex: params.ownerAesKey.toString("hex"),
    contractAddress: params.token,
  });
  const data = AbiCoder.defaultAbiCoder().encode([IT_UINT256_TYPE], [it]);
  return { amount: keccak256(data), data };
}

/** How an unwrap request settled: the event the MPC callback emitted, and its fields. */
export type UnwrapSettlement = {
  name: "UnwrapFinalized" | "UnwrapParked";
  to: string;
  /** The burnt handle (UnwrapFinalized only). */
  encryptedAmount?: string;
  /** The unwrap's holder (UnwrapParked only). */
  holder?: string;
  amount: bigint;
  txHash: string;
};

/**
 * Waits for the MPC callback to settle unwrap `requestId` of an ERC-7984 ERC-20 wrapper, as UnwrapFinalized or
 * UnwrapParked, searching from `fromBlock`. Throws after `timeoutMs`.
 */
export async function waitForUnwrapSettlement(
  token: any,
  requestId: string,
  fromBlock: number,
  timeoutMs = 180_000
): Promise<UnwrapSettlement> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const head = await hre.ethers.provider.getBlockNumber();
    const [finalized] = await token.queryFilter(token.filters.UnwrapFinalized(null, requestId), fromBlock, head);
    if (finalized) {
      return {
        name: "UnwrapFinalized",
        to: finalized.args[0],
        encryptedAmount: finalized.args[2],
        amount: finalized.args[3],
        txHash: finalized.transactionHash,
      };
    }
    const [parked] = await token.queryFilter(token.filters.UnwrapParked(null, requestId), fromBlock, head);
    if (parked) {
      return {
        name: "UnwrapParked",
        to: parked.args[0],
        holder: parked.args[2],
        amount: parked.args[3],
        txHash: parked.transactionHash,
      };
    }
    await delay(3000);
  }
  throw new Error(`unwrap ${requestId} not settled within ${timeoutMs} ms`);
}
