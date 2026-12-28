/**
 * ERC7984ERC20WrapperRecovery (contracts/token/ERC7984/extensions/ERC7984ERC20WrapperRecovery.sol) through
 * ERC7984ERC20WrapperRecoveryMock: the delay after blocking, which accounts qualify, destination checks, the
 * confidential balance, and parked unwrap payouts. The token is deployed with a short recovery delay so the tests
 * can wait it out. Needs the Soda MPC precompiles and the MPC network's decryption callbacks:
 *
 *   npx hardhat test test/ERC7984ERC20WrapperRecovery.test.ts --network sepolia-arbitrum
 */
import { expect } from "chai";
import hre from "hardhat";
import { HDNodeWallet, Wallet, ZeroAddress, ZeroHash, id } from "ethers";
import { anyValue } from "@nomicfoundation/hardhat-chai-matchers/withArgs";
import dotenv from "dotenv";

import { decryptValueViaProxy, getUserKeyViaProxy, defaultProxyUrl } from "./helpers/bubbleCryptoTransport";
import { erc7984Input, waitForUnwrapSettlement } from "./helpers/erc7984";
import { DELAY_BALANCE_SYNC_MS, delay, findEventsInReceipt } from "./helpers/testHelpers";

dotenv.config();

const PROXY_URL = process.env.PROXY_URL || defaultProxyUrl(hre.network.config.chainId ?? 0);
const IS_BLACKLISTED = id("isBlacklisted(address)").slice(0, 10);
const RECOVERY_DELAY = 30n; // seconds; the default minimum is 7 days, the mock lowers it to 0
const MAX_RECOVERY_DELAY = 365n * 24n * 3600n;
const SETTLE_TIMEOUT_MS = 180_000;

describe("ERC7984ERC20WrapperRecovery", function () {
  this.timeout(2_400_000);

  let owner: any;
  let bob: any; // wraps funds, then gets blocked
  let carol: HDNodeWallet;
  let ownerKey: Buffer;
  let bobKey: Buffer;
  let underlying: any;
  let token: any;
  let tokenAddress: string;
  let deployedAt: bigint;
  /** Blocked on the wrapper with no balance ever written; also a wrapper-blocked destination. */
  const dave = Wallet.createRandom();

  before(async function () {
    const network = await hre.ethers.provider.getNetwork();
    if (network.chainId === 31337n || !process.env.MNEMONIC) {
      this.skip();
    }
    const signers = await hre.ethers.getSigners();
    owner = signers[0];
    bob = signers[1] ?? Wallet.createRandom().connect(hre.ethers.provider);
    carol = Wallet.createRandom().connect(hre.ethers.provider);
    if ((await hre.ethers.provider.getBalance(bob.address)) < hre.ethers.parseEther("0.0005")) {
      await (await owner.sendTransaction({ to: bob.address, value: hre.ethers.parseEther("0.003") })).wait();
    }
    ownerKey = await getUserKeyViaProxy(owner, PROXY_URL);
    bobKey = await getUserKeyViaProxy(bob, PROXY_URL);

    underlying = await hre.ethers.deployContract("BlacklistERC20Mock", ["Blacklisted USD", "BUSD"], owner);
    await underlying.waitForDeployment();
    token = await hre.ethers.deployContract(
      "ERC7984ERC20WrapperRecoveryMock",
      [await underlying.getAddress(), "Confidential BUSD", "cBUSD", IS_BLACKLISTED, RECOVERY_DELAY],
      owner
    );
    const deployReceipt = await token.deploymentTransaction()!.wait();
    expect(findEventsInReceipt(deployReceipt, token, "RecoveryInitialized").map((e: any) => e.args[0])).to.deep.equal([
      RECOVERY_DELAY,
    ]);
    deployedAt = BigInt((await hre.ethers.provider.getBlock(deployReceipt!.blockNumber))!.timestamp);
    tokenAddress = await token.getAddress();

    for (const account of [owner, bob]) {
      await (await underlying.mint(account.address, 10_000n)).wait();
      await (await underlying.connect(account).approve(tokenAddress, hre.ethers.MaxUint256)).wait();
    }
    await (await token.wrap(owner.address, 1000n)).wait();
    await (await token.connect(bob).wrap(bob.address, 400n)).wait();
  });

  async function send(txPromise: Promise<any>) {
    return (await txPromise).wait();
  }

  async function balanceOf(signer: any, key: Buffer): Promise<bigint> {
    await delay(DELAY_BALANCE_SYNC_MS);
    const handle = BigInt(await token.confidentialBalanceOf(signer.address));
    return handle === 0n ? 0n : decryptValueViaProxy(handle, signer, key, PROXY_URL);
  }

  /** Blocks `account` on the wrapper and returns the block timestamp it was recorded with. */
  async function block(account: string): Promise<bigint> {
    const receipt = await send(token.blockUser(account));
    const since: bigint = await token.blockedSince(account);
    expect(since).to.equal(BigInt((await hre.ethers.provider.getBlock(receipt.blockNumber))!.timestamp));
    return since;
  }

  /** Waits until the chain's latest block is past the recovery time of `account`. */
  async function waitUntilRecoverable(account: string) {
    const at: bigint = await token.recoverableAt(account);
    expect(at, "account is blocked").to.not.equal(0n);
    while (BigInt((await hre.ethers.provider.getBlock("latest"))!.timestamp) <= at) {
      await delay(2000);
    }
    expect(await token.isRecoverable(account)).to.equal(true);
  }

  it("is configured with the delay given at initialization", async function () {
    expect(await token.recoveryDelay()).to.equal(RECOVERY_DELAY);
    expect(await token.recoveryStart()).to.equal(deployedAt);
    expect(await token.MAX_RECOVERY_DELAY()).to.equal(MAX_RECOVERY_DELAY);
    expect(await token.recoverableAt(bob.address), "not blocked").to.equal(0n);
    expect(await token.isRecoverable(bob.address)).to.equal(false);
    await expect(token.recoverBlockedFunds(bob.address, owner.address))
      .to.be.revertedWithCustomError(token, "ERC7984RecoveryNotBlocked")
      .withArgs(bob.address);
  });

  describe("added later, as by an upgrade", function () {
    let late: any;

    before(async function () {
      // Delay 0: the mock starts without recovery, like a live token that adds it later.
      late = await hre.ethers.deployContract(
        "ERC7984ERC20WrapperRecoveryMock",
        [await underlying.getAddress(), "Late", "cLATE", IS_BLACKLISTED, 0n],
        owner
      );
      await late.waitForDeployment();
    });

    it("is off until initialized", async function () {
      await send(late.blockUser(bob.address));
      expect(await late.recoveryDelay()).to.equal(0n);
      expect(await late.recoverableAt(bob.address)).to.equal(0n);
      expect(await late.isRecoverable(bob.address)).to.equal(false);
      await expect(late.recoverBlockedFunds(bob.address, owner.address)).to.be.revertedWithCustomError(
        late,
        "ERC7984RecoveryNotConfigured"
      );
      await expect(late.recoverParkedUnwrap(ZeroHash, owner.address)).to.be.revertedWithCustomError(
        late,
        "ERC7984RecoveryNotConfigured"
      );
    });

    it("rejects a delay outside the bounds, and zero even with a zero minimum", async function () {
      for (const bad of [0n, MAX_RECOVERY_DELAY + 1n]) {
        await expect(late.initializeRecovery(bad))
          .to.be.revertedWithCustomError(late, "ERC7984RecoveryInvalidDelay")
          .withArgs(bad, 0n, MAX_RECOVERY_DELAY);
      }
    });

    it("keeps the default minimum of 7 days unless a token overrides it", async function () {
      const SEVEN_DAYS = 7n * 24n * 3600n;
      const defaults: any = await hre.ethers.deployContract(
        "ERC7984ERC20WrapperRecoveryDefaultsMock",
        [await underlying.getAddress()],
        owner
      );
      await defaults.waitForDeployment();
      await expect(defaults.initializeRecovery(SEVEN_DAYS - 1n))
        .to.be.revertedWithCustomError(defaults, "ERC7984RecoveryInvalidDelay")
        .withArgs(SEVEN_DAYS - 1n, SEVEN_DAYS, MAX_RECOVERY_DELAY);
      await send(defaults.initializeRecovery(SEVEN_DAYS));
      expect(await defaults.recoveryDelay()).to.equal(SEVEN_DAYS);
    });

    it("gives an account blocked before initialization the full delay from then", async function () {
      const since: bigint = await late.blockedSince(bob.address);
      while (BigInt((await hre.ethers.provider.getBlock("latest"))!.timestamp) <= since) await delay(1000);
      const receipt = await send(late.initializeRecovery(RECOVERY_DELAY));
      expect(findEventsInReceipt(receipt, late, "RecoveryInitialized").map((e: any) => e.args[0])).to.deep.equal([
        RECOVERY_DELAY,
      ]);
      const start = BigInt((await hre.ethers.provider.getBlock(receipt.blockNumber))!.timestamp);
      expect(await late.recoveryStart()).to.equal(start);
      expect(start).to.be.greaterThan(since);
      expect(await late.recoverableAt(bob.address)).to.equal(start + RECOVERY_DELAY);
      await expect(late.recoverBlockedFunds(bob.address, owner.address))
        .to.be.revertedWithCustomError(late, "ERC7984RecoveryTooEarly")
        .withArgs(bob.address, start + RECOVERY_DELAY);
      await send(late.unblockUser(bob.address));
    });
  });

  it("an account only on the underlying's blacklist is frozen but never recoverable", async function () {
    await send(underlying.setBlacklisted(carol.address, true));
    expect(await token.isBlocked(carol.address)).to.equal(true);
    expect(await token.recoverableAt(carol.address)).to.equal(0n);
    await expect(token.recoverBlockedFunds(carol.address, owner.address))
      .to.be.revertedWithCustomError(token, "ERC7984RecoveryNotBlocked")
      .withArgs(carol.address);
    // Stays blacklisted on the underlying: used as a blocked destination below.
  });

  it("unblocking resets the clock", async function () {
    const since = await block(bob.address);
    expect(await token.recoverableAt(bob.address)).to.equal(since + RECOVERY_DELAY);
    await send(token.unblockUser(bob.address));
    expect(await token.recoverableAt(bob.address)).to.equal(0n);
  });

  describe("a blocked account's balance", function () {
    let since: bigint;

    before(async function () {
      since = await block(bob.address);
      await block(dave.address);
    });

    it("cannot be recovered before the delay", async function () {
      await expect(token.recoverBlockedFunds(bob.address, owner.address))
        .to.be.revertedWithCustomError(token, "ERC7984RecoveryTooEarly")
        .withArgs(bob.address, since + RECOVERY_DELAY);
    });

    it("cannot go to zero, this token, back to the blocked account, or to a blocked destination", async function () {
      await waitUntilRecoverable(bob.address);
      await expect(token.recoverBlockedFunds(bob.address, ZeroAddress))
        .to.be.revertedWithCustomError(token, "ERC7984RecoveryInvalidDestination")
        .withArgs(ZeroAddress);
      await expect(token.recoverBlockedFunds(bob.address, bob.address))
        .to.be.revertedWithCustomError(token, "ERC7984RecoveryInvalidDestination")
        .withArgs(bob.address);
      await expect(token.recoverBlockedFunds(bob.address, tokenAddress))
        .to.be.revertedWithCustomError(token, "ERC7984RecoveryInvalidDestination")
        .withArgs(tokenAddress);
      await expect(token.recoverBlockedFunds(bob.address, carol.address))
        .to.be.revertedWithCustomError(token, "ERC7984DenylistBlockedOnUnderlying")
        .withArgs(carol.address);
    });

    it("moves wholly to the destination after the delay, and the account stays blocked", async function () {
      const ownerBefore = await balanceOf(owner, ownerKey);
      expect(await balanceOf(bob, bobKey)).to.equal(400n);

      await expect(token.recoverBlockedFunds(bob.address, owner.address))
        .to.emit(token, "BlockedFundsRecovered")
        .withArgs(bob.address, owner.address, anyValue);

      expect(await balanceOf(owner, ownerKey)).to.equal(ownerBefore + 400n);
      expect(await balanceOf(bob, bobKey)).to.equal(0n);
      expect(await token.isBlocked(bob.address)).to.equal(true);
      // Still frozen: it cannot send what it receives later either.
      const { amount, data } = erc7984Input({ value: 1n, owner: bob.address, ownerAesKey: bobKey, token: tokenAddress });
      await expect(
        token.connect(bob)["confidentialTransfer(address,bytes32,bytes)"](owner.address, amount, data)
      )
        .to.be.revertedWithCustomError(token, "ERC7984DenylistBlockedAccount")
        .withArgs(bob.address);
    });

    it("an account that never held anything moves zero", async function () {
      await waitUntilRecoverable(dave.address);
      const ownerBefore = await balanceOf(owner, ownerKey);
      await expect(token.recoverBlockedFunds(dave.address, owner.address))
        .to.emit(token, "BlockedFundsRecovered")
        .withArgs(dave.address, owner.address, anyValue);
      expect(await balanceOf(owner, ownerKey)).to.equal(ownerBefore);
    });
  });

  /**
   * In one transaction a fresh holder requests an unwrap of 300 to a fresh recipient, then calls `target` with
   * `data(holder, recipient)`, so the payout parks. Returns once the MPC callback has parked it.
   */
  async function parkUnwrap(target: any, data: (holder: string, recipient: string) => string) {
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

    const settled = await waitForUnwrapSettlement(token, requestId, fromBlock, SETTLE_TIMEOUT_MS);
    expect(settled.name, "UnwrapParked").to.equal("UnwrapParked");
    expect(await token.parkedUnwrap(requestId)).to.deep.equal([holderAddress, recipient, 300n]);
    return { requestId, holderAddress, recipient };
  }

  describe("a parked unwrap of a blocked holder", function () {
    let requestId: string;
    let holderAddress: string;
    let recipient: string;

    before(async function () {
      // The underlying blacklists the holder after the request, so the payout parks.
      ({ requestId, holderAddress, recipient } = await parkUnwrap(underlying, (holder) =>
        underlying.interface.encodeFunctionData("setBlacklisted", [holder, true])
      ));
    });

    it("is not recoverable while the holder is only on the underlying's blacklist", async function () {
      await expect(token.recoverParkedUnwrap(requestId, owner.address))
        .to.be.revertedWithCustomError(token, "ERC7984RecoveryParkedUnwrapNotRecoverable")
        .withArgs(requestId);
    });

    it("is not recoverable before the delay once the holder is blocked on the wrapper", async function () {
      await block(holderAddress);
      await expect(token.recoverParkedUnwrap(requestId, owner.address))
        .to.be.revertedWithCustomError(token, "ERC7984RecoveryParkedUnwrapNotRecoverable")
        .withArgs(requestId);
      await expect(token.claimUnwrapped(requestId))
        .to.be.revertedWithCustomError(token, "ERC7984ERC20WrapperPayoutHeld")
        .withArgs(requestId);
    });

    it("is paid to the destination after the delay, and can no longer be claimed", async function () {
      await waitUntilRecoverable(holderAddress);
      for (const to of [ZeroAddress, tokenAddress, holderAddress]) {
        await expect(token.recoverParkedUnwrap(requestId, to))
          .to.be.revertedWithCustomError(token, "ERC7984RecoveryInvalidDestination")
          .withArgs(to);
      }
      await expect(token.recoverParkedUnwrap(requestId, carol.address))
        .to.be.revertedWithCustomError(token, "ERC7984DenylistBlockedOnUnderlying")
        .withArgs(carol.address);

      const before: bigint = await underlying.balanceOf(owner.address);
      await expect(token.recoverParkedUnwrap(requestId, owner.address))
        .to.emit(token, "ParkedUnwrapRecovered")
        .withArgs(requestId, holderAddress, owner.address, 300n);
      expect(await underlying.balanceOf(owner.address)).to.equal(before + 300n);
      expect(await underlying.balanceOf(recipient)).to.equal(0n);
      expect(await token.parkedUnwrap(requestId)).to.deep.equal([ZeroAddress, ZeroAddress, 0n]);
      expect(await token.totalParkedUnwrap()).to.equal(0n);

      await expect(token.claimUnwrapped(requestId))
        .to.be.revertedWithCustomError(token, "ERC7984ERC20WrapperNothingToClaim")
        .withArgs(requestId);
      await expect(token.recoverParkedUnwrap(requestId, owner.address))
        .to.be.revertedWithCustomError(token, "ERC7984RecoveryParkedUnwrapNotRecoverable")
        .withArgs(requestId);
    });
  });

  describe("a parked unwrap of a blocked recipient", function () {
    let requestId: string;
    let holderAddress: string;
    let recipient: string;

    before(async function () {
      // The underlying blacklists the recipient after the request, so the payout parks; the holder stays clean.
      // The wrapper blocks the recipient only once parked, so its clock cannot run out while the callback is pending.
      ({ requestId, holderAddress, recipient } = await parkUnwrap(underlying, (_holder, recipient) =>
        underlying.interface.encodeFunctionData("setBlacklisted", [recipient, true])
      ));
    });

    it("is not recoverable before the recipient's delay", async function () {
      await expect(token.recoverParkedUnwrap(requestId, holderAddress), "only blacklisted on the underlying")
        .to.be.revertedWithCustomError(token, "ERC7984RecoveryParkedUnwrapNotRecoverable")
        .withArgs(requestId);
      await block(recipient);
      expect(await token.isBlocked(holderAddress)).to.equal(false);
      await expect(token.recoverParkedUnwrap(requestId, holderAddress))
        .to.be.revertedWithCustomError(token, "ERC7984RecoveryParkedUnwrapNotRecoverable")
        .withArgs(requestId);
    });

    it("is paid to a valid destination after the delay, which may be the clean holder", async function () {
      await waitUntilRecoverable(recipient);
      await expect(token.recoverParkedUnwrap(requestId, recipient))
        .to.be.revertedWithCustomError(token, "ERC7984RecoveryInvalidDestination")
        .withArgs(recipient);
      // A destination on the wrapper's own list.
      await expect(token.recoverParkedUnwrap(requestId, dave.address))
        .to.be.revertedWithCustomError(token, "ERC7984DenylistBlockedAccount")
        .withArgs(dave.address);

      await expect(token.recoverParkedUnwrap(requestId, holderAddress))
        .to.emit(token, "ParkedUnwrapRecovered")
        .withArgs(requestId, recipient, holderAddress, 300n);
      expect(await underlying.balanceOf(holderAddress)).to.equal(300n);
      expect(await underlying.balanceOf(recipient)).to.equal(0n);
      expect(await token.totalParkedUnwrap()).to.equal(0n);
    });
  });
});
