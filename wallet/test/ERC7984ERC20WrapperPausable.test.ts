/**
 * ERC7984Pausable and ERC7984ERC20WrapperPausable (contracts/token/ERC7984/extensions/) through
 * ERC7984ERC20WrapperPausableMock: who may pause, what a pause stops and what it does not, and unwrap payouts held
 * while paused. Then the combination with the denylist, through ERC7984ERC20WrapperDenylistPausableMock. Needs the Soda MPC precompiles and the MPC network's decryption callbacks:
 *
 *   npx hardhat test test/ERC7984ERC20WrapperPausable.test.ts --network sepolia-arbitrum
 */
import { expect } from "chai";
import hre from "hardhat";
import { Wallet, ZeroAddress } from "ethers";
import dotenv from "dotenv";

import { decryptValueViaProxy, getUserKeyViaProxy, defaultProxyUrl } from "./helpers/bubbleCryptoTransport";
import { erc7984Input, waitForUnwrapSettlement } from "./helpers/erc7984";
import { DELAY_BALANCE_SYNC_MS, delay, findEventsInReceipt } from "./helpers/testHelpers";

dotenv.config();

const PROXY_URL = process.env.PROXY_URL || defaultProxyUrl(hre.network.config.chainId ?? 0);
const SETTLE_TIMEOUT_MS = 180_000;
/** ERC7984ReceiverMock.Mode.CallThenReject */
const RECEIVER_CALL_THEN_REJECT = 7;

describe("ERC7984ERC20WrapperPausable", function () {
  this.timeout(2_400_000);

  let owner: any;
  let bob: any; // the pauser
  let ownerKey: Buffer;
  let bobKey: Buffer;
  let underlying: any;
  let token: any;
  let tokenAddress: string;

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
    bobKey = await getUserKeyViaProxy(bob, PROXY_URL);

    // An ERC-1363 underlying, so wrapping through transferAndCall can be paused too.
    underlying = await hre.ethers.deployContract("BlacklistERC20Mock", ["Test USD", "TUSD"], owner);
    await underlying.waitForDeployment();
    token = await hre.ethers.deployContract(
      "ERC7984ERC20WrapperPausableMock",
      [await underlying.getAddress(), "Confidential TUSD", "cTUSD", bob.address],
      owner
    );
    await token.waitForDeployment();
    tokenAddress = await token.getAddress();
    await (await underlying.mint(owner.address, 10_000n)).wait();
    await (await underlying.approve(tokenAddress, hre.ethers.MaxUint256)).wait();
    await (await token.wrap(owner.address, 1000n)).wait();
  });

  async function send(txPromise: Promise<any>) {
    return (await txPromise).wait();
  }

  async function ownerBalance(): Promise<bigint> {
    await delay(DELAY_BALANCE_SYNC_MS);
    const handle = BigInt(await token.confidentialBalanceOf(owner.address));
    return handle === 0n ? 0n : decryptValueViaProxy(handle, owner, ownerKey, PROXY_URL);
  }

  function ownerInput(value: bigint) {
    return erc7984Input({ value, owner: owner.address, ownerAesKey: ownerKey, token: tokenAddress });
  }

  it("starts unpaused with the configured pauser", async function () {
    expect(await token.pauser()).to.equal(bob.address);
    expect(await token.paused()).to.equal(false);
    expect(await token.decimals(), "the underlying's").to.equal(await underlying.decimals());
  });

  it("only the pauser can pause", async function () {
    await expect(token.pause())
      .to.be.revertedWithCustomError(token, "ERC7984PausableUnauthorizedPauser")
      .withArgs(owner.address);
  });

  it("stops wraps (direct and ERC-1363), transfers of every kind and unwrap requests until unpaused", async function () {
    // Setting an operator changes no balance, so it works while paused too; done first here.
    await send(token.setOperator(bob.address, BigInt(Math.floor(Date.now() / 1000) + 3600)));
    await expect(token.connect(bob).pause()).to.emit(token, "Paused").withArgs(bob.address);
    expect(await token.paused()).to.equal(true);
    await expect(token.connect(bob).pause()).to.be.revertedWithCustomError(token, "EnforcedPause");

    await expect(token.wrap(owner.address, 1n)).to.be.revertedWithCustomError(token, "EnforcedPause");
    await expect(underlying["transferAndCall(address,uint256)"](tokenAddress, 1n)).to.be.revertedWithCustomError(
      token,
      "EnforcedPause"
    );
    const transfer = ownerInput(1n);
    await expect(
      token["confidentialTransfer(address,bytes32,bytes)"](bob.address, transfer.amount, transfer.data)
    ).to.be.revertedWithCustomError(token, "EnforcedPause");
    const andCall = ownerInput(1n);
    await expect(
      token["confidentialTransferAndCall(address,bytes32,bytes,bytes)"](bob.address, andCall.amount, andCall.data, "0x")
    ).to.be.revertedWithCustomError(token, "EnforcedPause");
    const asOperator = erc7984Input({ value: 1n, owner: bob.address, ownerAesKey: bobKey, token: tokenAddress });
    await expect(
      token
        .connect(bob)
        ["confidentialTransferFrom(address,address,bytes32,bytes)"](owner.address, bob.address, asOperator.amount, asOperator.data)
    ).to.be.revertedWithCustomError(token, "EnforcedPause");
    const unwrap = ownerInput(1n);
    await expect(
      token["unwrap(address,address,bytes32,bytes)"](owner.address, owner.address, unwrap.amount, unwrap.data)
    ).to.be.revertedWithCustomError(token, "EnforcedPause");

    await expect(token.unpause()).to.emit(token, "Unpaused").withArgs(owner.address);
    expect(await ownerBalance(), "nothing moved while paused").to.equal(1000n);
    await send(token.wrap(owner.address, 1n));
    expect(await ownerBalance()).to.equal(1001n);
    await send(token.setOperator(bob.address, 0n));
  });

  it("a zero pauser disables pausing", async function () {
    await expect(token.setPauser(ZeroAddress)).to.emit(token, "PauserUpdated").withArgs(ZeroAddress);
    await expect(token.connect(bob).pause())
      .to.be.revertedWithCustomError(token, "ERC7984PausableUnauthorizedPauser")
      .withArgs(bob.address);
    await send(token.setPauser(bob.address));
  });

  it("a confidentialTransferAndCall refund still reaches the sender if the receiver pauses", async function () {
    const receiver: any = await hre.ethers.deployContract("ERC7984ReceiverMock", [], owner);
    await receiver.waitForDeployment();
    const receiverAddress = await receiver.getAddress();
    await send(receiver.setMode(RECEIVER_CALL_THEN_REJECT));
    await send(receiver.setSink(tokenAddress));
    await send(receiver.setCallData(token.interface.encodeFunctionData("pause")));
    await send(token.setPauser(receiverAddress));

    const before = await ownerBalance();
    const { amount, data } = ownerInput(5n);
    const receipt = await send(
      token["confidentialTransferAndCall(address,bytes32,bytes,bytes)"](receiverAddress, amount, data, "0x")
    );
    const transfers = findEventsInReceipt(receipt, token, "ConfidentialTransfer");
    expect(transfers.map((e: any) => [e.args[0], e.args[1]])).to.deep.equal([
      [owner.address, receiverAddress],
      [receiverAddress, owner.address],
    ]);
    expect(await token.paused(), "paused by the receiver").to.equal(true);
    expect(await ownerBalance(), "refunded").to.equal(before);

    await send(token.unpause());
    await send(token.setPauser(bob.address));
  });

  it("parks an unwrap whose callback lands while paused; it is paid only after unpausing", async function () {
    const holder: any = await hre.ethers.deployContract("UnwrapThenCallMock", [], owner);
    await holder.waitForDeployment();
    const holderAddress = await holder.getAddress();
    await send(token.setPauser(holderAddress));
    await send(token.wrap(holderAddress, 300n));
    const recipient = Wallet.createRandom().address;

    // One transaction: request the unwrap, then pause. The callback can only land after the pause.
    const fromBlock = await hre.ethers.provider.getBlockNumber();
    const receipt = await send(
      holder.unwrapAllThenCall(tokenAddress, recipient, tokenAddress, token.interface.encodeFunctionData("pause"))
    );
    const requestId: string = findEventsInReceipt(receipt, token, "UnwrapRequested")[0].args[1];
    expect(await token.paused()).to.equal(true);

    const settled = await waitForUnwrapSettlement(token, requestId, fromBlock, SETTLE_TIMEOUT_MS);
    expect(settled.name, "held, not paid, while paused").to.equal("UnwrapParked");
    expect(settled.amount).to.equal(300n);
    expect(await token.parkedUnwrap(requestId)).to.deep.equal([holderAddress, recipient, 300n]);
    expect(await underlying.balanceOf(recipient)).to.equal(0n);
    await expect(token.claimUnwrapped(requestId))
      .to.be.revertedWithCustomError(token, "ERC7984ERC20WrapperPayoutHeld")
      .withArgs(requestId);

    await send(token.unpause());
    await expect(token.connect(bob).claimUnwrapped(requestId))
      .to.emit(token, "UnwrapClaimed")
      .withArgs(recipient, requestId, 300n);
    expect(await underlying.balanceOf(recipient)).to.equal(300n);
    expect(await token.totalParkedUnwrap()).to.equal(0n);

    await send(token.setPauser(bob.address));
  });

  describe("combined with the denylist", function () {
    let combined: any;
    let combinedAddress: string;

    before(async function () {
      combined = await hre.ethers.deployContract(
        "ERC7984ERC20WrapperDenylistPausableMock",
        [await underlying.getAddress(), owner.address],
        owner
      );
      await combined.waitForDeployment();
      combinedAddress = await combined.getAddress();
      await send(underlying.approve(combinedAddress, hre.ethers.MaxUint256));
      await send(combined.wrap(owner.address, 100n));
    });

    function combinedTransferTo(to: string) {
      const { amount, data } = erc7984Input({ value: 1n, owner: owner.address, ownerAesKey: ownerKey, token: combinedAddress });
      return combined["confidentialTransfer(address,bytes32,bytes)"](to, amount, data);
    }

    it("runs both mixins' checks", async function () {
      expect(await combined.decimals()).to.equal(await underlying.decimals());
      expect(await combined.supportsInterface("0x4958f2a4"), "ERC-7984").to.equal(true);
      expect(await combined.supportsInterface("0x88a7ca5c"), "IERC1363Receiver").to.equal(true);
      await send(combined.pause());
      await expect(combinedTransferTo(bob.address)).to.be.revertedWithCustomError(combined, "EnforcedPause");
      await send(combined.unpause());

      await send(combined.blockUser(bob.address));
      await expect(combinedTransferTo(bob.address))
        .to.be.revertedWithCustomError(combined, "ERC7984DenylistBlockedAccount")
        .withArgs(bob.address);
      await expect(combined.setOperator(bob.address, BigInt(Math.floor(Date.now() / 1000) + 3600)))
        .to.be.revertedWithCustomError(combined, "ERC7984DenylistBlockedAccount")
        .withArgs(bob.address);
      await expect(combined.wrap(bob.address, 1n))
        .to.be.revertedWithCustomError(combined, "ERC7984DenylistBlockedAccount")
        .withArgs(bob.address);
      // onTransferReceived: an ERC-1363 wrap by the blocked sender to a clean recipient. The mint to the owner is
      // exempt in _update (the underlying is the caller), so only the hook can reject bob.
      await send(underlying.mint(bob.address, 1n));
      await expect(
        underlying.connect(bob)["transferAndCall(address,uint256,bytes)"](combinedAddress, 1n, owner.address)
      )
        .to.be.revertedWithCustomError(combined, "ERC7984DenylistBlockedAccount")
        .withArgs(bob.address);
      // _unwrap: the blocked recipient.
      const toBob = erc7984Input({ value: 1n, owner: owner.address, ownerAesKey: ownerKey, token: combinedAddress });
      await expect(combined["unwrap(address,address,bytes32,bytes)"](owner.address, bob.address, toBob.amount, toBob.data))
        .to.be.revertedWithCustomError(combined, "ERC7984DenylistBlockedAccount")
        .withArgs(bob.address);
      await send(combined.unblockUser(bob.address));
      await send(combinedTransferTo(bob.address));
    });

    it("holds a payout while paused, then while the recipient is blocked, and pays once both are lifted", async function () {
      const holder: any = await hre.ethers.deployContract("UnwrapThenCallMock", [], owner);
      await holder.waitForDeployment();
      const holderAddress = await holder.getAddress();
      await send(combined.setPauser(holderAddress));
      await send(combined.wrap(holderAddress, 40n));
      const recipient = Wallet.createRandom().address;

      const fromBlock = await hre.ethers.provider.getBlockNumber();
      const receipt = await send(
        holder.unwrapAllThenCall(combinedAddress, recipient, combinedAddress, combined.interface.encodeFunctionData("pause"))
      );
      const requestId: string = findEventsInReceipt(receipt, combined, "UnwrapRequested")[0].args[1];
      const settled = await waitForUnwrapSettlement(combined, requestId, fromBlock, SETTLE_TIMEOUT_MS);
      expect(settled.name, "held while paused").to.equal("UnwrapParked");

      // Unpaused, but the denylist now holds it.
      await send(combined.unpause());
      await send(combined.blockUser(recipient));
      await expect(combined.claimUnwrapped(requestId))
        .to.be.revertedWithCustomError(combined, "ERC7984ERC20WrapperPayoutHeld")
        .withArgs(requestId);

      await send(combined.unblockUser(recipient));
      await expect(combined.claimUnwrapped(requestId))
        .to.emit(combined, "UnwrapClaimed")
        .withArgs(recipient, requestId, 40n);
      expect(await underlying.balanceOf(recipient)).to.equal(40n);
    });
  });
});
