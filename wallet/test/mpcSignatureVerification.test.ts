/**
 * Unit tests for the proxy-response verification.
 *
 * A response is trusted only when the MPC evaluator signatures over it recover to the expected signer set.
 * The tests run on the default Hardhat network with no proxy, no funded account and no Bubble deployment, by
 * injecting a locally generated signer set.
 */
import { expect } from "chai";
import { HDNodeWallet, Wallet, getBytes, keccak256 } from "ethers";
import type { BytesLike } from "ethers";

import { assertOnboardSigned, assertOutputSigned, encryptToUserResultDigest } from "./helpers/bubbleCryptoTransport";

/** Assert that `promise` rejects with a message matching `pattern`. */
async function expectRejection(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect((error as Error).message).to.match(pattern);
    return;
  }
  expect.fail(`expected rejection matching ${pattern}, but it resolved`);
}

/**
 * Sign `message` the way the MPC evaluators do: over the raw keccak256 of the message (no EIP-191
 * prefix), serialised as r ‖ s ‖ yParity with v as 0/1 — the form `verifySignatures` recovers.
 */
function signAll(wallets: HDNodeWallet[], message: Uint8Array): string[] {
  return signDigest(wallets, keccak256(message));
}

/** Sign a ready digest (an EIP-712 one for encrypt-to-user replies) in the same r ‖ s ‖ yParity form. */
function signDigest(wallets: HDNodeWallet[], digest: BytesLike): string[] {
  return wallets.map((w) => {
    const sig = w.signingKey.sign(digest);
    return Buffer.concat([
      Buffer.from(getBytes(sig.r)),
      Buffer.from(getBytes(sig.s)),
      Buffer.from([sig.yParity]),
    ]).toString("base64");
  });
}

describe("MPC signature verification", function () {
  const evaluators = [Wallet.createRandom(), Wallet.createRandom()];
  const signers = evaluators.map((w) => w.address);
  const impostors = [Wallet.createRandom(), Wallet.createRandom()];

  describe("onboarding (assertOnboardSigned)", function () {
    const shares = Buffer.alloc(512, 0xab);

    it("accepts shares signed by the evaluator set", async function () {
      const sigs = signAll(evaluators, shares);
      await assertOnboardSigned(shares, sigs, signers);
    });

    it("rejects shares signed by anyone else", async function () {
      const sigs = signAll(impostors, shares);
      await expectRejection(assertOnboardSigned(shares, sigs, signers), /did not verify/);
    });

    it("rejects shares the signatures do not cover", async function () {
      const sigs = signAll(evaluators, shares);
      const tampered = Buffer.from(shares);
      tampered[0] ^= 0xff;
      await expectRejection(assertOnboardSigned(tampered, sigs, signers), /did not verify/);
    });

    it("rejects a response with no signatures", async function () {
      await expectRejection(assertOnboardSigned(shares, undefined, signers), /no mpc_signatures/);
      await expectRejection(assertOnboardSigned(shares, [], signers), /no mpc_signatures/);
    });

    it("rejects a signature count that does not match the signer set", async function () {
      const sigs = signAll([evaluators[0]], shares);
      await expectRejection(assertOnboardSigned(shares, sigs, signers), /1 onboard signatures for 2 signers/);
    });
  });

  describe("encrypt-to-user (assertOutputSigned)", function () {
    const handle = getBytes("0x" + "11".repeat(32));
    const output = Buffer.alloc(64, 0xcd);
    const user = "0x" + "66".repeat(20);
    const chainId = 421614;
    const sign = (wallets: HDNodeWallet[], h = handle, o: Uint8Array = output, u = user, c = chainId) =>
      signDigest(wallets, encryptToUserResultDigest([h], u, [o], c));

    it("builds the EncryptToUserResult digest the evaluators sign (known-answer vector)", function () {
      const digest = encryptToUserResultDigest(
        [getBytes("0x" + "11".repeat(32)), getBytes("0x" + "22".repeat(32))],
        user,
        [Buffer.alloc(32, 0xaa), Buffer.alloc(64, 0xbb)],
        421614
      );
      expect(digest).to.equal("0x055d689ab2956def2e830be32a3182957ad24514be4c86639603979c1a404f65");
    });

    it("accepts an output signed by the evaluator set", async function () {
      await assertOutputSigned([handle], [output], user, chainId, sign(evaluators), signers);
    });

    it("rejects an output signed by anyone else", async function () {
      await expectRejection(assertOutputSigned([handle], [output], user, chainId, sign(impostors), signers), /did not verify/);
    });

    it("rejects an output swapped after signing", async function () {
      const swapped = Buffer.alloc(64, 0xee);
      await expectRejection(assertOutputSigned([handle], [swapped], user, chainId, sign(evaluators), signers), /did not verify/);
    });

    it("rejects a signature bound to a different handle", async function () {
      const sigs = sign(evaluators, getBytes("0x" + "22".repeat(32)));
      await expectRejection(assertOutputSigned([handle], [output], user, chainId, sigs, signers), /did not verify/);
    });

    it("rejects a reply signed for another user or another chain", async function () {
      const otherUser = sign(evaluators, handle, output, "0x" + "77".repeat(20));
      await expectRejection(assertOutputSigned([handle], [output], user, chainId, otherUser, signers), /did not verify/);
      const otherChain = sign(evaluators, handle, output, user, 11155111);
      await expectRejection(assertOutputSigned([handle], [output], user, chainId, otherChain, signers), /did not verify/);
    });

    it("rejects the pre-typed-data form, a signature over handle || output", async function () {
      const legacy = signAll(evaluators, Buffer.concat([Buffer.from(handle), output]));
      await expectRejection(assertOutputSigned([handle], [output], user, chainId, legacy, signers), /did not verify/);
    });

    it("rejects one evaluator's signature counted twice", async function () {
      const [first] = sign(evaluators);
      await expectRejection(assertOutputSigned([handle], [output], user, chainId, [first, first], signers), /did not verify/);
    });

    it("rejects a response with no signatures", async function () {
      await expectRejection(assertOutputSigned([handle], [output], user, chainId, undefined, signers), /no mpc_signatures/);
      await expectRejection(assertOutputSigned([handle], [output], user, chainId, [], signers), /no mpc_signatures/);
    });

    it("rejects a signature count that does not match the signer set", async function () {
      const [first] = sign(evaluators);
      await expectRejection(
        assertOutputSigned([handle], [output], user, chainId, [first], signers),
        /got 1 signatures for 2 signers/
      );
    });

    it("rejects a signature that is not 65 bytes", async function () {
      const short = sign(evaluators).map((b64) => Buffer.from(b64, "base64").subarray(0, 64).toString("base64"));
      await expectRejection(assertOutputSigned([handle], [output], user, chainId, short, signers), /expected 65/);
    });

    it("accepts signatures with v as 27/28 as well as 0/1", async function () {
      const legacyV = sign(evaluators).map((b64) => {
        const sig = Buffer.from(b64, "base64");
        sig[64] += 27;
        return sig.toString("base64");
      });
      await assertOutputSigned([handle], [output], user, chainId, legacyV, signers);
    });

    it("refuses a reply with no handles, a handle that is not 32 bytes, or outputs that do not match the handles", async function () {
      const sigs = sign(evaluators);
      await expectRejection(assertOutputSigned([], [], user, chainId, sigs, signers), /no handles/);
      await expectRejection(assertOutputSigned([handle.slice(1)], [output], user, chainId, sigs, signers), /31 bytes, expected 32/);
      await expectRejection(assertOutputSigned([handle], [output, output], user, chainId, sigs, signers), /2 outputs for 1 handles/);
    });
  });
});
