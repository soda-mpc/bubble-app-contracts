/**
 * Off-chain note burns (Bubble's BurnNote, through the HTTP proxy's /burn-note route), for pools that spend notes
 * with MpcCore.verifyNote.
 */
import { concat, toBeHex } from "ethers";
import type { Signer } from "ethers";

import { BUBBLE_REQUEST_DOMAIN, prepareMessageForBubble128, prepareMessageForBubble256 } from "./bubbleCryptoTransport";

/** A note burned off-chain, as a pool's spend functions take it (`IERC7984NotePool.BurnedNote`). */
export type BurnedNote = { y: bigint; qBurned: string; signatures: string[] };

export const BURN_NOTE_TYPES = {
  BurnNote: [
    { name: "xCiphertext", type: "bytes32" },
    { name: "qCiphertext", type: "bytes" },
    { name: "y", type: "uint128" },
    { name: "token", type: "address" },
    { name: "user", type: "address" },
  ],
};

/**
 * Asks Bubble to burn a note for `signer` under the key of `token` (the pool), and returns what the pool's spend
 * functions take. x and q are encrypted with the user's AES key, as for any encrypted input; the user signs the
 * request. Throws `HTTP <status>: <body>`: 412 when the note does not verify under the pool's key.
 */
export async function burnNoteViaProxy(params: {
  signer: Signer;
  userAesKey: Buffer;
  note: { x: bigint; q: bigint; y: bigint };
  token: string;
  chainId: number;
  proxyUrl: string;
}): Promise<BurnedNote> {
  const { signer, userAesKey, note, token, chainId } = params;
  const user = await signer.getAddress();
  const keyHex = userAesKey.toString("hex");
  // The contract address only enters the signed message of an encrypted input, not its ciphertext.
  const { encryptedInt } = prepareMessageForBubble128(note.x, user, keyHex, token);
  const { encryptedHigh, encryptedLow } = prepareMessageForBubble256(note.q, user, keyHex, token);
  const xCiphertext = toBeHex(encryptedInt, 32);
  const qCiphertext = concat([toBeHex(encryptedHigh, 32), toBeHex(encryptedLow, 32)]);

  const signature = await signer.signTypedData({ ...BUBBLE_REQUEST_DOMAIN, chainId }, BURN_NOTE_TYPES, {
    xCiphertext,
    qCiphertext,
    y: note.y,
    token,
    user,
  });

  const b64 = (hex: string) => Buffer.from(hex.slice(2), "hex").toString("base64");
  const response = await fetch(`${params.proxyUrl.replace(/\/+$/, "")}/burn-note`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      x_ciphertext: b64(xCiphertext),
      q_ciphertext: b64(qCiphertext),
      y: note.y.toString(),
      token,
      user,
      chain_id: chainId,
      user_signature: b64(signature),
    }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text}`);
  const body = JSON.parse(text) as { q_burned_handle: string; mpc_signatures: string[] };
  return { y: note.y, qBurned: body.q_burned_handle, signatures: body.mpc_signatures };
}
