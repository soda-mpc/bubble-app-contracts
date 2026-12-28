/**
 * ERC7984Disclosure (contracts/token/ERC7984/extensions/ERC7984Disclosure.sol) through
 * ERC7984ERC20WrapperDisclosureMock: who may disclose which handles, the MPC round trip to AmountDisclosed, replay,
 * and that a disclosure request can never settle an unwrap (or the reverse). Needs the Soda MPC precompiles and the
 * MPC network's decryption callbacks:
 *
 *   npx hardhat test test/ERC7984Disclosure.test.ts --network sepolia-arbitrum
 */
import { expect } from "chai";
import hre from "hardhat";
import { Wallet, ZeroHash } from "ethers";
import dotenv from "dotenv";

import { getUserKeyViaProxy, defaultProxyUrl } from "./helpers/bubbleCryptoTransport";
import { erc7984Input } from "./helpers/erc7984";
import { delay, findEventsInReceipt } from "./helpers/testHelpers";

dotenv.config();

const PROXY_URL = process.env.PROXY_URL || defaultProxyUrl(hre.network.config.chainId ?? 0);
const SETTLE_TIMEOUT_MS = 180_000;

describe("ERC7984Disclosure", function () {
  this.timeout(2_400_000);

  let owner: any;
  let bob: any;
  let ownerKey: Buffer;
  let underlying: any;
  let token: any;
  let tokenAddress: string;
  /** Amount handle of a transfer from owner to bob. */
  let transferred: string;
  /** The owner's balance handle right after wrapping, before any transfer. */
  let firstBalance: string;

  before(async function () {
    const network = await hre.ethers.provider.getNetwork();
    if (network.chainId === 31337n || !process.env.MNEMONIC) {
      this.skip();
    }
    const signers = await hre.ethers.getSigners();
    owner = signers[0];
    bob = signers[1] ?? Wallet.createRandom().connect(hre.ethers.provider);
    if ((await hre.ethers.provider.getBalance(bob.address)) < hre.ethers.parseEther("0.0005")) {
      await (await owner.sendTransaction({ to: bob.address, value: hre.ethers.parseEther("0.003") })).wait();
    }
    ownerKey = await getUserKeyViaProxy(owner, PROXY_URL);

    underlying = await hre.ethers.deployContract("BlacklistERC20Mock", ["Test USD", "TUSD"], owner);
    await underlying.waitForDeployment();
    token = await hre.ethers.deployContract(
      "ERC7984ERC20WrapperDisclosureMock",
      [await underlying.getAddress(), "Confidential TUSD", "cTUSD"],
      owner
    );
    await token.waitForDeployment();
    tokenAddress = await token.getAddress();
    await (await underlying.mint(owner.address, 10_000n)).wait();
    await (await underlying.approve(tokenAddress, hre.ethers.MaxUint256)).wait();
    await (await token.wrap(owner.address, 1000n)).wait();
    firstBalance = await token.confidentialBalanceOf(owner.address);
  });

  async function send(txPromise: Promise<any>) {
    return (await txPromise).wait();
  }

  /** The request id from the AmountDiscloseRequested event of `receipt`, after checking handle and requester. */
  function requestOf(receipt: any, handle: string, requester: string): bigint {
    const events = findEventsInReceipt(receipt, token, "AmountDiscloseRequested");
    expect(events, "AmountDiscloseRequested").to.have.length(1);
    expect(events[0].args[0]).to.equal(handle);
    expect(events[0].args[1]).to.equal(requester);
    return events[0].args[2] as bigint;
  }

  /** Requests a disclosure of `handle` as `signer`; returns the request id and the block it was mined in. */
  async function requestDisclosure(signer: any, handle: string) {
    const receipt = await send(token.connect(signer).requestDiscloseEncryptedAmount(handle));
    const requestId = requestOf(receipt, handle, signer.address);
    // Read at the request's block: the MPC push lands in a later transaction.
    expect(await token.pendingDisclosure(requestId, { blockTag: receipt.blockNumber })).to.equal(handle);
    return { requestId, fromBlock: receipt.blockNumber as number };
  }

  /** Waits for the MPC callback to publish `handle`; returns the disclosed amount and the callback's tx hash. */
  async function disclosed(handle: string, requestId: bigint, fromBlock: number) {
    const started = Date.now();
    while (Date.now() - started < SETTLE_TIMEOUT_MS) {
      const head = await hre.ethers.provider.getBlockNumber();
      const [event] = await token.queryFilter(token.filters.AmountDisclosed(handle), fromBlock, head);
      if (event) {
        // The MPC relayer marks a callback successful only if its receipt has SuccessDecryption(requestId).
        const receipt = await hre.ethers.provider.getTransactionReceipt(event.transactionHash);
        const [success] = findEventsInReceipt(receipt, token, "SuccessDecryption");
        expect(success?.args[0], "SuccessDecryption for this request").to.equal(requestId);
        expect(await token.pendingDisclosure(requestId), "settled").to.equal(ZeroHash);
        return { amount: event.args[1] as bigint, txHash: event.transactionHash as string };
      }
      await delay(3000);
    }
    throw new Error(`disclosure ${requestId} not settled within ${SETTLE_TIMEOUT_MS} ms`);
  }

  it("a holder discloses its balance; the callback cannot be replayed", async function () {
    const handle: string = await token.confidentialBalanceOf(owner.address);
    const { requestId, fromBlock } = await requestDisclosure(owner, handle);
    const { amount, txHash } = await disclosed(handle, requestId, fromBlock);
    expect(amount).to.equal(1000n);

    const original = await hre.ethers.provider.getTransaction(txHash);
    await expect(owner.sendTransaction({ to: tokenAddress, data: original!.data }))
      .to.be.revertedWithCustomError(token, "MpcDecryptionUnknownRequest")
      .withArgs(requestId);
  });

  it("either party of a transfer discloses its amount", async function () {
    const { amount, data } = erc7984Input({ value: 37n, owner: owner.address, ownerAesKey: ownerKey, token: tokenAddress });
    const receipt = await send(token["confidentialTransfer(address,bytes32,bytes)"](bob.address, amount, data));
    transferred = findEventsInReceipt(receipt, token, "ConfidentialTransfer")[0].args[2];

    for (const party of [bob, owner]) {
      const { requestId, fromBlock } = await requestDisclosure(party, transferred);
      expect((await disclosed(transferred, requestId, fromBlock)).amount, party.address).to.equal(37n);
    }
  });

  it("a holder discloses a past balance it still holds rights on", async function () {
    // The owner's balance before the transfer above.
    const past = firstBalance;
    expect(await token.confidentialBalanceOf(owner.address)).to.not.equal(past);
    const { requestId, fromBlock } = await requestDisclosure(owner, past);
    expect((await disclosed(past, requestId, fromBlock)).amount).to.equal(1000n);
  });

  it("nobody else can disclose a handle", async function () {
    const handle: string = await token.confidentialBalanceOf(owner.address);
    await expect(token.connect(bob).requestDiscloseEncryptedAmount(handle))
      .to.be.revertedWithCustomError(token, "ERC7984UnauthorizedUseOfEncryptedAmount")
      .withArgs(handle, bob.address);
  });

  it("a handle this token holds no rights on cannot be disclosed through it", async function () {
    const other: any = await hre.ethers.deployContract("ERC7984Mock", ["Other", "cOTH", ""], owner);
    await other.waitForDeployment();
    await send(other.mint(owner.address, 5n));
    const foreign: string = await other.confidentialBalanceOf(owner.address); // the owner has rights, this token not
    await expect(token.requestDiscloseEncryptedAmount(foreign))
      .to.be.revertedWithCustomError(token, "ERC7984DisclosureUnknownHandle")
      .withArgs(foreign);
  });

  it("an operator discloses the amount it moves only in that transaction", async function () {
    const operator: any = await hre.ethers.deployContract("ERC7984OperatorMock", [], owner);
    await operator.waitForDeployment();
    const operatorAddress = await operator.getAddress();
    await send(token.setOperator(operatorAddress, BigInt(Math.floor(Date.now() / 1000) + 3600)));

    const receipt = await send(operator.moveAndDisclose(tokenAddress, owner.address, bob.address, 5n));
    const moved: string = await operator.lastMoved();
    const requestId = requestOf(receipt, moved, operatorAddress);
    expect((await disclosed(moved, requestId, receipt.blockNumber)).amount).to.equal(5n);

    // Its rights on the moved amount were transient: a later request is refused.
    expect(await operator.hasRights(moved)).to.equal(false);
    await expect(operator.disclose(tokenAddress, moved))
      .to.be.revertedWithCustomError(token, "ERC7984UnauthorizedUseOfEncryptedAmount")
      .withArgs(moved, operatorAddress);
    await send(token.setOperator(operatorAddress, 0n));
  });

  describe("requests are bound to their callback", function () {
    let probe: any;
    let probeAddress: string;
    const disclosureSelector = () => token.interface.getFunction("finalizeDisclosure")!.selector;
    const unwrapSelector = () => token.interface.getFunction("finalizeUnwrap")!.selector;

    before(async function () {
      probe = await hre.ethers.deployContract("DecryptionCallbackProbeMock", [], owner);
      await probe.waitForDeployment();
      probeAddress = await probe.getAddress();
    });

    /** The error the probe's same-transaction settlement attempt reverted with. */
    async function probeRevert() {
      return token.interface.parseError(await probe.lastRevert());
    }

    it("a pending disclosure cannot be settled as an unwrap", async function () {
      await send(token.wrap(probeAddress, 10n));
      const receipt = await send(probe.discloseThenFinalizeUnwrap(tokenAddress));
      const requestId: bigint = await probe.lastRequestId();
      const error = await probeRevert();
      expect(error?.name).to.equal("MpcDecryptionWrongCallback");
      expect([...error!.args]).to.deep.equal([requestId, disclosureSelector(), unwrapSelector()]);

      // And it still settles normally.
      const handle: string = await token.confidentialBalanceOf(probeAddress);
      expect(requestOf(receipt, handle, probeAddress)).to.equal(requestId);
      expect((await disclosed(handle, requestId, receipt.blockNumber)).amount).to.equal(10n);
    });

    it("a pending unwrap cannot be settled as a disclosure, nor reported as one", async function () {
      const receipt = await send(probe.unwrapThenFinalizeDisclosure(tokenAddress));
      const requestId: bigint = await probe.lastRequestId();
      const error = await probeRevert();
      expect(error?.name).to.equal("MpcDecryptionWrongCallback");
      expect([...error!.args]).to.deep.equal([requestId, unwrapSelector(), disclosureSelector()]);
      expect(await token.pendingDisclosure(requestId, { blockTag: receipt.blockNumber })).to.equal(ZeroHash);
    });
  });
});
