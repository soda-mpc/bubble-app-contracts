/**
 * ERC7984ERC20Wrapper (contracts/token/ERC7984/extensions/ERC7984ERC20Wrapper.sol) through ERC7984ERC20WrapperMock.
 * Needs the Soda MPC precompiles and the MPC network's decryption callbacks:
 *
 *   npx hardhat test test/ERC7984ERC20Wrapper.test.ts --network sepolia-arbitrum
 */
import { expect } from "chai";
import hre from "hardhat";
import { HDNodeWallet, id, Interface, toBeHex, Wallet, ZeroAddress, ZeroHash } from "ethers";
import dotenv from "dotenv";

import { decryptValueViaProxy, getUserKeyViaProxy, defaultProxyUrl } from "./helpers/bubbleCryptoTransport";
import { erc7984Input, waitForUnwrapSettlement } from "./helpers/erc7984";
import { DELAY_BALANCE_SYNC_MS, delay, findEventsInReceipt } from "./helpers/testHelpers";

dotenv.config();

const PROXY_URL = process.env.PROXY_URL || defaultProxyUrl(hre.network.config.chainId ?? 0);
const ERC7984_INTERFACE_ID = "0x4958f2a4";
const ERC1363_RECEIVER_INTERFACE_ID = "0x88a7ca5c";
const SETTLE_TIMEOUT_MS = 180_000;

/** OpenZeppelin `IERC7984ERC20Wrapper` (interface id 0x1f1c62b2) and its events. */
const OZ_WRAPPER_FUNCTIONS = [
  "wrap(address,uint256)",
  "unwrap(address,address,bytes32,bytes)",
  "underlying()",
  "finalizeUnwrap(bytes32,uint64,bytes)",
  "rate()",
  "unwrapAmount(bytes32)",
];
/** The one we cannot match: the MPC callback shape is fixed and OZ's cleartext is uint64. */
const OZ_ONLY_FUNCTION = "finalizeUnwrap(bytes32,uint64,bytes)";

describe("ERC7984ERC20Wrapper OpenZeppelin compatibility", function () {
  let iface: Interface;

  before(async function () {
    const artifact = await hre.artifacts.readArtifact("ERC7984ERC20WrapperMock");
    iface = new Interface(artifact.abi);
  });

  it("matches every IERC7984ERC20Wrapper function but finalizeUnwrap", async function () {
    for (const sig of OZ_WRAPPER_FUNCTIONS.filter((s) => s !== OZ_ONLY_FUNCTION)) {
      expect(iface.getFunction(sig), sig).to.not.be.null;
    }
    expect(iface.getFunction(OZ_ONLY_FUNCTION)).to.be.null;
    expect(iface.getFunction("finalizeUnwrap(uint256,bytes[],bytes[])")).to.not.be.null;
  });

  it("returns bytes32 request ids, as OpenZeppelin does", async function () {
    for (const sig of ["unwrap(address,address,bytes32,bytes)", "unwrap(address,address,bytes32)"]) {
      expect(iface.getFunction(sig)!.outputs.map((o) => o.type), sig).to.deep.equal(["bytes32"]);
    }
  });

  it("emits Wrap and UnwrapRequested with OpenZeppelin's topics", async function () {
    expect(iface.getEvent("Wrap")!.topicHash).to.equal(id("Wrap(address,uint256,bytes32)"));
    expect(iface.getEvent("UnwrapRequested")!.topicHash).to.equal(id("UnwrapRequested(address,bytes32,bytes32)"));
    // OpenZeppelin's UnwrapFinalized has a uint64 cleartext; ours is 256-bit, so the topic differs on purpose.
    expect(iface.getEvent("UnwrapFinalized")!.format("sighash")).to.equal(
      "UnwrapFinalized(address,bytes32,bytes32,uint256)"
    );
  });
});

describe("ERC7984ERC20Wrapper", function () {
  this.timeout(2_400_000);

  let owner: any;
  let bob: any;
  let carol: HDNodeWallet;
  let ownerKey: Buffer;
  let bobKey: Buffer;

  let usdc: any;
  let wrapper: any;
  let wrapperAddress: string;

  before(async function () {
    const network = await hre.ethers.provider.getNetwork();
    if (network.chainId === 31337n || !process.env.MNEMONIC) {
      this.skip();
    }

    const signers = await hre.ethers.getSigners();
    owner = signers[0];
    bob = signers[1] ?? Wallet.createRandom().connect(hre.ethers.provider);
    carol = Wallet.createRandom().connect(hre.ethers.provider);
    if ((await hre.ethers.provider.getBalance(bob.address)) < hre.ethers.parseEther("0.0002")) {
      await (await owner.sendTransaction({ to: bob.address, value: hre.ethers.parseEther("0.002") })).wait();
    }
    ownerKey = await getUserKeyViaProxy(owner, PROXY_URL);
    bobKey = await getUserKeyViaProxy(bob, PROXY_URL);

    usdc = await hre.ethers.deployContract("TUSDC", ["Test USDC", "TUSDC"], owner);
    await usdc.waitForDeployment();
    await (await usdc.setDecimals(6)).wait();
    ({ wrapper, wrapperAddress } = await deployWrapper(await usdc.getAddress()));
    await (await usdc.approve(wrapperAddress, hre.ethers.MaxUint256)).wait();
  });

  // --- helpers -------------------------------------------------------------------------------

  async function deployWrapper(underlying: string) {
    const w = await hre.ethers.deployContract("ERC7984ERC20WrapperMock", [underlying, "Confidential", "cTKN"], owner);
    await w.waitForDeployment();
    return { wrapper: w as any, wrapperAddress: await w.getAddress() };
  }

  function input(signer: { address: string }, key: Buffer, value: bigint, token = wrapperAddress) {
    return erc7984Input({ value, owner: signer.address, ownerAesKey: key, token });
  }

  async function send(txPromise: Promise<any>) {
    return (await txPromise).wait();
  }

  async function balanceOf(token: any, account: any, key: Buffer): Promise<bigint> {
    await delay(DELAY_BALANCE_SYNC_MS);
    const handle = BigInt(await token.confidentialBalanceOf(account.address));
    return handle === 0n ? 0n : decryptValueViaProxy(handle, account, key, PROXY_URL);
  }

  /** Request id and burnt handle from the UnwrapRequested event of an unwrap receipt. */
  function requestOf(token: any, receipt: any): { requestId: string; burnt: string } {
    const [event] = findEventsInReceipt(receipt, token, "UnwrapRequested");
    expect(event, "UnwrapRequested").to.not.be.undefined;
    return { requestId: event.args[1], burnt: event.args[2] };
  }

  /** Sends an unwrap and waits for its settlement. */
  async function unwrapAndSettle(token: any, txPromise: Promise<any>) {
    const fromBlock = await hre.ethers.provider.getBlockNumber();
    const { requestId, burnt } = requestOf(token, await send(txPromise));
    expect(requestId, "request id is never zero").to.not.equal(ZeroHash);
    expect(await token.unwrapRequester(requestId), "pending requester").to.not.equal(ZeroAddress);
    expect(await token.unwrapAmount(requestId), "pending amount").to.equal(burnt);
    const result = await waitForUnwrapSettlement(token, requestId, fromBlock, SETTLE_TIMEOUT_MS);
    expect(await token.unwrapRequester(requestId), "settled").to.equal(ZeroAddress);
    expect(await token.unwrapAmount(requestId), "amount kept after settling").to.equal(burnt);
    if (result.encryptedAmount !== undefined) {
      expect(result.encryptedAmount, "UnwrapFinalized carries the burnt handle").to.equal(burnt);
    }
    // The MPC relayer marks a callback successful only if its receipt has SuccessDecryption(decryptID).
    const callbackReceipt = await hre.ethers.provider.getTransactionReceipt(result.txHash);
    const [success] = findEventsInReceipt(callbackReceipt, token, "SuccessDecryption");
    expect(success, "SuccessDecryption in the callback receipt").to.not.be.undefined;
    expect(success.args[0]).to.equal(BigInt(requestId));
    return { requestId, burnt, ...result };
  }

  // --- metadata ------------------------------------------------------------------------------

  describe("metadata", function () {
    it("wraps the underlying 1:1 with its decimals", async function () {
      expect(await wrapper.underlying()).to.equal(await usdc.getAddress());
      expect(await wrapper.decimals()).to.equal(6n);
      expect(await wrapper.rate()).to.equal(1n);
    });

    it("knows no request before the first unwrap", async function () {
      expect(await wrapper.unwrapRequester(ZeroHash)).to.equal(ZeroAddress);
      expect(await wrapper.unwrapAmount(ZeroHash)).to.equal(ZeroHash);
    });

    it("supports ERC-7984 and IERC1363Receiver", async function () {
      expect(await wrapper.supportsInterface(ERC7984_INTERFACE_ID)).to.equal(true);
      expect(await wrapper.supportsInterface(ERC1363_RECEIVER_INTERFACE_ID)).to.equal(true);
    });
  });

  // --- wrap ----------------------------------------------------------------------------------

  describe("wrap", function () {
    it("pulls the underlying and mints the same amount", async function () {
      const receipt = await send(wrapper.wrap(owner.address, 1000n));
      const [wrapEvent] = findEventsInReceipt(receipt, wrapper, "Wrap");
      expect(wrapEvent.args[0]).to.equal(owner.address);
      expect(wrapEvent.args[1]).to.equal(1000n);
      const [mint] = findEventsInReceipt(receipt, wrapper, "ConfidentialTransfer");
      expect(mint.args[0]).to.equal(ZeroAddress);
      expect(mint.args[2]).to.equal(wrapEvent.args[2]);

      expect(await usdc.balanceOf(wrapperAddress)).to.equal(1000n);
      expect(await balanceOf(wrapper, owner, ownerKey)).to.equal(1000n);
    });

    it("mints to another recipient", async function () {
      await send(wrapper.wrap(bob.address, 200n));
      expect(await balanceOf(wrapper, bob, bobKey)).to.equal(200n);
    });

    it("rejects zero and the zero address", async function () {
      await expect(wrapper.wrap(owner.address, 0n)).to.be.revertedWithCustomError(
        wrapper,
        "ERC7984ERC20WrapperZeroAmount"
      );
      await expect(wrapper.wrap(ZeroAddress, 1n)).to.be.revertedWithCustomError(wrapper, "ERC7984InvalidReceiver");
    });

    it("rejects the wrapper itself as recipient", async function () {
      const wrapperAddress = await wrapper.getAddress();
      await expect(wrapper.wrap(wrapperAddress, 1n))
        .to.be.revertedWithCustomError(wrapper, "ERC7984InvalidReceiver")
        .withArgs(wrapperAddress);
    });

    it("rejects a fee-on-transfer underlying", async function () {
      const feeToken: any = await hre.ethers.deployContract("FeeOnTransferERC20", ["Fee", "FEE"], owner);
      await feeToken.waitForDeployment();
      const fee = await deployWrapper(await feeToken.getAddress());
      await (await feeToken.mint(owner.address, 1000n)).wait();
      await (await feeToken.approve(fee.wrapperAddress, 1000n)).wait();
      await expect(fee.wrapper.wrap(owner.address, 1000n))
        .to.be.revertedWithCustomError(fee.wrapper, "ERC7984ERC20WrapperFeeOnTransfer")
        .withArgs(1000n, 990n);
    });
  });

  describe("wrap through ERC-1363 transferAndCall", function () {
    let token1363: any;
    let w1363: any;
    let w1363Address: string;

    before(async function () {
      token1363 = await hre.ethers.deployContract("ERC1363Mock", ["Callable", "CALL"], owner);
      await token1363.waitForDeployment();
      ({ wrapper: w1363, wrapperAddress: w1363Address } = await deployWrapper(await token1363.getAddress()));
      await (await token1363.mint(owner.address, 1000n)).wait();
    });

    it("wraps for the sender when data is empty", async function () {
      await send(token1363["transferAndCall(address,uint256)"](w1363Address, 300n));
      expect(await balanceOf(w1363, owner, ownerKey)).to.equal(300n);
    });

    it("wraps for the 20-byte address in data", async function () {
      await send(token1363["transferAndCall(address,uint256,bytes)"](w1363Address, 50n, bob.address));
      expect(await balanceOf(w1363, bob, bobKey)).to.equal(50n);
    });

    it("rejects other data encodings", async function () {
      const padded = hre.ethers.AbiCoder.defaultAbiCoder().encode(["address"], [bob.address]);
      await expect(token1363["transferAndCall(address,uint256,bytes)"](w1363Address, 1n, padded))
        .to.be.revertedWithCustomError(w1363, "ERC7984ERC20WrapperInvalidRecipientEncoding")
        .withArgs(32n);
    });

    it("rejects callers other than the underlying", async function () {
      await expect(w1363.onTransferReceived(owner.address, owner.address, 1n, "0x"))
        .to.be.revertedWithCustomError(w1363, "ERC7984ERC20WrapperUnauthorizedCaller")
        .withArgs(owner.address);
    });
  });

  // --- unwrap --------------------------------------------------------------------------------

  describe("unwrap", function () {
    let finalizeTxHash: string;

    it("burns, decrypts and pays the underlying", async function () {
      const before = await usdc.balanceOf(owner.address);
      const { amount, data } = input(owner, ownerKey, 400n);
      const settled = await unwrapAndSettle(
        wrapper,
        wrapper["unwrap(address,address,bytes32,bytes)"](owner.address, owner.address, amount, data)
      );
      expect(settled.name).to.equal("UnwrapFinalized");
      expect(settled.to).to.equal(owner.address);
      expect(settled.amount).to.equal(400n);
      expect(settled.requestId, "first request of a fresh wrapper").to.equal(toBeHex(1n, 32));
      finalizeTxHash = settled.txHash;

      expect(await usdc.balanceOf(owner.address)).to.equal(before + 400n);
      expect(await usdc.balanceOf(wrapperAddress)).to.equal(800n);
      expect(await balanceOf(wrapper, owner, ownerKey)).to.equal(600n);
    });

    it("pays nothing when the balance does not cover the amount", async function () {
      const before = await usdc.balanceOf(owner.address);
      const { amount, data } = input(owner, ownerKey, 10n ** 12n);
      const settled = await unwrapAndSettle(
        wrapper,
        wrapper["unwrap(address,address,bytes32,bytes)"](owner.address, owner.address, amount, data)
      );
      expect(settled.name).to.equal("UnwrapFinalized");
      expect(settled.amount).to.equal(0n);
      expect(await usdc.balanceOf(owner.address)).to.equal(before);
      expect(await balanceOf(wrapper, owner, ownerKey)).to.equal(600n);
    });

    it("rejects a replayed callback", async function () {
      const original = await hre.ethers.provider.getTransaction(finalizeTxHash);
      await expect(owner.sendTransaction({ to: wrapperAddress, data: original!.data })).to.be.revertedWithCustomError(
        wrapper,
        "MpcDecryptionUnknownRequest"
      );
    });

    it("rejects a callback for an unknown request, and for id zero", async function () {
      for (const id of [10n ** 9n, 0n]) {
        await expect(wrapper.finalizeUnwrap(id, [], []))
          .to.be.revertedWithCustomError(wrapper, "MpcDecryptionUnknownRequest")
          .withArgs(id);
      }
    });

    it("lets an operator unwrap the holder's tokens to itself", async function () {
      const { amount, data } = input(bob, bobKey, 100n);
      await expect(
        wrapper.connect(bob)["unwrap(address,address,bytes32,bytes)"](owner.address, bob.address, amount, data)
      ).to.be.revertedWithCustomError(wrapper, "ERC7984UnauthorizedSpender");

      await send(wrapper.setOperator(bob.address, BigInt(Math.floor(Date.now() / 1000) + 3600)));
      const before = await usdc.balanceOf(bob.address);
      const settled = await unwrapAndSettle(
        wrapper,
        wrapper.connect(bob)["unwrap(address,address,bytes32,bytes)"](owner.address, bob.address, amount, data)
      );
      expect(settled.amount).to.equal(100n);
      expect(await usdc.balanceOf(bob.address)).to.equal(before + 100n);
      expect(await balanceOf(wrapper, owner, ownerKey)).to.equal(500n);
      await send(wrapper.setOperator(bob.address, 0n));
    });

    it("rejects the zero recipient and handles the caller holds no rights on", async function () {
      const { amount, data } = input(owner, ownerKey, 1n);
      await expect(
        wrapper["unwrap(address,address,bytes32,bytes)"](owner.address, ZeroAddress, amount, data)
      ).to.be.revertedWithCustomError(wrapper, "ERC7984InvalidReceiver");

      const self = input(owner, ownerKey, 1n);
      const wrapperAddress = await wrapper.getAddress();
      await expect(
        wrapper["unwrap(address,address,bytes32,bytes)"](owner.address, wrapperAddress, self.amount, self.data)
      )
        .to.be.revertedWithCustomError(wrapper, "ERC7984InvalidReceiver")
        .withArgs(wrapperAddress);

      const ownerBalance = await wrapper.confidentialBalanceOf(owner.address);
      await expect(
        wrapper.connect(carol)["unwrap(address,address,bytes32)"].staticCall(owner.address, carol.address, ownerBalance)
      ).to.be.revertedWithCustomError(wrapper, "ERC7984UnauthorizedUseOfEncryptedAmount");
    });
  });

  // --- failed payouts ------------------------------------------------------------------------

  describe("parked payouts", function () {
    let blockable: any;
    let bw: any;
    let bwAddress: string;
    let minted: string;
    let parkedId: string;

    before(async function () {
      blockable = await hre.ethers.deployContract("BlockableERC20", ["Blockable", "BLK"], owner);
      await blockable.waitForDeployment();
      ({ wrapper: bw, wrapperAddress: bwAddress } = await deployWrapper(await blockable.getAddress()));
      await (await blockable.mint(owner.address, 500n)).wait();
      await (await blockable.approve(bwAddress, 500n)).wait();
      const [wrapEvent] = findEventsInReceipt(await send(bw.wrap(owner.address, 500n)), bw, "Wrap");
      minted = wrapEvent.args[2];
      expect(await bw.inferredTotalSupply(), "underlying held").to.equal(500n);
    });

    it("parks the payout when the recipient cannot receive", async function () {
      await send(blockable.setBlocked(owner.address, true));
      // Handle variant: the owner holds rights on the minted handle.
      const settled = await unwrapAndSettle(bw, bw["unwrap(address,address,bytes32)"](owner.address, owner.address, minted));
      expect(settled.name).to.equal("UnwrapParked");
      expect(settled.amount).to.equal(500n);
      expect(settled.holder).to.equal(owner.address);
      parkedId = settled.requestId;
      expect(await bw.unwrapHolder(parkedId)).to.equal(owner.address);
      expect(await bw.parkedUnwrap(parkedId)).to.deep.equal([owner.address, owner.address, 500n]);
      expect(await bw.totalParkedUnwrap()).to.equal(500n);
      expect(await bw.inferredTotalSupply(), "parked underlying is not supply").to.equal(0n);
      expect(await blockable.balanceOf(bwAddress), "still held").to.equal(500n);
      expect(await balanceOf(bw, owner, ownerKey)).to.equal(0n);
    });

    it("claiming retries to the same recipient, so it fails while blocked", async function () {
      await expect(bw.connect(bob).claimUnwrapped(parkedId)).to.be.reverted;
    });

    it("anyone can claim once the recipient can receive, and funds only go to it", async function () {
      await send(blockable.setBlocked(owner.address, false));
      await expect(bw.connect(bob).claimUnwrapped(parkedId))
        .to.emit(bw, "UnwrapClaimed")
        .withArgs(owner.address, parkedId, 500n);
      expect(await blockable.balanceOf(owner.address)).to.equal(500n);
      expect(await blockable.balanceOf(bob.address)).to.equal(0n);
      expect(await bw.parkedUnwrap(parkedId)).to.deep.equal([ZeroAddress, ZeroAddress, 0n]);
      expect(await bw.totalParkedUnwrap()).to.equal(0n);
      await expect(bw.claimUnwrapped(parkedId))
        .to.be.revertedWithCustomError(bw, "ERC7984ERC20WrapperNothingToClaim")
        .withArgs(parkedId);
    });
  });
});
