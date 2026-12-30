/**
 * Off-chain validation of a user's ciphertext (Bubble v2.2.0): the proxy's /validate-ciphertext.
 */
import fetch from "node-fetch";
import { concat, toBeHex } from "ethers";
import type { Signer } from "ethers";

import { BUBBLE_REQUEST_DOMAIN, prepareMessageForBubble128, prepareMessageForBubble256 } from "./bubbleCryptoTransport";

/** A handle, and the evaluators' signatures `GCVerifier.verifyInput` checks. */
export type ValidatedInput = { handle: string; signatures: string[] };

export const VALIDATE_CIPHERTEXT_TYPES = {
  ValidateCiphertext: [
    { name: "ciphertext", type: "bytes" },
    { name: "bitSize", type: "uint16" },
    { name: "signer", type: "address" },
    { name: "account", type: "address" },
    { name: "app", type: "address" },
  ],
};

/**
 * Encrypts `value` under `signer`'s key and has Bubble validate it for `account`, the address that will call `app`,
 * the contract that will verify it. Needs no gas. Throws `HTTP <status>: <body>` when Bubble refuses.
 */
export async function validateCiphertextViaProxy(params: {
  signer: Signer;
  userAesKey: Buffer;
  value: bigint;
  bitSize?: 128 | 256;
  account: string;
  app: string;
  chainId: number;
  proxyUrl: string;
}): Promise<ValidatedInput> {
  const { signer, userAesKey, value, bitSize = 256, account, app, chainId } = params;
  const user = await signer.getAddress();
  const key = userAesKey.toString("hex");
  let ciphertext: string;
  if (bitSize === 256) {
    const { encryptedHigh, encryptedLow } = prepareMessageForBubble256(value, user, key, app);
    ciphertext = concat([toBeHex(encryptedHigh, 32), toBeHex(encryptedLow, 32)]);
  } else {
    ciphertext = toBeHex(prepareMessageForBubble128(value, user, key, app).encryptedInt, 32);
  }
  const signature = await signer.signTypedData({ ...BUBBLE_REQUEST_DOMAIN, chainId }, VALIDATE_CIPHERTEXT_TYPES, {
    ciphertext,
    bitSize,
    signer: user,
    account,
    app,
  });

  const b64 = (hex: string) => Buffer.from(hex.slice(2), "hex").toString("base64");
  const response = await fetch(`${params.proxyUrl.replace(/\/+$/, "")}/validate-ciphertext`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ciphertext: b64(ciphertext),
      bit_size: bitSize,
      signer: user,
      account,
      app,
      chain_id: chainId,
      user_signature: b64(signature),
    }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text}`);
  const body = JSON.parse(text) as { handle: string; mpc_signatures: string[] };
  return { handle: body.handle, signatures: body.mpc_signatures };
}
