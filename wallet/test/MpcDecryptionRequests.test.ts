/**
 * MpcDecryptionRequests (contracts/utils/MpcDecryptionRequests.sol) through MpcDecryptionRequestsMock, whose callback
 * always reverts after its checks. The MPC network's push therefore never settles a request, and the tests submit
 * their own callbacks with no race against it. Needs the Soda MPC precompiles and the MPC proxy:
 *
 *   npx hardhat test test/MpcDecryptionRequests.test.ts --network sepolia-arbitrum
 */
import { expect } from "chai";
import hre from "hardhat";
import { AbiCoder, dataSlice, Interface } from "ethers";
import dotenv from "dotenv";

import { getDecryptionTxDataViaProxy, defaultProxyUrl } from "./helpers/bubbleCryptoTransport";
import { delay, findEventsInReceipt } from "./helpers/testHelpers";

dotenv.config();

const PROXY_URL = process.env.PROXY_URL || defaultProxyUrl(hre.network.config.chainId ?? 0);
const RESULT_TIMEOUT_MS = 120_000;
const coder = AbiCoder.defaultAbiCoder();
/**
 * The error GCDecryptionVerifier reverts with, for a signature from an address that is not an MPC signer. Otherwise
 * it returns false when the signatures fall short of the threshold, and the token reverts on its own.
 */
const verifier = {
  interface: new Interface(["error InvalidSigner(address invalidSigner)"]),
};

describe("MpcDecryptionRequests", function () {
  this.timeout(600_000);

  let mock: any;
  let mockAddress: string;
  let requestId: bigint;
  /** The MPC network's signed result for `requestId`, fetched from the proxy. */
  let outputs: string[];
  let signatures: string[];

  before(async function () {
    const network = await hre.ethers.provider.getNetwork();
    if (network.chainId === 31337n || !process.env.MNEMONIC) {
      this.skip();
    }
    const [owner] = await hre.ethers.getSigners();
    mock = await hre.ethers.deployContract("MpcDecryptionRequestsMock", [], owner);
    await mock.waitForDeployment();
    mockAddress = await mock.getAddress();

    const receipt = await (await mock.request(7n)).wait();
    [requestId] = findEventsInReceipt(receipt, mock, "Requested").map((e: any) => e.args[0] as bigint);

    // tx_data is the callback selector followed by abi.encode(uint256 requestId, bytes[] outputs, bytes[] signatures).
    const started = Date.now();
    let txData = "";
    while (!txData) {
      try {
        txData = await getDecryptionTxDataViaProxy(PROXY_URL, Number(network.chainId), mockAddress, requestId);
      } catch (e) {
        if (Date.now() - started > RESULT_TIMEOUT_MS) throw e;
        await delay(3000);
      }
    }
    const [id, outs, sigs] = coder.decode(["uint256", "bytes[]", "bytes[]"], dataSlice(txData, 4));
    expect(id).to.equal(requestId);
    outputs = [...outs];
    signatures = [...sigs];
  });

  it("starts request ids at 1 and rejects a request without handles", async function () {
    expect(requestId).to.be.greaterThanOrEqual(1n);
    await expect(mock.requestNothing.staticCall()).to.be.revertedWithCustomError(mock, "MpcDecryptionNoHandles");
  });

  it("the MPC network's signed result passes every check", async function () {
    expect(BigInt(coder.decode(["uint256"], outputs[0])[0])).to.equal(7n);
    await expect(mock.onDecrypted.staticCall(requestId, outputs, signatures))
      .to.be.revertedWithCustomError(mock, "MpcDecryptionRequestsMockChecksPassed")
      .withArgs(requestId);
  });

  it("rejects a valid result submitted to another callback", async function () {
    const expected = mock.interface.getFunction("onDecrypted")!.selector;
    const actual = mock.interface.getFunction("otherCallback")!.selector;
    await expect(mock.otherCallback.staticCall(requestId, outputs, signatures))
      .to.be.revertedWithCustomError(mock, "MpcDecryptionWrongCallback")
      .withArgs(requestId, expected, actual);
  });

  it("rejects the wrong number of outputs", async function () {
    await expect(mock.onDecrypted.staticCall(requestId, [], signatures))
      .to.be.revertedWithCustomError(mock, "MpcDecryptionInvalidOutputs")
      .withArgs(requestId, 1n, 0n);
    await expect(mock.onDecrypted.staticCall(requestId, [outputs[0], outputs[0]], signatures))
      .to.be.revertedWithCustomError(mock, "MpcDecryptionInvalidOutputs")
      .withArgs(requestId, 1n, 2n);
  });

  it("rejects the MPC network's signatures over a different value", async function () {
    // The signatures recover to addresses that are not MPC signers, so the verifier reverts.
    const forged = [coder.encode(["uint256"], [10n ** 30n])];
    await expect(mock.onDecrypted.staticCall(requestId, forged, signatures)).to.be.revertedWithCustomError(
      verifier,
      "InvalidSigner"
    );
  });

  it("rejects one signer's signature repeated in place of the others", async function () {
    expect(signatures.length, "needs at least two MPC signers").to.be.greaterThanOrEqual(2);
    const repeated = signatures.map(() => signatures[0]);
    await expect(mock.onDecrypted.staticCall(requestId, outputs, repeated))
      .to.be.revertedWithCustomError(mock, "MpcDecryptionInvalidSignatures")
      .withArgs(requestId);
  });

  it("rejects a result with too few signatures", async function () {
    // None, and a single one, which never reaches the threshold.
    for (const tooFew of [[], [signatures[0]]]) {
      await expect(mock.onDecrypted.staticCall(requestId, outputs, tooFew))
        .to.be.revertedWithCustomError(mock, "MpcDecryptionInvalidSignatures")
        .withArgs(requestId);
    }
  });

  it("rejects an unknown request", async function () {
    await expect(mock.onDecrypted.staticCall(requestId + 1000n, outputs, signatures))
      .to.be.revertedWithCustomError(mock, "MpcDecryptionUnknownRequest")
      .withArgs(requestId + 1000n);
  });
});
