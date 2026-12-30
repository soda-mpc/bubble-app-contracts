/**
 * A minimal client for the official Safe v1.4.1 contracts, at their canonical addresses.
 */
import { Contract, Interface, Signature, ZeroAddress, concat } from "ethers";
import type { Signer } from "ethers";

import { findEventsInReceipt } from "./testHelpers";

const SAFE_L2_SINGLETON = "0x29fcB43b46531BcA003ddC8FCB67FFE91900C762";
const SAFE_PROXY_FACTORY = "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67";
const SAFE_FALLBACK_HANDLER = "0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99";

const SAFE_ABI = [
  "function setup(address[] owners, uint256 threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)",
  "function nonce() view returns (uint256)",
  "event ExecutionSuccess(bytes32 indexed txHash, uint256 payment)",
];
const FACTORY_ABI = [
  "function createProxyWithNonce(address singleton, bytes initializer, uint256 saltNonce) returns (address proxy)",
  "event ProxyCreation(address indexed proxy, address singleton)",
];

const SAFE_TX_TYPES = {
  SafeTx: [
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "data", type: "bytes" },
    { name: "operation", type: "uint8" },
    { name: "safeTxGas", type: "uint256" },
    { name: "baseGas", type: "uint256" },
    { name: "gasPrice", type: "uint256" },
    { name: "gasToken", type: "address" },
    { name: "refundReceiver", type: "address" },
    { name: "nonce", type: "uint256" },
  ],
};

/** The fields the owners sign, but for the zero ones: no value, no gas refund (so a failed call reverts it all). */
export type SafeTx = { to: string; data: string; operation: 0; nonce: bigint };

export async function createSafe(deployer: Signer, owners: string[], threshold: number): Promise<Contract> {
  const initializer = new Interface(SAFE_ABI).encodeFunctionData("setup", [
    owners, threshold, ZeroAddress, "0x", SAFE_FALLBACK_HANDLER, ZeroAddress, 0, ZeroAddress,
  ]);
  const factory = new Contract(SAFE_PROXY_FACTORY, FACTORY_ABI, deployer);
  const receipt = await (await factory.createProxyWithNonce(SAFE_L2_SINGLETON, initializer, BigInt(Date.now()))).wait();
  const [created] = findEventsInReceipt(receipt, factory, "ProxyCreation");
  return new Contract(created.args[0], SAFE_ABI, deployer);
}

/** One owner's EIP-712 signature over `tx`, as the Safe app has a wallet sign it. */
export async function signSafeTx(owner: Signer, safe: string, chainId: number, tx: SafeTx): Promise<string> {
  const signature = await owner.signTypedData({ chainId, verifyingContract: safe }, SAFE_TX_TYPES, {
    ...tx, value: 0, safeTxGas: 0, baseGas: 0, gasPrice: 0, gasToken: ZeroAddress, refundReceiver: ZeroAddress,
  });
  return Signature.from(signature).serialized;
}

/** One owner's signature for the Safe to accept `hash` as its own (EIP-1271, through the Safe's fallback handler). */
export async function signSafeMessage(owner: Signer, safe: string, chainId: number, hash: string): Promise<string> {
  const signature = await owner.signTypedData({ chainId, verifyingContract: safe }, { SafeMessage: [{ name: "message", type: "bytes" }] }, { message: hash });
  return Signature.from(signature).serialized;
}

/** The owners' signatures as the Safe wants them: joined, sorted by owner address. */
export function joinSignatures(signatures: Array<{ owner: string; signature: string }>): string {
  return concat([...signatures].sort((a, b) => (BigInt(a.owner) < BigInt(b.owner) ? -1 : 1)).map((s) => s.signature));
}

/** The calldata anyone can submit once the owners signed. */
export function execCalldata(tx: SafeTx, signatures: Array<{ owner: string; signature: string }>): string {
  return new Interface(SAFE_ABI).encodeFunctionData("execTransaction", [
    tx.to, 0, tx.data, tx.operation, 0, 0, 0, ZeroAddress, ZeroAddress, joinSignatures(signatures),
  ]);
}
