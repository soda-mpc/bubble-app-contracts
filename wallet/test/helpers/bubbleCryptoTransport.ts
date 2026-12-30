/**
 * Transport (HTTP proxy, provider) + crypto for Bubble tests.
 * Delays, receipt parsing, the GCACL contract and unsigned ITs: sibling `testHelpers.ts` in this folder.
 */
import { bubbleAddress } from "./bubbleAddresses";
import hre from "hardhat";
import fetch from "node-fetch";
import { Wallet, getBytes, HDNodeWallet, solidityPacked, isAddress, hexlify, recoverAddress, TypedDataEncoder, getAddress } from "ethers";
import type { Signer } from "ethers";

import {
  generateRSAKeyPair,
  reconstructUserKey,
  decrypt,
  encrypt,
  verifySignatures
} from "soda-bubble-sdk";

/** One limb in soda-bubble-sdk encrypt output: ciphertext block or nonce `r` (bytes). */
const AES_LIMB_BYTES = 16;
/** Single-block payload: `[cipher][r]` (128-bit plaintext after decrypt). */
const ENCRYPTED_SINGLE_OUTPUT_BYTES = AES_LIMB_BYTES * 2;
/** Two-block payload: two `[cipher][r]` pairs (256-bit plaintext after decrypt). */
const ENCRYPTED_DOUBLE_OUTPUT_BYTES = AES_LIMB_BYTES * 4;

/** RSA-encrypted key share size in onboard response (bytes). */
const RSA_CIPHERTEXT_BYTES = 256;

/** AES-128 key as lowercase hex string (16 bytes → 32 hex characters). */
const AES_KEY_HEX_CHARS = 32;

/** 128-bit plaintext in big-endian wire format (bytes). */
const UINT128_BYTES = 16;
/** Exclusive upper bound for uint128 (`2^128`). */
const UINT128_MAX = 2n ** 128n;
/** Bits per uint64 limb when splitting a uint128. */
const UINT64_BITS = 64n;
/** Low 64 bits of a uint128: `(1 << 64) - 1`. */
const UINT64_MASK = (1n << UINT64_BITS) - 1n;
/** Byte offset of the low uint64 in a big-endian uint128. */
const UINT128_LOW_U64_BYTE_OFFSET = 8;

/** 256-bit plaintext in big-endian wire format (bytes). */
const UINT256_BYTES = 32;
/** Exclusive upper bound for uint256 (`2^256`). */
const UINT256_MAX = 2n ** 256n;
/** Hex digits for a full uint256 value (no `0x`). */
const UINT256_HEX_CHARS = 64;
/** First / second half of a uint256 plaintext (bytes), one AES block each. */
const UINT256_HALF_BYTES = AES_LIMB_BYTES;
/** Concatenated [cipher][r] for one half of a uint256 encrypt (32 bytes). */
const ENCRYPT_HALF_UINT256_BYTES = AES_LIMB_BYTES * 2;

/** Truncate `0x`-prefixed handle hex for log lines (full value is 66 chars). */
const HANDLE_HEX_LOG_PREFIX_CHARS = 20;

function handleHexForLog(fullHandleHex: string): string {
  if (fullHandleHex.length <= HANDLE_HEX_LOG_PREFIX_CHARS) {
    return fullHandleHex;
  }
  return `${fullHandleHex.slice(0, HANDLE_HEX_LOG_PREFIX_CHARS)}…`;
}

/** The HTTP proxy of the Bubble testnet deployments (Sepolia, Arbitrum Sepolia). Suites pick it, or the mainnet one,
 * with `defaultProxyUrl(chainId)`; PROXY_URL overrides both. */
export const DEFAULT_PROXY_URL = "https://proxy.testnet.bubble.sodalabs.xyz";

/** The HTTP proxy of the Bubble mainnet deployments (Ethereum, Polygon, Arbitrum One, Celo, Avalanche, Robinhood
 * Chain, XDC Network). */
export const MAINNET_PROXY_URL = "https://proxy.bubble.sodalabs.xyz";

/** Bubble mainnets: Ethereum, Polygon, Arbitrum One, Celo, Avalanche C-Chain, Robinhood Chain, XDC Network. */
export const MAINNET_CHAIN_IDS: ReadonlySet<number> = new Set([1, 137, 42161, 42220, 43114, 4663, 50]);

/** Bubble chains served by the testnet proxy: Sepolia and Arbitrum Sepolia. A test checks that no chain is in
 * both sets. */
export const TESTNET_PROXY_CHAIN_IDS: ReadonlySet<number> = new Set([11155111, 421614]);

/** The proxy for `chainId`: the mainnet proxy on a Bubble mainnet, the testnet proxy everywhere else. */
export function defaultProxyUrl(chainId: number): string {
  return MAINNET_CHAIN_IDS.has(chainId) ? MAINNET_PROXY_URL : DEFAULT_PROXY_URL;
}

function normalizeProxyUrl(proxyUrl: string): string {
  return proxyUrl.replace(/\/+$/, "");
}

function logDebug(enabled: boolean, message: string, ...args: unknown[]) {
  if (enabled) {
    console.log(message, ...args);
  }
}

function logDebugError(enabled: boolean, message: string, ...args: unknown[]) {
  if (enabled) {
    console.error(message, ...args);
  }
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let result = 0n;
  for (const byte of bytes) {
    result = (result << 8n) | BigInt(byte);
  }
  return result;
}

function handleToHex(handle: bigint): string {
  return `0x${handle.toString(16).padStart(64, "0")}`;
}

function handleToBytes(handle: bigint): Uint8Array {
  return hre.ethers.getBytes(handleToHex(handle));
}

function base64EncodeBytes(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const totalLength = chunks.reduce((acc, chunk) => acc + chunk.length, 0);
  const combined = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.length;
  }
  return combined;
}

async function getNetworkWithTimeout(timeoutMs: number, timeoutMessage: string) {
  let timeoutId: NodeJS.Timeout | undefined;
  try {
    const network = await Promise.race([
      hre.ethers.provider.getNetwork(),
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
      }),
    ]);
    return network as any;
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

const PROVIDER_NETWORK_TIMEOUT_MS = 30_000;

/**
 * Read `chainId` from the Hardhat provider with timeout and logging (encrypt-to-user / proxy decrypt flows).
 */
async function getChainIdForEncryptToUser(logPrefix: string, contextLabel: string): Promise<number> {
  try {
    console.log(`${logPrefix} Getting network info for ${contextLabel}`);
    const network = await getNetworkWithTimeout(
      PROVIDER_NETWORK_TIMEOUT_MS,
      `${logPrefix} Network call timeout after ${PROVIDER_NETWORK_TIMEOUT_MS / 1000}s for ${contextLabel}`
    );
    const chainId = Number(network.chainId);
    console.log(`${logPrefix} Got network chainId: ${chainId} for ${contextLabel}`);
    return chainId;
  } catch (error) {
    console.error(`${logPrefix} Network call failed for ${contextLabel}:`, error);
    throw error;
  }
}

/**
 * Retries for an encrypt-to-user request: 1 + 2 + … + 32 s, about a minute. The proxy answers 404 "unknown handle"
 * until Bubble has processed the block that made the handle, which on Ethereum Sepolia (12 s blocks) can take
 * longer than the default retries' 7 s.
 */
const DECRYPT_RETRIES = 6;

/**
 * Only the transient answers get the long retries: 404 "unknown handle", 429, 5xx and network errors. Any other
 * HTTP 4xx (a 403 refusal, a 400) keeps the default 3 retries it had before, so a test that expects a refusal does
 * not wait a minute for it.
 */
function decryptRetryable(error: Error, attempt: number): boolean {
  const status = /^HTTP (\d{3})\b/.exec(error.message)?.[1];
  if (status && status.startsWith("4") && status !== "404" && status !== "429") return attempt < 3;
  return true;
}

/**
 * Retry with exponential backoff (`maxRetries` = number of retries after the first attempt). `shouldRetry` can stop
 * early: it gets the error and the number of attempts already retried.
 */
export async function retryWithBackoff<T>(
  operation: () => Promise<T>,
  maxRetries: number = 3,
  baseDelay: number = 1000,
  shouldRetry: (error: Error, attempt: number) => boolean = () => true
): Promise<T> {
  let lastError: Error;
  
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error as Error;
      
      if (attempt === maxRetries || !shouldRetry(lastError, attempt)) {
        throw lastError;
      }
      
      // Exponential backoff: 1s, 2s, 4s
      const delay = baseDelay * Math.pow(2, attempt);
      console.log(`Attempt ${attempt + 1} failed, retrying in ${delay}ms...`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  
  throw lastError!;
}

export async function getUserKeyViaProxy(signer: Signer, proxyUrl: string) {
  const normalizedProxyUrl = normalizeProxyUrl(proxyUrl);
  // Get signer's address
  const userAddress = await signer.getAddress();
  console.log(`[getUserKeyViaProxy] Starting onboarding for address ${userAddress} via ${normalizedProxyUrl}`);

  // 1. Generate RSA key pair (synchronous function)
  const { publicKey, privateKey } = generateRSAKeyPair();

  // V2: Sign rsa_public_key + user_address
  
  // NPM package returns publicKey in DER format (binary)
  const publicKeyDer = new Uint8Array(publicKey);
  
  // Convert address to bytes using ethers.getBytes like working version
  const addressBytes = hre.ethers.getBytes(userAddress);
  
  // Combine rsaPublicKeyDer + addressBytes (direct concatenation, no hashing)
  const message = new Uint8Array(publicKeyDer.length + addressBytes.length);
  message.set(publicKeyDer, 0);
  message.set(addressBytes, publicKeyDer.length);
  
  const signature = await signer.signMessage(message);
  const signedEK = getBytes(signature);

  // 3. Prepare request data - send DER bytes
  const rsaPublicKey = Buffer.from(publicKeyDer).toString("base64");
  const userSignature = Buffer.from(signedEK).toString("base64");

  const requestData = {
    rsa_public_key: rsaPublicKey,
    user_signature: userSignature,
    address: userAddress,
  };
  
  console.log(`[getUserKeyViaProxy] Sending onboard request to ${normalizedProxyUrl}/onboard for address ${userAddress}...`);
  const response = await fetch(`${normalizedProxyUrl}/onboard`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(requestData),
  });
  
  console.log(`[getUserKeyViaProxy] Received response status ${response.status} for address ${userAddress}`);
  
  if (!response.ok) {
    const errorText = await response.text();
    console.error(`[getUserKeyViaProxy] Onboarding failed for address ${userAddress}: ${errorText}`);
    throw new Error(`Onboarding failed: ${errorText}`);
  }
  
  const result = (await response.json()) as {
    rsa_ciphertexts: string;
    mpc_signatures?: string[];
    message: string;
  };
  console.log(`[getUserKeyViaProxy] Successfully onboarded address ${userAddress}`);

  // 5. Process response
  if (typeof result?.rsa_ciphertexts !== "string") {
    throw new Error(`Onboarding response missing rsa_ciphertexts for address ${userAddress}`);
  }
  const rsaCiphertexts = Buffer.from(result.rsa_ciphertexts, "base64");
  if (rsaCiphertexts.length !== RSA_CIPHERTEXT_BYTES * 2) {
    throw new Error(
      `Invalid rsa_ciphertexts length: expected ${RSA_CIPHERTEXT_BYTES * 2} bytes, got ${rsaCiphertexts.length}`
    );
  }
  const encryptedKeyShare0 = rsaCiphertexts.slice(0, RSA_CIPHERTEXT_BYTES).toString("hex");
  const encryptedKeyShare1 = rsaCiphertexts.slice(RSA_CIPHERTEXT_BYTES).toString("hex");
  
  // 6. Reconstruct user key
  // Check the evaluators' signatures over rsa_ciphertexts against the on-chain signer set before using the shares.
  await assertOnboardSigned(rsaCiphertexts, result.mpc_signatures);

  const decryptedAESKey = reconstructUserKey(privateKey, encryptedKeyShare0, encryptedKeyShare1);

  return decryptedAESKey;
}

/**
 * Helper function to decrypt a single encrypted output
 */
function decryptEncryptedOutput(encryptedOutput: Buffer, userAesKey: Buffer): bigint {
  const userKeyBytes = new Uint8Array(userAesKey);
  
  if (encryptedOutput.length === ENCRYPTED_SINGLE_OUTPUT_BYTES) {
    // Single block [cipher][r]
    const cipher = new Uint8Array(encryptedOutput.slice(0, AES_LIMB_BYTES));
    const r = new Uint8Array(encryptedOutput.slice(AES_LIMB_BYTES, ENCRYPTED_SINGLE_OUTPUT_BYTES));
    
    const decryptedMessage = decrypt(userKeyBytes, r, cipher);
    
    return bytesToBigInt(decryptedMessage);
  } else if (encryptedOutput.length === ENCRYPTED_DOUBLE_OUTPUT_BYTES) {
    // Two blocks: [cipherHigh][rHigh][cipherLow][rLow]
    const cipher1 = new Uint8Array(encryptedOutput.slice(0, AES_LIMB_BYTES));
    const r1 = new Uint8Array(encryptedOutput.slice(AES_LIMB_BYTES, AES_LIMB_BYTES * 2));
    const cipher2 = new Uint8Array(encryptedOutput.slice(AES_LIMB_BYTES * 2, AES_LIMB_BYTES * 3));
    const r2 = new Uint8Array(encryptedOutput.slice(AES_LIMB_BYTES * 3, ENCRYPTED_DOUBLE_OUTPUT_BYTES));
    
    // Use the 5-parameter version of decrypt for 256-bit values
    const decryptedMessage = decrypt(userKeyBytes, r1, cipher1, r2, cipher2);
    
    return bytesToBigInt(decryptedMessage);
  } else {
    throw new Error(`Unexpected encrypted output length: ${encryptedOutput.length}`);
  }
}


/**
 * MPC evaluator addresses, from `getSigners()` on the deployed decryption verifier. The verifier
 * address comes from the installed `BubbleAddresses.sol`, so this cannot drift from the library.
 */
const cachedSigners = new Map<number, string[]>();
export async function evaluatorSigners(): Promise<string[]> {
  const { chainId } = await hre.ethers.provider.getNetwork();
  const cached = cachedSigners.get(Number(chainId));
  if (cached) return cached;
  const verifier = bubbleAddress("gcDecryptionVerifier", Number(chainId));
  const contract = new hre.ethers.Contract(
    verifier,
    ["function getSigners() view returns (address[])"],
    hre.ethers.provider
  );
  const signers: string[] = [...(await contract.getSigners())];
  if (signers.length === 0) throw new Error("decryption verifier returned no signers");
  cachedSigners.set(Number(chainId), signers);
  return signers;
}

/**
 * EIP-712 domain of Bubble's user requests and of the evaluators' encrypt-to-user replies, with the chain added per
 * request: no verifying contract.
 */
export const BUBBLE_REQUEST_DOMAIN = { name: "SodaLabs MPC", version: "1" } as const;
const ENCRYPT_TO_USER_RESULT_TYPES = {
  EncryptToUserResult: [
    { name: "handles", type: "bytes32[]" },
    { name: "user", type: "address" },
    { name: "ciphertexts", type: "bytes[]" },
  ],
};

/**
 * The digest the evaluators sign over an encrypt-to-user reply:
 * `EncryptToUserResult(bytes32[] handles,address user,bytes[] ciphertexts)` under
 * `EIP712Domain(string name,string version,uint256 chainId)`. `user` is the account that signed the request.
 */
export function encryptToUserResultDigest(
  handles: Uint8Array[],
  user: string,
  ciphertexts: Uint8Array[],
  chainId: number | bigint
): string {
  // A reply covers at least one handle, with one output per 32-byte handle.
  if (handles.length === 0) throw new Error("encrypt-to-user reply covers no handles");
  if (handles.length !== ciphertexts.length) {
    throw new Error(`encrypt-to-user reply has ${ciphertexts.length} outputs for ${handles.length} handles`);
  }
  handles.forEach((h, i) => {
    if (h.length !== 32) throw new Error(`handle ${i} is ${h.length} bytes, expected 32`);
  });
  return TypedDataEncoder.hash({ ...BUBBLE_REQUEST_DOMAIN, chainId }, ENCRYPT_TO_USER_RESULT_TYPES, {
    handles: handles.map((h) => hexlify(h)),
    user: getAddress(user),
    ciphertexts: ciphertexts.map((c) => hexlify(c)),
  });
}

/**
 * Check the evaluator signatures over an encrypt-to-user reply before trusting it: every signature must recover,
 * from the typed-data digest of these handles, this user, these ciphertexts and this chain, to a distinct member
 * of the signer set. Needs one signature from every address `getSigners()` returns.
 */
export async function assertOutputSigned(
  handles: Uint8Array[],
  outputs: Uint8Array[],
  user: string,
  chainId: number | bigint,
  mpcSignatures: unknown,
  signerSet?: string[]
): Promise<void> {
  if (!Array.isArray(mpcSignatures) || mpcSignatures.length === 0) {
    throw new Error("encrypt-to-user response carried no mpc_signatures — refusing to trust it");
  }
  const signers = (signerSet ?? (await evaluatorSigners())).map((a) => getAddress(a));
  if (mpcSignatures.length !== signers.length) {
    throw new Error(`got ${mpcSignatures.length} signatures for ${signers.length} signers`);
  }
  const digest = encryptToUserResultDigest(handles, user, outputs, chainId);
  const recovered = new Set<string>();
  for (const encoded of mpcSignatures) {
    const sig = Buffer.from(String(encoded), "base64");
    if (sig.length !== 65) throw new Error(`MPC signature is ${sig.length} bytes, expected 65`);
    const v = sig[64] < 27 ? sig[64] + 27 : sig[64];
    let address: string;
    try {
      address = recoverAddress(digest, { r: hexlify(sig.subarray(0, 32)), s: hexlify(sig.subarray(32, 64)), v });
    } catch {
      throw new Error("MPC signatures did not verify — refusing to trust this value");
    }
    if (!signers.includes(address) || recovered.has(address)) {
      throw new Error("MPC signatures did not verify — refusing to trust this value");
    }
    recovered.add(address);
  }
}


/**
 * Check the evaluator signatures over the onboarding key shares.
 */
export async function assertOnboardSigned(
  rsaCiphertexts: Buffer,
  mpcSignatures: unknown,
  signerSet?: string[]
): Promise<void> {
  if (!Array.isArray(mpcSignatures) || mpcSignatures.length === 0) {
    throw new Error("onboard response carried no mpc_signatures — refusing to trust the key shares");
  }
  const signers = signerSet ?? (await evaluatorSigners());
  const signatures = mpcSignatures.map((sig: string) => Buffer.from(sig, "base64"));
  if (signatures.length !== signers.length) {
    throw new Error(`got ${signatures.length} onboard signatures for ${signers.length} signers`);
  }
  if (!verifySignatures(rsaCiphertexts, signatures, signers)) {
    throw new Error("onboard MPC signatures did not verify — refusing to derive a user key");
  }
}

export async function decryptValueViaProxy(
  handle: bigint,
  signer: Wallet | HDNodeWallet,
  userAesKey: Buffer,
  proxyUrl: string,
  debugLogging: boolean = false,
  owner?: string
): Promise<bigint> {
  const normalizedProxyUrl = normalizeProxyUrl(proxyUrl);
  const userAddress = await signer.getAddress();
  const handleHex = handleToHex(handle);
  const handleLabel = handleHexForLog(handleHex);
  logDebug(debugLogging, `[decryptValueViaProxy] Starting decryption for handle ${handleLabel} (address: ${userAddress}${owner ? `, on behalf of ${owner}` : ""})`);

  const handleBytes = handleToBytes(handle);

  // Sign the handle bytes, followed by the owner's 20 bytes when decrypting on its behalf
  // (the user interactor verifies keccak/EIP-191 over handles ‖ owner).
  const signedMessage = owner
    ? hre.ethers.concat([handleBytes, hre.ethers.getAddress(owner)])
    : handleBytes;
  const signature = await signer.signMessage(hre.ethers.getBytes(signedMessage));

  const chainId = await getChainIdForEncryptToUser("[decryptValueViaProxy]", `handle ${handleLabel}`);

  // Prepare request data
  const handleBase64 = base64EncodeBytes(handleBytes);
  const userSignature = base64EncodeBytes(hre.ethers.getBytes(signature));

  logDebug(debugLogging, `[decryptValueViaProxy] Sending encrypt-to-user request to ${normalizedProxyUrl}/encrypt-to-user for handle ${handleLabel}`);
  const data = await retryWithBackoff(async () => {
    const response = await fetch(`${normalizedProxyUrl}/encrypt-to-user`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        handle: handleBase64,
        chain_id: chainId,
        user_signature: userSignature,
        // The signer; Bubble checks the signature recovers to it.
        sender: userAddress,
        ...(owner ? { owner: hre.ethers.getAddress(owner) } : {}),
      }),
    });

    logDebug(debugLogging, `[decryptValueViaProxy] Received response status ${response.status} for handle ${handleLabel}`);
    const bodyText = await response.text();
    if (!response.ok) {
      logDebugError(debugLogging, `[decryptValueViaProxy] encrypt-to-user failed: status=${response.status} body=${bodyText} for handle ${handleLabel}`);
      throw new Error(`HTTP ${response.status}: ${bodyText}`);
    }

    try {
      return JSON.parse(bodyText) as any;
    } catch (error) {
      logDebugError(debugLogging, `[decryptValueViaProxy] encrypt-to-user invalid JSON response: ${bodyText} for handle ${handleLabel}`);
      throw error;
    }
  }, DECRYPT_RETRIES, 1000, decryptRetryable);
  if (typeof data?.output !== "string") {
    throw new Error(`Expected output string in response, got: ${JSON.stringify(data)}`);
  }
  const encryptedOutput = Buffer.from(data.output, "base64");
  await assertOutputSigned([handleBytes], [encryptedOutput], userAddress, chainId, (data as any).mpc_signatures);
  logDebug(debugLogging, `[decryptValueViaProxy] Successfully decrypted handle ${handleLabel}`);

  return decryptEncryptedOutput(encryptedOutput, userAesKey);
}

/**
 * Decrypt `handle` as `viewer` on behalf of `owner` (a contract or account that holds rights on it and has granted
 * `viewer` GCACL view access, e.g. an ERC-7984 token and one of its observers). The result is encrypted to the
 * viewer's key, so `viewerAesKey` decrypts it.
 */
export async function decryptValueOnBehalfViaProxy(
  handle: bigint,
  viewer: Wallet | HDNodeWallet,
  viewerAesKey: Buffer,
  owner: string,
  proxyUrl: string
): Promise<bigint> {
  return decryptValueViaProxy(handle, viewer, viewerAesKey, proxyUrl, false, owner);
}

/**
 * Get decryption callback tx_data via the HTTP proxy (POST /get-decryption).
 * Used to test the GetDecryption endpoint and to submit the callback transaction
 * when the MPC backend has produced the decryption.
 *
 * @param proxyUrl Base URL of the HTTP proxy (e.g. DEFAULT_PROXY_URL)
 * @param chainId Chain ID of the network
 * @param contractAddress Contract address (hex string with or without 0x)
 * @param userDecryptId Decrypt request ID (from the contract's decryption-request event)
 * @returns Tx data as hex string (with 0x prefix) to send as transaction data to the contract
 */
export async function getDecryptionTxDataViaProxy(
  proxyUrl: string,
  chainId: number,
  contractAddress: string,
  userDecryptId: bigint | number
): Promise<string> {
  const url = `${normalizeProxyUrl(proxyUrl)}/get-decryption`;
  const body = {
    chain_id: Number(chainId),
    contract_address: contractAddress.startsWith("0x") ? contractAddress : `0x${contractAddress}`,
    user_decrypt_id: typeof userDecryptId === "bigint" ? userDecryptId.toString() : userDecryptId,
  };
  // Backend/MPC can take a long time to produce decryption; use 2 min timeout
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`get-decryption failed: HTTP ${response.status} ${text}`);
  }
  const data = JSON.parse(text) as { success?: boolean; error?: string; tx_data?: string };
  if (!data.success) {
    throw new Error(data.error ?? "get-decryption failed");
  }
  if (!data.tx_data) {
    return "0x";
  }
  const txDataBytes = Buffer.from(data.tx_data, "base64");
  return "0x" + txDataBytes.toString("hex");
}

/**
 * Batch decrypt multiple handles in a single request.
 * This is more efficient than calling decryptValueViaProxy multiple times
 * as it reduces network round-trips.
 * 
 * @param handles Array of handles to decrypt
 * @param signer Wallet or HDNodeWallet to sign the request
 * @param userAesKey User's AES key for decryption
 * @param proxyUrl URL of the HTTP proxy
 * @param debugLogging Whether to enable debug logging
 * @returns Array of decrypted values in the same order as input handles
 */
export async function decryptMultipleValuesViaProxy(
  handles: bigint[],
  signer: Wallet | HDNodeWallet,
  userAesKey: Buffer,
  proxyUrl: string,
  debugLogging: boolean = false
): Promise<bigint[]> {
  const normalizedProxyUrl = normalizeProxyUrl(proxyUrl);
  const userAddress = await signer.getAddress();
  logDebug(debugLogging, `[decryptMultipleValuesViaProxy] Starting batch decryption for ${handles.length} handle(s) (address: ${userAddress})`);
  
  if (handles.length === 0) {
    return [];
  }

  const handlesBytes = handles.map(handleToBytes);
  const concatenatedHandles = concatBytes(handlesBytes);

  // Sign the concatenated handles
  const signature = await signer.signMessage(concatenatedHandles);

  const chainId = await getChainIdForEncryptToUser(
    "[decryptMultipleValuesViaProxy]",
    `${handles.length} handle(s)`
  );

  // Prepare request data with handles array
  const handlesBase64 = handlesBytes.map(base64EncodeBytes);
  const userSignature = base64EncodeBytes(hre.ethers.getBytes(signature));

  logDebug(debugLogging, `[decryptMultipleValuesViaProxy] Sending batch encrypt-to-user request to ${normalizedProxyUrl}/encrypt-to-user for ${handles.length} handle(s)...`);
  const data = await retryWithBackoff(async () => {
    const response = await fetch(`${normalizedProxyUrl}/encrypt-to-user`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        handles: handlesBase64,
        chain_id: chainId,
        user_signature: userSignature,
        sender: userAddress,
      }),
    });

    logDebug(debugLogging, `[decryptMultipleValuesViaProxy] Received response status ${response.status} for ${handles.length} handle(s)`);
    const bodyText = await response.text();
    if (!response.ok) {
      logDebugError(debugLogging, `[decryptMultipleValuesViaProxy] encrypt-to-user (batch) failed: status=${response.status} body=${bodyText}`);
      throw new Error(`HTTP ${response.status}: ${bodyText}`);
    }

    try {
      return JSON.parse(bodyText) as any;
    } catch (error) {
      logDebugError(debugLogging, `[decryptMultipleValuesViaProxy] encrypt-to-user (batch) invalid JSON response: ${bodyText}`);
      throw error;
    }
  }, DECRYPT_RETRIES, 1000, decryptRetryable);
  logDebug(debugLogging, `[decryptMultipleValuesViaProxy] Successfully received batch response for ${handles.length} handle(s)`);

  // Process all outputs
  if (!data.outputs || !Array.isArray(data.outputs)) {
    throw new Error(`Expected outputs array in response, got: ${JSON.stringify(data)}`);
  }

  if (data.outputs.length !== handles.length) {
    throw new Error(`Expected ${handles.length} outputs, got ${data.outputs.length}`);
  }

  // Verify the evaluator signatures over the whole reply before decrypting any of it.
  await assertOutputSigned(
    handlesBytes,
    data.outputs.map((o: string) => Buffer.from(o, "base64")),
    userAddress,
    chainId,
    (data as any).mpc_signatures
  );

  // Decrypt each output
  const decryptedValues: bigint[] = [];
  for (const outputBase64 of data.outputs) {
    const encryptedOutput = Buffer.from(outputBase64, 'base64');
    const decryptedValue = decryptEncryptedOutput(encryptedOutput, userAesKey);
    decryptedValues.push(decryptedValue);
  }

  return decryptedValues;
}


// --- Bubble-specific message preparation for ValidateCiphertext / ValidateCiphertext256 ---

/**
 * Encrypt one ≤16-byte block and interpret `ciphertext ‖ r` as a uint256 (Bubble wire format for `itUint128` limbs).
 */
function encryptBlockToEncryptedUint256(keyBytes: Uint8Array, plaintextBlock: Uint8Array): bigint {
  const { ciphertext, r } = encrypt(keyBytes, plaintextBlock);
  const ct = Buffer.concat([ciphertext, r]);
  return BigInt("0x" + ct.toString("hex"));
}

/**
 * Prepares a message for ValidateCiphertext for 128-bit values.
 */
export function prepareMessageForBubble128(
  plaintext: bigint,
  signerAddress: string,
  aesKey: string,
  contractAddress: string
): {
  encryptedInt: bigint;
  messageBytes: Uint8Array;
} {
  if (!isAddress(signerAddress)) {
    throw new TypeError("Invalid signer address");
  }
  if (typeof aesKey !== "string" || aesKey.length !== AES_KEY_HEX_CHARS) {
    throw new TypeError("Invalid AES key length. Expected 16 bytes as hex string (32 characters).");
  }
  if (typeof contractAddress !== "string" || !isAddress(contractAddress)) {
    throw new TypeError("Invalid contract address");
  }
  if (plaintext < 0n || plaintext >= UINT128_MAX) {
    throw new TypeError("Plaintext value must be >= 0 and < 2^128 for 128-bit values");
  }

  const plaintextBytes = Buffer.alloc(UINT128_BYTES);
  plaintextBytes.writeBigUInt64BE(plaintext >> UINT64_BITS, 0);
  plaintextBytes.writeBigUInt64BE(plaintext & UINT64_MASK, UINT128_LOW_U64_BYTE_OFFSET);

  const keyBytes = new Uint8Array(Buffer.from(aesKey, "hex"));
  const encryptedInt = encryptBlockToEncryptedUint256(keyBytes, new Uint8Array(plaintextBytes));
  const messageBytes = solidityPacked(
    ["address", "address", "uint256"],
    [signerAddress, contractAddress, encryptedInt]
  );

  return { encryptedInt, messageBytes: getBytes(messageBytes) };
}

/**
 * Prepares a message for ValidateCiphertext256 (256-bit values): encrypts plaintext as two blocks
 * and returns encryptedHigh, encryptedLow, and messageBytes = abi.encodePacked(signer, contract, high, low).
 */
export function prepareMessageForBubble256(
  plaintext: bigint,
  signerAddress: string,
  aesKey: string,
  contractAddress: string
): {
  encryptedHigh: bigint;
  encryptedLow: bigint;
  messageBytes: Uint8Array;
} {
  if (!isAddress(signerAddress)) {
    throw new TypeError("Invalid signer address");
  }
  if (typeof aesKey !== "string" || aesKey.length !== AES_KEY_HEX_CHARS) {
    throw new TypeError("Invalid AES key length. Expected 16 bytes as hex string (32 characters).");
  }
  if (typeof contractAddress !== "string" || !isAddress(contractAddress)) {
    throw new TypeError("Invalid contract address");
  }
  if (plaintext < 0n || plaintext >= UINT256_MAX) {
    throw new TypeError("Plaintext value must be >= 0 and < 2^256 for 256-bit values");
  }

  const plaintextBytes = Buffer.alloc(UINT256_BYTES);
  const hexString = plaintext.toString(16).padStart(UINT256_HEX_CHARS, "0");
  const valueBytes = Buffer.from(hexString, "hex");
  valueBytes.copy(plaintextBytes, UINT256_BYTES - valueBytes.length);

  const keyBytes = new Uint8Array(Buffer.from(aesKey, "hex"));
  const encryptedHigh = encryptBlockToEncryptedUint256(
    keyBytes,
    new Uint8Array(plaintextBytes.subarray(0, UINT256_HALF_BYTES))
  );
  const encryptedLow = encryptBlockToEncryptedUint256(
    keyBytes,
    new Uint8Array(plaintextBytes.subarray(UINT256_HALF_BYTES))
  );

  const messageBytes = solidityPacked(
    ["address", "address", "uint256", "uint256"],
    [signerAddress, contractAddress, encryptedHigh, encryptedLow]
  );

  return { encryptedHigh, encryptedLow, messageBytes: getBytes(messageBytes) };
}
