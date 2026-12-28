/**
 * ERC7984ERC20WrapperDenylist (contracts/token/ERC7984/extensions/ERC7984ERC20WrapperDenylist.sol) through
 * ERC7984ERC20WrapperDenylistMock: the wrapper's own list and the underlying's blacklist, the checks on each path,
 * and payouts held for a blocked holder or recipient. Needs the Soda MPC precompiles and the MPC network's
 * decryption callbacks:
 *
 *   npx hardhat test test/ERC7984ERC20WrapperDenylist.test.ts --network sepolia-arbitrum
 */
import { expect } from "chai";
import hre from "hardhat";
import { HDNodeWallet, Wallet, ZeroAddress, id } from "ethers";
import dotenv from "dotenv";

import { decryptValueViaProxy, getUserKeyViaProxy, defaultProxyUrl } from "./helpers/bubbleCryptoTransport";
import { erc7984Input, waitForUnwrapSettlement } from "./helpers/erc7984";
import { DELAY_BALANCE_SYNC_MS, delay, findEventsInReceipt } from "./helpers/testHelpers";

dotenv.config();

const PROXY_URL = process.env.PROXY_URL || defaultProxyUrl(hre.network.config.chainId ?? 0);
const IS_BLACKLISTED = id("isBlacklisted(address)").slice(0, 10); // USDC-style getter, 0xfe575a87
const NO_SELECTOR = "0x00000000";
const MISSING_GETTER = "0x12345678"; // no such function on the underlying: the query reverts
const NOT_A_BOOL_GETTER = id("decimals()").slice(0, 10); // returns 18: not a bool
const WRONG_LENGTH_GETTER = id("name()").slice(0, 10); // returns a string: more than one word
/** BlacklistERC20Mock.GetterMode */
const GetterMode = { Normal: 0, Revert: 1, NotABool: 2, WrongLength: 3 };
/** ERC7984ReceiverMock.Mode.CallThenReject */
const RECEIVER_CALL_THEN_REJECT = 7;
const SETTLE_TIMEOUT_MS = 180_000;

describe("ERC7984ERC20WrapperDenylist", function () {
  this.timeout(2_400_000);

  let owner: any;
  let bob: any;
  let carol: HDNodeWallet;
  /** On the wrapper's list from deployment. */
  let dave: HDNodeWallet;
  let ownerKey: Buffer;
  let bobKey: Buffer;
  let underlying: any;
  let token: any;
  let tokenAddress: string;
  let underlyingAddress: string;
  let deployedAt: number;

  before(async function () {
    const network = await hre.ethers.provider.getNetwork();
    if (network.chainId === 31337n || !process.env.MNEMONIC) {
      this.skip();
    }
    const signers = await hre.ethers.getSigners();
    owner = signers[0];
    bob = signers[1] ?? Wallet.createRandom().connect(hre.ethers.provider);
    carol = Wallet.createRandom().connect(hre.ethers.provider);
    dave = Wallet.createRandom().connect(hre.ethers.provider);
    if ((await hre.ethers.provider.getBalance(bob.address)) < hre.ethers.parseEther("0.0005")) {
      await (await owner.sendTransaction({ to: bob.address, value: hre.ethers.parseEther("0.003") })).wait();
    }
    ownerKey = await getUserKeyViaProxy(owner, PROXY_URL);
    bobKey = await getUserKeyViaProxy(bob, PROXY_URL);

    underlying = await hre.ethers.deployContract("BlacklistERC20Mock", ["Blacklisted USD", "BUSD"], owner);
    await underlying.waitForDeployment();
    underlyingAddress = await underlying.getAddress();
    token = await hre.ethers.deployContract(
      "ERC7984ERC20WrapperDenylistMock",
      [underlyingAddress, "Confidential BUSD", "cBUSD", [dave.address], IS_BLACKLISTED],
      owner
    );
    const deployReceipt = await token.deploymentTransaction()!.wait();
    deployedAt = (await hre.ethers.provider.getBlock(deployReceipt!.blockNumber))!.timestamp;
    tokenAddress = await token.getAddress();

    for (const account of [owner, bob]) {
      await (await underlying.mint(account.address, 10_000n)).wait();
      await (await underlying.connect(account).approve(tokenAddress, hre.ethers.MaxUint256)).wait();
    }
    await (await token.wrap(owner.address, 1000n)).wait();
    await (await token.wrap(bob.address, 100n)).wait();
  });

  async function send(txPromise: Promise<any>) {
    return (await txPromise).wait();
  }

  function transferTo(to: string, value = 1n) {
    const { amount, data } = erc7984Input({ value, owner: owner.address, ownerAesKey: ownerKey, token: tokenAddress });
    return token["confidentialTransfer(address,bytes32,bytes)"](to, amount, data);
  }

  function bobInput(value = 1n) {
    return erc7984Input({ value, owner: bob.address, ownerAesKey: bobKey, token: tokenAddress });
  }

  it("starts with the initial list and the underlying check on", async function () {
    expect(await token.getUnderlyingDenyListSelector()).to.equal(IS_BLACKLISTED);
    expect(await token.isBlockedOnWrapper(dave.address)).to.equal(true);
    expect(await token.blockedSince(dave.address)).to.equal(BigInt(deployedAt));
    expect(await token.isBlocked(bob.address)).to.equal(false);
    expect(await token.isBlocked(ZeroAddress), "zero address is exempt").to.equal(false);
  });

  it("rejects blocking the zero address", async function () {
    await expect(token.blockUser(ZeroAddress))
      .to.be.revertedWithCustomError(token, "ERC7984DenylistInvalidUser")
      .withArgs(ZeroAddress);
  });

  describe("the wrapper's own list", function () {
    let blockedAt: number;

    before(async function () {
      expect(await token.blockedSince(bob.address)).to.equal(0n);
      const tx = await token.blockUser(bob.address);
      await expect(tx).to.emit(token, "UserBlocked").withArgs(bob.address);
      blockedAt = (await hre.ethers.provider.getBlock((await tx.wait()).blockNumber))!.timestamp;
    });

    it("reports the block and when it started", async function () {
      expect(await token.blockedSince(bob.address)).to.equal(BigInt(blockedAt));
      expect(await token.isBlockedOnWrapper(bob.address)).to.equal(true);
      expect(await token.isBlockedOnUnderlying(bob.address)).to.equal(false);
      expect(await token.isBlocked(bob.address)).to.equal(true);
      await expect(token.blockUser(bob.address))
        .to.be.revertedWithCustomError(token, "ERC7984DenylistAlreadyBlocked")
        .withArgs(bob.address);
    });

    it("a blocked account cannot receive transfers or wraps", async function () {
      await expect(transferTo(bob.address))
        .to.be.revertedWithCustomError(token, "ERC7984DenylistBlockedAccount")
        .withArgs(bob.address);
      await expect(token.wrap(bob.address, 1n))
        .to.be.revertedWithCustomError(token, "ERC7984DenylistBlockedAccount")
        .withArgs(bob.address);
    });

    it("a blocked account cannot wrap for others (depositor)", async function () {
      await expect(token.connect(bob).wrap(owner.address, 1n))
        .to.be.revertedWithCustomError(token, "ERC7984DenylistBlockedAccount")
        .withArgs(bob.address);
    });

    it("a blocked holder cannot send or unwrap", async function () {
      const transfer = bobInput();
      await expect(
        token.connect(bob)["confidentialTransfer(address,bytes32,bytes)"](owner.address, transfer.amount, transfer.data)
      )
        .to.be.revertedWithCustomError(token, "ERC7984DenylistBlockedAccount")
        .withArgs(bob.address);
      const unwrap = bobInput();
      await expect(
        token.connect(bob)["unwrap(address,address,bytes32,bytes)"](bob.address, owner.address, unwrap.amount, unwrap.data)
      )
        .to.be.revertedWithCustomError(token, "ERC7984DenylistBlockedAccount")
        .withArgs(bob.address);
    });

    it("operators: a blocked account cannot grant or be granted, and can still revoke", async function () {
      const until = BigInt(Math.floor(Date.now() / 1000) + 3600);
      await expect(token.setOperator(bob.address, until))
        .to.be.revertedWithCustomError(token, "ERC7984DenylistBlockedAccount")
        .withArgs(bob.address);
      await expect(token.connect(bob).setOperator(owner.address, until))
        .to.be.revertedWithCustomError(token, "ERC7984DenylistBlockedAccount")
        .withArgs(bob.address);
      await expect(token.connect(bob).setOperator(owner.address, 0n))
        .to.emit(token, "OperatorSet")
        .withArgs(bob.address, owner.address, 0n);
    });

    it("an operator granted before the block cannot move anything while either side is blocked", async function () {
      // Grant both ways while bob is clean, then block bob again.
      const until = BigInt(Math.floor(Date.now() / 1000) + 3600);
      await send(token.unblockUser(bob.address));
      await send(token.setOperator(bob.address, until));
      await send(token.connect(bob).setOperator(owner.address, until));
      await send(token.blockUser(bob.address));

      // The blocked operator moves the clean holder's tokens.
      const asBob = bobInput();
      await expect(
        token
          .connect(bob)
          ["confidentialTransferFrom(address,address,bytes32,bytes)"](owner.address, owner.address, asBob.amount, asBob.data)
      )
        .to.be.revertedWithCustomError(token, "ERC7984DenylistBlockedAccount")
        .withArgs(bob.address);
      // The clean operator moves the blocked holder's tokens.
      const asOwner = erc7984Input({ value: 1n, owner: owner.address, ownerAesKey: ownerKey, token: tokenAddress });
      await expect(
        token["confidentialTransferFrom(address,address,bytes32,bytes)"](bob.address, owner.address, asOwner.amount, asOwner.data)
      )
        .to.be.revertedWithCustomError(token, "ERC7984DenylistBlockedAccount")
        .withArgs(bob.address);

      await send(token.setOperator(bob.address, 0n));
      await send(token.connect(bob).setOperator(owner.address, 0n));
    });

    it("nobody can unwrap to a blocked recipient", async function () {
      const { amount, data } = erc7984Input({ value: 1n, owner: owner.address, ownerAesKey: ownerKey, token: tokenAddress });
      await expect(token["unwrap(address,address,bytes32,bytes)"](owner.address, bob.address, amount, data))
        .to.be.revertedWithCustomError(token, "ERC7984DenylistBlockedAccount")
        .withArgs(bob.address);
    });

    it("a blocked sender or operator cannot wrap through ERC-1363 transferAndCall", async function () {
      const token1363: any = await hre.ethers.deployContract("ERC1363Mock", ["Callable", "CALL"], owner);
      await token1363.waitForDeployment();
      const w1363: any = await hre.ethers.deployContract(
        "ERC7984ERC20WrapperDenylistMock",
        [await token1363.getAddress(), "Confidential CALL", "cCALL", [bob.address], NO_SELECTOR],
        owner
      );
      await w1363.waitForDeployment();
      const w1363Address = await w1363.getAddress();
      await send(token1363.mint(owner.address, 10n));
      await send(token1363.mint(bob.address, 10n));

      // The blocked account sends its own tokens.
      await expect(token1363.connect(bob)["transferAndCall(address,uint256)"](w1363Address, 1n))
        .to.be.revertedWithCustomError(w1363, "ERC7984DenylistBlockedAccount")
        .withArgs(bob.address);
      // The blocked account moves a clean holder's tokens as its ERC-20 spender.
      await send(token1363.approve(bob.address, 1n));
      await expect(
        token1363.connect(bob)["transferFromAndCall(address,address,uint256)"](owner.address, w1363Address, 1n)
      )
        .to.be.revertedWithCustomError(w1363, "ERC7984DenylistBlockedAccount")
        .withArgs(bob.address);
      // A clean holder still wraps.
      await send(token1363["transferAndCall(address,uint256)"](w1363Address, 1n));
      expect(await token1363.balanceOf(w1363Address)).to.equal(1n);
    });

    it("unblocking restores the account", async function () {
      await expect(token.unblockUser(bob.address)).to.emit(token, "UserUnblocked").withArgs(bob.address);
      await expect(token.unblockUser(bob.address))
        .to.be.revertedWithCustomError(token, "ERC7984DenylistNotBlocked")
        .withArgs(bob.address);
      expect(await token.isBlocked(bob.address)).to.equal(false);
      expect(await token.blockedSince(bob.address), "cleared").to.equal(0n);
      await send(transferTo(bob.address));
      await send(token.connect(bob).wrap(bob.address, 1n));
    });
  });

  describe("the underlying's blacklist", function () {
    before(async function () {
      await send(underlying.setBlacklisted(carol.address, true));
    });

    after(async function () {
      await send(underlying.setBlacklisted(carol.address, false));
    });

    it("blocks accounts the underlying blacklists", async function () {
      expect(await token.isBlockedOnUnderlying(carol.address)).to.equal(true);
      expect(await token.isBlockedOnWrapper(carol.address)).to.equal(false);
      expect(await token.blockedSince(carol.address), "no recovery clock").to.equal(0n);
      expect(await token.isBlocked(carol.address)).to.equal(true);
      await expect(transferTo(carol.address))
        .to.be.revertedWithCustomError(token, "ERC7984DenylistBlockedOnUnderlying")
        .withArgs(carol.address);
    });

    it("the check can be switched off and on", async function () {
      await expect(token.setUnderlyingDenyListSelector(IS_BLACKLISTED))
        .to.be.revertedWithCustomError(token, "ERC7984DenylistSelectorAlreadySet")
        .withArgs(IS_BLACKLISTED);

      await expect(token.setUnderlyingDenyListSelector(NO_SELECTOR))
        .to.emit(token, "UnderlyingDenyListSelectorUpdated")
        .withArgs(NO_SELECTOR);
      expect(await token.isBlocked(carol.address)).to.equal(false);
      await send(transferTo(carol.address));

      await send(token.setUnderlyingDenyListSelector(IS_BLACKLISTED));
      expect(await token.isBlocked(carol.address)).to.equal(true);
    });

    it("ERC-1363 wraps: the underlying blacklisting itself does not block them, a blocked recipient does", async function () {
      // USDC-style tokens blacklist their own address. On an ERC-1363 wrap the underlying is the caller.
      await send(underlying.setBlacklisted(underlyingAddress, true));
      const before = await underlying.balanceOf(tokenAddress);
      await send(underlying["transferAndCall(address,uint256)"](tokenAddress, 5n));
      expect(await underlying.balanceOf(tokenAddress)).to.equal(before + 5n);
      await send(underlying.setBlacklisted(underlyingAddress, false));

      await expect(underlying["transferAndCall(address,uint256,bytes)"](tokenAddress, 1n, carol.address))
        .to.be.revertedWithCustomError(token, "ERC7984DenylistBlockedOnUnderlying")
        .withArgs(carol.address);
    });

    it("rejects a selector that fails or does not answer one bool", async function () {
      await expect(token.setUnderlyingDenyListSelector(MISSING_GETTER)).to.be.revertedWithCustomError(
        token,
        "ERC7984DenylistUnderlyingQueryFailed"
      );
      await expect(token.setUnderlyingDenyListSelector(NOT_A_BOOL_GETTER)).to.be.revertedWithCustomError(
        token,
        "ERC7984DenylistInvalidUnderlyingResponse"
      );
      await expect(token.setUnderlyingDenyListSelector(WRONG_LENGTH_GETTER)).to.be.revertedWithCustomError(
        token,
        "ERC7984DenylistInvalidUnderlyingResponse"
      );
      expect(await token.getUnderlyingDenyListSelector()).to.equal(IS_BLACKLISTED);
    });

    it("a getter that breaks later stops balance changes until it is fixed", async function () {
      await send(underlying.setGetterMode(GetterMode.Revert));
      await expect(transferTo(bob.address)).to.be.revertedWithCustomError(token, "ERC7984DenylistUnderlyingQueryFailed");
      await expect(token.isBlocked(bob.address)).to.be.revertedWithCustomError(
        token,
        "ERC7984DenylistUnderlyingQueryFailed"
      );
      await expect(token.isBlockedOnUnderlying(bob.address)).to.be.revertedWithCustomError(
        token,
        "ERC7984DenylistUnderlyingQueryFailed"
      );
      // An account on the wrapper's own list is reported blocked without asking the underlying.
      expect(await token.isBlocked(dave.address)).to.equal(true);

      for (const mode of [GetterMode.NotABool, GetterMode.WrongLength]) {
        await send(underlying.setGetterMode(mode));
        await expect(transferTo(bob.address), `mode ${mode}`).to.be.revertedWithCustomError(
          token,
          "ERC7984DenylistInvalidUnderlyingResponse"
        );
        await expect(token.isBlockedOnUnderlying(bob.address), `mode ${mode}`).to.be.revertedWithCustomError(
          token,
          "ERC7984DenylistInvalidUnderlyingResponse"
        );
        expect(await token.isBlocked(dave.address), `mode ${mode}`).to.equal(true);
      }

      await send(underlying.setGetterMode(GetterMode.Normal));
      await send(transferTo(bob.address));
    });
  });

  describe("a list added through _blockStatus", function () {
    after(async function () {
      await send(token.setOnExtraList(carol.address, false));
    });

    it("blocks balance changes and operator grants, and shows in isBlocked", async function () {
      await send(token.setOnExtraList(carol.address, true));
      expect(await token.isBlocked(carol.address)).to.equal(true);
      expect(await token.isBlockedOnWrapper(carol.address)).to.equal(false);
      await expect(transferTo(carol.address))
        .to.be.revertedWithCustomError(token, "ERC7984DenylistBlockedAccount")
        .withArgs(carol.address);
      await expect(token.setOperator(carol.address, BigInt(Math.floor(Date.now() / 1000) + 3600)))
        .to.be.revertedWithCustomError(token, "ERC7984DenylistBlockedAccount")
        .withArgs(carol.address);
    });
  });

  describe("confidentialTransferAndCall refunds", function () {
    it("a refund reaches a sender blocked during the callback; later transfers to it revert", async function () {
      const receiver: any = await hre.ethers.deployContract("ERC7984ReceiverMock", [], owner);
      await receiver.waitForDeployment();
      const receiverAddress = await receiver.getAddress();
      await send(receiver.setMode(RECEIVER_CALL_THEN_REJECT));
      await send(receiver.setSink(tokenAddress));
      await send(receiver.setCallData(token.interface.encodeFunctionData("blockUser", [owner.address])));

      const ownerBalance = async () => {
        await delay(DELAY_BALANCE_SYNC_MS);
        return decryptValueViaProxy(BigInt(await token.confidentialBalanceOf(owner.address)), owner, ownerKey, PROXY_URL);
      };
      const before = await ownerBalance();
      const { amount, data } = erc7984Input({ value: 5n, owner: owner.address, ownerAesKey: ownerKey, token: tokenAddress });
      const receipt = await send(
        token["confidentialTransferAndCall(address,bytes32,bytes,bytes)"](receiverAddress, amount, data, "0x")
      );
      const transfers = findEventsInReceipt(receipt, token, "ConfidentialTransfer");
      expect(transfers.map((e: any) => [e.args[0], e.args[1]])).to.deep.equal([
        [owner.address, receiverAddress],
        [receiverAddress, owner.address],
      ]);
      expect(await token.isBlockedOnWrapper(owner.address), "blocked by the receiver").to.equal(true);
      expect(await ownerBalance(), "refunded").to.equal(before);

      const { amount: bobAmount, data: bobData } = bobInput();
      await expect(
        token.connect(bob)["confidentialTransfer(address,bytes32,bytes)"](owner.address, bobAmount, bobData)
      )
        .to.be.revertedWithCustomError(token, "ERC7984DenylistBlockedAccount")
        .withArgs(owner.address);
      await send(token.unblockUser(owner.address));
    });
  });

  describe("unwrap payout when the check fails before the callback", function () {
    /**
     * In one transaction a fresh holder requests an unwrap of 300 to a fresh recipient, then calls `target` with
     * `data(holder, recipient)`. The mock underlying does not block transfers itself, so only the wrapper's hold can
     * stop the payout. Returns the parked request once the MPC callback lands, after checking it is held.
     */
    async function unwrapThenCall(target: any, data: (holder: string, recipient: string) => string) {
      const recipient = Wallet.createRandom().address;
      const holder: any = await hre.ethers.deployContract("UnwrapThenCallMock", [], owner);
      await holder.waitForDeployment();
      const holderAddress = await holder.getAddress();
      await send(token.wrap(holderAddress, 300n));

      const fromBlock = await hre.ethers.provider.getBlockNumber();
      const receipt = await send(
        holder.unwrapAllThenCall(tokenAddress, recipient, await target.getAddress(), data(holderAddress, recipient))
      );
      const requestId: string = findEventsInReceipt(receipt, token, "UnwrapRequested")[0].args[1];

      // UnwrapFinalized is checked first, so a payout made while blocked fails here.
      const settled = await waitForUnwrapSettlement(token, requestId, fromBlock, SETTLE_TIMEOUT_MS);
      expect(settled.name, "held, not paid, while blocked").to.equal("UnwrapParked");
      expect(settled.to).to.equal(recipient);
      expect(settled.holder).to.equal(holderAddress);
      expect(settled.amount).to.equal(300n);
      expect(await token.parkedUnwrap(requestId)).to.deep.equal([holderAddress, recipient, 300n]);
      expect(await underlying.balanceOf(recipient)).to.equal(0n);
      await expect(token.claimUnwrapped(requestId))
        .to.be.revertedWithCustomError(token, "ERC7984ERC20WrapperPayoutHeld")
        .withArgs(requestId);
      return { requestId, holderAddress, recipient };
    }

    function blacklist(account: string) {
      return underlying.interface.encodeFunctionData("setBlacklisted", [account, true]);
    }

    /** Anyone claims; the payout goes to the recorded recipient only. */
    async function claimPays(requestId: string, recipient: string) {
      await expect(token.connect(bob).claimUnwrapped(requestId))
        .to.emit(token, "UnwrapClaimed")
        .withArgs(recipient, requestId, 300n);
      expect(await underlying.balanceOf(recipient)).to.equal(300n);
      expect(await token.totalParkedUnwrap()).to.equal(0n);
    }

    it("a blacklisted recipient: parked, held, then paid to that recipient once cleared", async function () {
      const { requestId, recipient } = await unwrapThenCall(underlying, (_holder, recipient) => blacklist(recipient));
      await send(underlying.setBlacklisted(recipient, false));
      await claimPays(requestId, recipient);
    });

    it("a blacklisted holder: parked even though the recipient is clean, paid once cleared", async function () {
      const { requestId, holderAddress, recipient } = await unwrapThenCall(underlying, (holder) => blacklist(holder));
      expect(await token.isBlocked(recipient)).to.equal(false);
      await send(underlying.setBlacklisted(holderAddress, false));
      await claimPays(requestId, recipient);
    });

    it("a recipient put on the wrapper's own list: parked, paid once unblocked", async function () {
      const { requestId, recipient } = await unwrapThenCall(token, (_holder, recipient) =>
        token.interface.encodeFunctionData("blockUser", [recipient])
      );
      await send(token.unblockUser(recipient));
      await claimPays(requestId, recipient);
    });

    it("a recipient put on a list added through _blockStatus: parked, paid once cleared", async function () {
      const { requestId, recipient } = await unwrapThenCall(token, (_holder, recipient) =>
        token.interface.encodeFunctionData("setOnExtraList", [recipient, true])
      );
      await send(token.setOnExtraList(recipient, false));
      await claimPays(requestId, recipient);
    });

    for (const [name, mode] of [
      ["reverts", GetterMode.Revert],
      ["answers a non-bool", GetterMode.NotABool],
    ] as const) {
      it(`a getter that ${name} at settlement parks the payout instead of failing the callback`, async function () {
        const { requestId, recipient } = await unwrapThenCall(underlying, () =>
          underlying.interface.encodeFunctionData("setGetterMode", [mode])
        );
        await send(underlying.setGetterMode(GetterMode.Normal));
        await claimPays(requestId, recipient);
      });
    }
  });
});
