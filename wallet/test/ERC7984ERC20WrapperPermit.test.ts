/**
 * ERC7984ERC20Wrapper.wrapWithPermit (contracts/token/ERC7984/extensions/ERC7984ERC20Wrapper.sol), direct and
 * through ERC7984Forwarder, on ERC7984GaslessExtensionsMock over TUSDC (EIP-2612). A phantom-permit underlying
 * (PhantomPermitERC20, like WETH9) runs under ERC7984ERC20WrapperMock. Needs the Soda MPC precompiles and the MPC
 * network's decryption callbacks:
 *
 *   npx hardhat test test/ERC7984ERC20WrapperPermit.test.ts --network sepolia-arbitrum
 */
import { expect } from "chai";
import { anyValue } from "@nomicfoundation/hardhat-chai-matchers/withArgs";
import hre from "hardhat";
import { Contract, Wallet, ZeroHash } from "ethers";
import dotenv from "dotenv";

import { decryptValueViaProxy, defaultProxyUrl, getUserKeyViaProxy } from "./helpers/bubbleCryptoTransport";
import { erc7984Input, waitForUnwrapSettlement } from "./helpers/erc7984";
import { signExecuteWithAuthorization, signPermit, signTransientInsertPermission } from "./helpers/gaslessAuth";
import { DELAY_BALANCE_SYNC_MS, delay, findEventsInReceipt, getGcAclAddress, getGcAclContract } from "./helpers/testHelpers";

dotenv.config();

const PROXY_URL = process.env.PROXY_URL || defaultProxyUrl(hre.network.config.chainId ?? 0);
/** The forwarder's EIP-712 domain name: the deployer names it after its target. */
const FORWARDER_DOMAIN_NAME = "Confidential";
const UNWRAP_INPUT = "unwrap(address,address,bytes32,bytes)";
const SETTLE_TIMEOUT_MS = 180_000;

type Party = { signer: any; address: string; key: Buffer };
type Authorization = Awaited<ReturnType<typeof signExecuteWithAuthorization>>;

describe("ERC7984ERC20Wrapper wrapWithPermit", function () {
  this.timeout(1_800_000);

  let owner: Party; // deployer, faucet, and a bystander that tries to use someone else's permit
  let bob: Party; // holder with gas, calls directly
  let temp: Party; // holder that never holds gas
  let carol: Party; // recipient
  let chainId: number;

  let usdc: any;
  let wrapper: any;
  let wrapperAddress: string;
  let forwarder: any;
  let forwarderAddress: string;

  before(async function () {
    const network = await hre.ethers.provider.getNetwork();
    if (network.chainId === 31337n || !process.env.MNEMONIC) {
      this.skip();
    }
    chainId = Number(network.chainId);
    const signers = await hre.ethers.getSigners();
    const bobSigner = signers[1] ?? Wallet.createRandom().connect(hre.ethers.provider);
    if ((await hre.ethers.provider.getBalance(bobSigner.address)) < hre.ethers.parseEther("0.001")) {
      await (await signers[0].sendTransaction({ to: bobSigner.address, value: hre.ethers.parseEther("0.003") })).wait();
    }
    owner = await party(signers[0]);
    bob = await party(bobSigner);
    temp = await party(Wallet.createRandom().connect(hre.ethers.provider));
    carol = await party(Wallet.createRandom().connect(hre.ethers.provider));

    usdc = await hre.ethers.deployContract("TUSDC", ["Test USDC", "TUSDC"], owner.signer);
    await usdc.waitForDeployment();
    await (await usdc.setDecimals(6)).wait();
    // The gasless wrapper with every extension, so wrapWithPermit runs through the denylist and pause checks too.
    wrapper = await hre.ethers.deployContract("ERC7984GaslessExtensionsMock", [await usdc.getAddress(), owner.address], owner.signer);
    await wrapper.waitForDeployment();
    wrapperAddress = await wrapper.getAddress();
    forwarder = await hre.ethers.deployContract("ERC7984Forwarder", [wrapperAddress, FORWARDER_DOMAIN_NAME], owner.signer);
    await forwarder.waitForDeployment();
    forwarderAddress = await forwarder.getAddress();
    await (await wrapper.setTrustedForwarder(forwarderAddress)).wait();

    await (await usdc.mint(bob.address, 1000n)).wait();
    await (await usdc.mint(temp.address, 1000n)).wait();
  });

  // --- helpers -------------------------------------------------------------------------------

  async function party(signer: any): Promise<Party> {
    return { signer, address: signer.address, key: await getUserKeyViaProxy(signer, PROXY_URL) };
  }

  async function now(): Promise<bigint> {
    return BigInt((await hre.ethers.provider.getBlock("latest"))!.timestamp);
  }

  async function permit(holder: Party, value: bigint, token = usdc, spender = wrapperAddress) {
    return signPermit({ signer: holder.signer, token, spender, value, deadline: (await now()) + 3600n, chainId });
  }

  async function confidentialBalance(holder: Party): Promise<bigint> {
    await delay(DELAY_BALANCE_SYNC_MS);
    const handle = BigInt(await wrapper.confidentialBalanceOf(holder.address));
    return handle === 0n ? 0n : decryptValueViaProxy(handle, holder.signer, holder.key, PROXY_URL);
  }

  async function authorize(from: Party, data: string) {
    return signExecuteWithAuthorization({
      signer: from.signer,
      forwarder: forwarderAddress,
      tokenName: FORWARDER_DOMAIN_NAME,
      chainId,
      from: from.address,
      data,
      validBefore: (await now()) + 3600n,
    });
  }

  async function insertGrant(from: Party) {
    const gcAcl = await getGcAclContract(hre, bob.signer);
    return signTransientInsertPermission({
      signer: from.signer,
      user: from.address,
      token: wrapperAddress,
      chainId,
      gcAcl: getGcAclAddress(chainId),
      nonce: await gcAcl.transientInsertNonce(from.address),
    });
  }

  /** The relayer (bob) submits `auth`, with `grant` if given. */
  function submit(auth: Authorization, grant?: { nonce: bigint; signature: string }) {
    return forwarder
      .connect(bob.signer)
      .executeWithAuthorization(
        auth.from,
        auth.data,
        auth.validAfter,
        auth.validBefore,
        auth.nonce,
        auth.signature,
        grant?.nonce ?? 0n,
        grant?.signature ?? "0x"
      );
  }

  // --- direct calls --------------------------------------------------------------------------

  describe("direct", function () {
    it("wraps with a permit instead of an approve", async function () {
      expect(await usdc.allowance(bob.address, wrapperAddress)).to.equal(0n);
      const nonceBefore = await usdc.nonces(bob.address);
      const p = await permit(bob, 100n);

      const receipt = await (await wrapper.connect(bob.signer).wrapWithPermit(carol.address, 100n, p.deadline, p.v, p.r, p.s)).wait();
      const [wrapped] = findEventsInReceipt(receipt, wrapper, "Wrap");
      expect(wrapped.args[0]).to.equal(carol.address);
      expect(wrapped.args[1]).to.equal(100n);

      expect(await usdc.balanceOf(bob.address)).to.equal(900n);
      expect(await usdc.balanceOf(wrapperAddress)).to.equal(100n);
      expect(await usdc.allowance(bob.address, wrapperAddress), "the permit is used up").to.equal(0n);
      expect(await usdc.nonces(bob.address)).to.equal(nonceBefore + 1n);
      expect(await confidentialBalance(carol)).to.equal(100n);
    });

    it("still wraps when someone submitted the permit first", async function () {
      const p = await permit(bob, 50n);
      // A front-runner submits bob's permit straight to the underlying, using up its nonce.
      await (await usdc.connect(owner.signer).permit(bob.address, wrapperAddress, 50n, p.deadline, p.v, p.r, p.s)).wait();
      const receipt = await (await wrapper.connect(bob.signer).wrapWithPermit(carol.address, 50n, p.deadline, p.v, p.r, p.s)).wait();
      const [wrapped] = findEventsInReceipt(receipt, wrapper, "Wrap");
      expect(wrapped.args[1]).to.equal(50n);
      expect(await usdc.balanceOf(bob.address)).to.equal(850n);
      expect(await usdc.allowance(bob.address, wrapperAddress)).to.equal(0n);
    });

    it("only uses the caller's permit: another account cannot spend it", async function () {
      const nonceBefore = await usdc.nonces(bob.address);
      const p = await permit(bob, 70n);
      // The permit is checked with the caller as owner, so bob's signature is not owner's.
      await expect(wrapper.connect(owner.signer).wrapWithPermit(owner.address, 70n, p.deadline, p.v, p.r, p.s))
        .to.be.revertedWithCustomError(usdc, "ERC2612InvalidSigner")
        .withArgs(anyValue, owner.address);
      expect(await usdc.nonces(bob.address), "bob's permit is unused").to.equal(nonceBefore);
      expect(await usdc.allowance(bob.address, wrapperAddress)).to.equal(0n);
    });

    it("reverts with the permit's own error when the allowance is short and the permit is invalid", async function () {
      // Signed for 10, checked with 20.
      const p = await permit(bob, 10n);
      await expect(wrapper.connect(bob.signer).wrapWithPermit(carol.address, 20n, p.deadline, p.v, p.r, p.s))
        .to.be.revertedWithCustomError(usdc, "ERC2612InvalidSigner")
        .withArgs(anyValue, bob.address);

      const expired = await signPermit({ signer: bob.signer, token: usdc, spender: wrapperAddress, value: 20n, deadline: (await now()) - 1n, chainId });
      await expect(wrapper.connect(bob.signer).wrapWithPermit(carol.address, 20n, expired.deadline, expired.v, expired.r, expired.s))
        .to.be.revertedWithCustomError(usdc, "ERC2612ExpiredSignature")
        .withArgs(expired.deadline);
    });

    it("reverts on a zero amount", async function () {
      const p = await permit(bob, 0n);
      await expect(
        wrapper.connect(bob.signer).wrapWithPermit(carol.address, 0n, p.deadline, p.v, p.r, p.s)
      ).to.be.revertedWithCustomError(wrapper, "ERC7984ERC20WrapperZeroAmount");
    });

    it("never pulls from the permit's signer for another caller, even when the signer left an allowance", async function () {
      await (await usdc.connect(bob.signer).approve(wrapperAddress, 30n)).wait();
      const bobBefore = await usdc.balanceOf(bob.address);
      const p = await permit(bob, 30n);
      // owner submits bob's permit for itself: the permit is checked with owner as owner, so it is refused, and
      // nothing can be pulled from bob, whose allowance is not owner's.
      await expect(wrapper.connect(owner.signer).wrapWithPermit(owner.address, 30n, p.deadline, p.v, p.r, p.s))
        .to.be.revertedWithCustomError(usdc, "ERC2612InvalidSigner")
        .withArgs(anyValue, owner.address);
      expect(await usdc.balanceOf(bob.address)).to.equal(bobBefore);
      expect(await usdc.allowance(bob.address, wrapperAddress)).to.equal(30n);
      await (await usdc.connect(bob.signer).approve(wrapperAddress, 0n)).wait();
    });

    it("skips the permit when the caller's allowance already covers the amount, so a larger approval survives", async function () {
      await (await usdc.connect(bob.signer).approve(wrapperAddress, 100n)).wait();
      const nonceBefore = await usdc.nonces(bob.address);
      const p = await permit(bob, 40n);
      await (await wrapper.connect(bob.signer).wrapWithPermit(carol.address, 40n, p.deadline, p.v, p.r, p.s)).wait();
      // A permit for 40 would have replaced the 100 approval and left 0 after the pull.
      expect(await usdc.allowance(bob.address, wrapperAddress)).to.equal(60n);
      expect(await usdc.nonces(bob.address), "the permit was not submitted").to.equal(nonceBefore);
      expect(await usdc.balanceOf(bob.address)).to.equal(810n);
      await (await usdc.connect(bob.signer).approve(wrapperAddress, 0n)).wait();
    });

    it("is not fooled by a phantom permit: an underlying whose fallback accepts permit", async function () {
      const phantom = await hre.ethers.deployContract("PhantomPermitERC20", [], owner.signer);
      await phantom.waitForDeployment();
      const phantomAddress = await phantom.getAddress();
      const phantomWrapper = await hre.ethers.deployContract("ERC7984ERC20WrapperMock", [phantomAddress, "Confidential PHP", "cPHP"], owner.signer);
      await phantomWrapper.waitForDeployment();
      const phantomWrapperAddress = await phantomWrapper.getAddress();
      await (await phantom.mint(bob.address, 100n)).wait();

      const deadline = (await now()) + 3600n;
      const asPermit = new Contract(
        phantomAddress,
        ["function permit(address,address,uint256,uint256,uint8,bytes32,bytes32)"],
        bob.signer
      );
      // The "permit" succeeds with any signature and sets no allowance.
      await asPermit.permit.staticCall(bob.address, phantomWrapperAddress, 100n, deadline, 27, ZeroHash, ZeroHash);

      await expect((phantomWrapper as any).connect(bob.signer).wrapWithPermit(bob.address, 100n, deadline, 27, ZeroHash, ZeroHash))
        .to.be.revertedWithCustomError(phantom, "ERC20InsufficientAllowance")
        .withArgs(phantomWrapperAddress, 0n, 100n);
      expect(await phantom.balanceOf(bob.address)).to.equal(100n);

      // With an allowance the caller gave, the wrap works as a plain wrap would.
      await (await phantom.connect(bob.signer).approve(phantomWrapperAddress, 100n)).wait();
      const receipt = await (
        await (phantomWrapper as any).connect(bob.signer).wrapWithPermit(bob.address, 100n, deadline, 27, ZeroHash, ZeroHash)
      ).wait();
      const [wrapped] = findEventsInReceipt(receipt, phantomWrapper as any, "Wrap");
      expect(wrapped.args[1]).to.equal(100n);
      expect(await phantom.balanceOf(bob.address)).to.equal(0n);
    });
  });

  // --- restrictions --------------------------------------------------------------------------

  describe("restrictions", function () {
    it("refuses a blocked holder and a blocked recipient", async function () {
      for (const blocked of [bob, carol]) {
        await (await wrapper.blockUser(blocked.address)).wait();
        const p = await permit(bob, 10n);
        await expect(wrapper.connect(bob.signer).wrapWithPermit(carol.address, 10n, p.deadline, p.v, p.r, p.s))
          .to.be.revertedWithCustomError(wrapper, "ERC7984DenylistBlockedAccount")
          .withArgs(blocked.address);
        await (await wrapper.unblockUser(blocked.address)).wait();
      }
      expect(await usdc.allowance(bob.address, wrapperAddress), "the permit was rolled back").to.equal(0n);
    });

    it("is stopped by a pause", async function () {
      await (await wrapper.connect(owner.signer).pause()).wait();
      const p = await permit(bob, 10n);
      await expect(
        wrapper.connect(bob.signer).wrapWithPermit(carol.address, 10n, p.deadline, p.v, p.r, p.s)
      ).to.be.revertedWithCustomError(wrapper, "EnforcedPause");
      await (await wrapper.unpause()).wait();
    });
  });

  // --- gasless -------------------------------------------------------------------------------

  describe("gasless", function () {
    it("a holder with no gas wraps through a relayer, with no insert grant", async function () {
      expect(await hre.ethers.provider.getBalance(temp.address)).to.equal(0n);
      const p = await permit(temp, 200n);
      const data = wrapper.interface.encodeFunctionData("wrapWithPermit", [temp.address, 200n, p.deadline, p.v, p.r, p.s]);
      const receipt = await (await submit(await authorize(temp, data))).wait();

      expect(receipt.from.toLowerCase()).to.equal(bob.address.toLowerCase());
      const [wrapped] = findEventsInReceipt(receipt, wrapper, "Wrap");
      expect(wrapped.args[0]).to.equal(temp.address);
      expect(wrapped.args[1]).to.equal(200n);
      expect(await usdc.balanceOf(temp.address)).to.equal(800n);
      expect(await usdc.allowance(temp.address, wrapperAddress)).to.equal(0n);
      expect(await confidentialBalance(temp)).to.equal(200n);
      expect(await hre.ethers.provider.getBalance(temp.address)).to.equal(0n);
    });

    it("and unwraps through the relayer, back to its own address", async function () {
      const amount = erc7984Input({ value: 80n, owner: temp.address, ownerAesKey: temp.key, token: wrapperAddress });
      const data = wrapper.interface.encodeFunctionData(UNWRAP_INPUT, [temp.address, temp.address, amount.amount, amount.data]);
      const receipt = await (await submit(await authorize(temp, data), await insertGrant(temp))).wait();

      const [requested] = findEventsInReceipt(receipt, wrapper, "UnwrapRequested");
      expect(requested.args[0]).to.equal(temp.address);
      expect(await wrapper.unwrapHolder(requested.args[1])).to.equal(temp.address);
      const settled = await waitForUnwrapSettlement(wrapper, requested.args[1], receipt.blockNumber, SETTLE_TIMEOUT_MS);
      expect(settled.name).to.equal("UnwrapFinalized");
      expect(settled.amount).to.equal(80n);

      expect(await usdc.balanceOf(temp.address)).to.equal(880n);
      expect(await confidentialBalance(temp)).to.equal(120n);
      expect(await hre.ethers.provider.getBalance(temp.address)).to.equal(0n);
    });
  });
});
