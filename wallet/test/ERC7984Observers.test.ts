/**
 * ERC7984Observers (contracts/token/ERC7984/extensions/ERC7984Observers.sol) through ERC7984ObserversMock.
 * Observers decrypt through the user interactor on the token's behalf, so this runs on a Bubble network:
 *
 *   npx hardhat test test/ERC7984Observers.test.ts --network sepolia-arbitrum
 */
import { expect } from "chai";
import hre from "hardhat";
import { HDNodeWallet, Wallet, ZeroAddress } from "ethers";
import dotenv from "dotenv";

import {
  decryptValueOnBehalfViaProxy,
  decryptValueViaProxy,
  getUserKeyViaProxy,
  defaultProxyUrl,
} from "./helpers/bubbleCryptoTransport";
import { erc7984Input } from "./helpers/erc7984";
import { DELAY_BALANCE_SYNC_MS, delay, findEventsInReceipt, getGcAclContract } from "./helpers/testHelpers";

dotenv.config();

const PROXY_URL = process.env.PROXY_URL || defaultProxyUrl(hre.network.config.chainId ?? 0);
/** How long to wait for the contracts' `block.number` to advance (the L1 block on Arbitrum, about 12 s). */
const ACL_BLOCK_TIMEOUT_MS = 120_000;

/** Whether a decryption request was refused by the user interactor (`decryptValueViaProxy` throws "HTTP 403: ..."). */
async function refused(decryption: Promise<bigint>): Promise<boolean> {
  try {
    await decryption;
    return false;
  } catch (e: any) {
    if (/^HTTP 403\b/.test(String(e?.message))) return true;
    throw e;
  }
}

describe("ERC7984Observers", function () {
  this.timeout(1_800_000);

  let owner: any;
  let observer: any;
  /** A second observer. It only signs decryption requests, so it needs no gas. */
  let observer2: HDNodeWallet;
  let carol: HDNodeWallet;
  let ownerKey: Buffer;
  let observerKey: Buffer;
  let observer2Key: Buffer;
  let token: any;
  let tokenAddress: string;
  let acl: any;

  /** Balance handle created before any observer exists. */
  let earlyBalance: bigint;
  /** Amount handle of a transfer between two other accounts. */
  let transferred: bigint;
  /** The token's `block.number` right after the last observer change (GCACL allows one per pair per block). */
  let lastAclChange = 0n;

  before(async function () {
    const network = await hre.ethers.provider.getNetwork();
    if (network.chainId === 31337n || !process.env.MNEMONIC) {
      this.skip();
    }

    const signers = await hre.ethers.getSigners();
    owner = signers[0];
    observer = signers[1] ?? Wallet.createRandom().connect(hre.ethers.provider);
    observer2 = Wallet.createRandom().connect(hre.ethers.provider);
    carol = Wallet.createRandom().connect(hre.ethers.provider);
    if ((await hre.ethers.provider.getBalance(observer.address)) < hre.ethers.parseEther("0.0002")) {
      await (await owner.sendTransaction({ to: observer.address, value: hre.ethers.parseEther("0.002") })).wait();
    }
    ownerKey = await getUserKeyViaProxy(owner, PROXY_URL);
    observerKey = await getUserKeyViaProxy(observer, PROXY_URL);
    observer2Key = await getUserKeyViaProxy(observer2, PROXY_URL);
    acl = await getGcAclContract(hre, owner);

    token = await (await hre.ethers.getContractFactory("ERC7984ObserversMock", owner)).deploy("Observed", "cOBS", "");
    await token.waitForDeployment();
    tokenAddress = await token.getAddress();

    // History before any observer: a mint to the owner and a transfer from the owner to carol.
    await (await token.mint(owner.address, 1000n)).wait();
    const { amount, data } = erc7984Input({ value: 100n, owner: owner.address, ownerAesKey: ownerKey, token: tokenAddress });
    const receipt = await (
      await token.connect(owner)["confidentialTransfer(address,bytes32,bytes)"](carol.address, amount, data)
    ).wait();
    transferred = BigInt(findEventsInReceipt(receipt, token, "ConfidentialTransfer")[0].args[2]);
    earlyBalance = BigInt(await token.confidentialBalanceOf(owner.address));
    await delay(DELAY_BALANCE_SYNC_MS);
  });

  function asObserver(handle: bigint) {
    return decryptValueOnBehalfViaProxy(handle, observer, observerKey, tokenAddress, PROXY_URL);
  }

  function asObserver2(handle: bigint) {
    return decryptValueOnBehalfViaProxy(handle, observer2, observer2Key, tokenAddress, PROXY_URL);
  }

  /** Sends an observer change and records the block it landed in. */
  async function aclChange(tx: Promise<any>) {
    const receipt = await (await tx).wait();
    lastAclChange = await token.blockNumber();
    return receipt;
  }

  /** Waits until the token's `block.number` is past the last observer change. */
  async function afterAclBlock() {
    const deadline = Date.now() + ACL_BLOCK_TIMEOUT_MS;
    while ((await token.blockNumber()) <= lastAclChange) {
      if (Date.now() > deadline) throw new Error(`block.number stayed at ${lastAclChange}`);
      await delay(1_000);
    }
  }

  it("without observers nobody can read on the token's behalf", async function () {
    expect(await token.observerCount()).to.equal(0n);
    expect(await acl.isFullViewPermitted(tokenAddress, observer.address)).to.equal(false);
    expect(await acl.isPermittedToView(tokenAddress, observer.address, earlyBalance)).to.equal(false);
    expect(await refused(asObserver(earlyBalance))).to.equal(true);
  });

  it("rejects the zero address and the token itself", async function () {
    await expect(token.addObserver(ZeroAddress))
      .to.be.revertedWithCustomError(token, "ERC7984ObserversInvalidObserver")
      .withArgs(ZeroAddress);
    await expect(token.addObserver(tokenAddress))
      .to.be.revertedWithCustomError(token, "ERC7984ObserversInvalidObserver")
      .withArgs(tokenAddress);
  });

  describe("with an observer", function () {
    before(async function () {
      const receipt = await aclChange(token.addObserver(observer.address));
      expect(findEventsInReceipt(receipt, token, "ObserverAdded").map((e: any) => e.args[0])).to.deep.equal([
        observer.address,
      ]);
      await delay(DELAY_BALANCE_SYNC_MS);
    });

    it("lists the observer and grants it full view access", async function () {
      expect(await token.isObserver(observer.address)).to.equal(true);
      expect(await token.observers()).to.deep.equal([observer.address]);
      expect(await token.observerCount()).to.equal(1n);
      expect(await token.observerAt(0n)).to.equal(observer.address);
      expect(await acl.isFullViewPermitted(tokenAddress, observer.address)).to.equal(true);
      // The exact check the user interactor makes for a request on the token's behalf.
      expect(await acl.isPermittedToView(tokenAddress, observer.address, earlyBalance)).to.equal(true);
    });

    it("rejects adding the same observer twice", async function () {
      await expect(token.addObserver(observer.address))
        .to.be.revertedWithCustomError(token, "ERC7984ObserversAlreadyObserver")
        .withArgs(observer.address);
    });

    it("reads values from before it was added", async function () {
      expect(await asObserver(earlyBalance)).to.equal(900n);
      expect(await asObserver(transferred)).to.equal(100n);
    });

    it("reads any holder's balance and the total supply", async function () {
      expect(await asObserver(BigInt(await token.confidentialBalanceOf(carol.address)))).to.equal(100n);
      expect(await asObserver(BigInt(await token.confidentialTotalSupply()))).to.equal(1000n);
    });

    it("reads values created after it was added", async function () {
      await (await token.mint(carol.address, 50n)).wait();
      await delay(DELAY_BALANCE_SYNC_MS);
      expect(await asObserver(BigInt(await token.confidentialBalanceOf(carol.address)))).to.equal(150n);
      expect(await asObserver(BigInt(await token.confidentialTotalSupply()))).to.equal(1050n);
    });

    it("reads only through the token: not with its own rights, not on behalf of another owner", async function () {
      const carolBalance = BigInt(await token.confidentialBalanceOf(carol.address));
      expect(await refused(decryptValueViaProxy(carolBalance, observer, observerKey, PROXY_URL))).to.equal(true);
      // The owner holds rights on its own balance but never granted the observer view access.
      const ownerBalance = BigInt(await token.confidentialBalanceOf(owner.address));
      expect(
        await refused(decryptValueOnBehalfViaProxy(ownerBalance, observer, observerKey, owner.address, PROXY_URL))
      ).to.equal(true);
    });

    it("gives nothing to a non-observer asking on the token's behalf", async function () {
      const carolBalance = BigInt(await token.confidentialBalanceOf(carol.address));
      expect(
        await refused(decryptValueOnBehalfViaProxy(carolBalance, owner, ownerKey, tokenAddress, PROXY_URL))
      ).to.equal(true);
    });
  });

  describe("two observers and removal", function () {
    before(async function () {
      // A different (token, observer) pair, so no block gap is needed after the first grant.
      await aclChange(token.addObserver(observer2.address));
      await delay(DELAY_BALANCE_SYNC_MS);
    });

    it("both observers are listed and both read", async function () {
      expect(await token.observers()).to.deep.equal([observer.address, observer2.address]);
      expect(await token.observerCount()).to.equal(2n);
      expect(await token.observerAt(1n)).to.equal(observer2.address);
      expect(await asObserver(earlyBalance)).to.equal(900n);
      expect(await asObserver2(earlyBalance)).to.equal(900n);
    });

    it("removing one revokes it at once, also to values read before; the other keeps access", async function () {
      await afterAclBlock();
      const receipt = await aclChange(token.removeObserver(observer.address));
      expect(findEventsInReceipt(receipt, token, "ObserverRemoved").map((e: any) => e.args[0])).to.deep.equal([
        observer.address,
      ]);
      expect(await token.isObserver(observer.address)).to.equal(false);
      // Swap-and-pop: the remaining observer moves to index 0.
      expect(await token.observers()).to.deep.equal([observer2.address]);
      expect(await token.observerCount()).to.equal(1n);
      expect(await token.observerAt(0n)).to.equal(observer2.address);
      expect(await acl.isFullViewPermitted(tokenAddress, observer.address)).to.equal(false);
      expect(await acl.isPermittedToView(tokenAddress, observer.address, earlyBalance)).to.equal(false);
      expect(await acl.isFullViewPermitted(tokenAddress, observer2.address)).to.equal(true);
      await delay(DELAY_BALANCE_SYNC_MS);
      expect(await refused(asObserver(earlyBalance))).to.equal(true);
      expect(await asObserver2(earlyBalance)).to.equal(900n);
    });

    it("removing a non-observer does nothing", async function () {
      const receipt = await (await token.removeObserver(observer.address)).wait();
      expect(findEventsInReceipt(receipt, token, "ObserverRemoved")).to.have.length(0);
      expect(await token.observerCount()).to.equal(1n);
    });

    it("an observer can renounce", async function () {
      await afterAclBlock();
      await aclChange(token.addObserver(observer.address));
      await afterAclBlock();
      const receipt = await aclChange(token.connect(observer).renounceObserver());
      expect(findEventsInReceipt(receipt, token, "ObserverRemoved").map((e: any) => e.args[0])).to.deep.equal([
        observer.address,
      ]);
      expect(await token.isObserver(observer.address)).to.equal(false);
      expect(await token.observers()).to.deep.equal([observer2.address]);
      expect(await acl.isFullViewPermitted(tokenAddress, observer.address)).to.equal(false);
    });

    it("removing the last observer leaves none", async function () {
      await afterAclBlock();
      await aclChange(token.removeObserver(observer2.address));
      expect(await token.observers()).to.deep.equal([]);
      expect(await token.observerCount()).to.equal(0n);
      expect(await acl.isFullViewPermitted(tokenAddress, observer2.address)).to.equal(false);
      await delay(DELAY_BALANCE_SYNC_MS);
      expect(await refused(asObserver2(earlyBalance))).to.equal(true);
    });
  });
});
