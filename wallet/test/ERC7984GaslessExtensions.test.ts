/**
 * ERC7984Gasless with the extensions whose user functions read the caller, through ERC7984GaslessExtensionsMock
 * (wrapper, denylist, pause, disclosure, observers) over TUSDC: what a relayed call does there as its signer, and
 * what it cannot do. The holder never holds gas. Needs the Soda MPC precompiles and the MPC network's decryption
 * callbacks:
 *
 *   npx hardhat test test/ERC7984GaslessExtensions.test.ts --network sepolia-arbitrum
 */
import { expect } from "chai";
import hre from "hardhat";
import { Wallet } from "ethers";
import dotenv from "dotenv";

import { decryptValueViaProxy, defaultProxyUrl, getUserKeyViaProxy } from "./helpers/bubbleCryptoTransport";
import { erc7984Input, waitForUnwrapSettlement } from "./helpers/erc7984";
import { signExecuteWithAuthorization, signPermit, signTransientInsertPermission } from "./helpers/gaslessAuth";
import { DELAY_BALANCE_SYNC_MS, delay, findEventsInReceipt, getGcAclAddress, getGcAclContract } from "./helpers/testHelpers";

dotenv.config();

const PROXY_URL = process.env.PROXY_URL || defaultProxyUrl(hre.network.config.chainId ?? 0);
/** The forwarder's EIP-712 domain name: the deployer names it after its target. */
const DOMAIN_NAME = "Confidential";
const UNWRAP_INPUT = "unwrap(address,address,bytes32,bytes)";
const UNWRAP_HANDLE = "unwrap(address,address,bytes32)";
const TRANSFER_HANDLE = "confidentialTransfer(address,bytes32)";
const TRANSFER_FROM_INPUT = "confidentialTransferFrom(address,address,bytes32,bytes)";
const SETTLE_TIMEOUT_MS = 180_000;
const ACL_BLOCK_TIMEOUT_MS = 120_000;

type Party = { signer: any; address: string; key: Buffer };
type Authorization = Awaited<ReturnType<typeof signExecuteWithAuthorization>>;

describe("ERC7984Gasless with the extensions", function () {
  this.timeout(1_800_000);

  let alice: Party; // deployer and pauser
  let relayer: Party; // pays the gas of every relayed call
  let temp: Party; // holder that never holds gas
  let carol: Party; // unwrap recipient
  let dave: Party; // unwrap recipient
  let chainId: number;

  let usdc: any;
  let token: any;
  let tokenAddress: string;
  let forwarder: any;
  let forwarderAddress: string;

  before(async function () {
    const network = await hre.ethers.provider.getNetwork();
    if (network.chainId === 31337n || !process.env.MNEMONIC) {
      this.skip();
    }
    chainId = Number(network.chainId);
    const signers = await hre.ethers.getSigners();
    const relayerSigner = signers[1] ?? Wallet.createRandom().connect(hre.ethers.provider);
    if ((await hre.ethers.provider.getBalance(relayerSigner.address)) < hre.ethers.parseEther("0.001")) {
      await (await signers[0].sendTransaction({ to: relayerSigner.address, value: hre.ethers.parseEther("0.003") })).wait();
    }
    alice = await party(signers[0]);
    relayer = await party(relayerSigner);
    temp = await party(Wallet.createRandom().connect(hre.ethers.provider));
    carol = await party(Wallet.createRandom().connect(hre.ethers.provider));
    dave = await party(Wallet.createRandom().connect(hre.ethers.provider));

    usdc = await hre.ethers.deployContract("TUSDC", ["Test USDC", "TUSDC"], alice.signer);
    await usdc.waitForDeployment();
    await (await usdc.setDecimals(6)).wait();
    token = await hre.ethers.deployContract("ERC7984GaslessExtensionsMock", [await usdc.getAddress(), alice.address], alice.signer);
    await token.waitForDeployment();
    tokenAddress = await token.getAddress();
    forwarder = await hre.ethers.deployContract("ERC7984Forwarder", [tokenAddress, DOMAIN_NAME], alice.signer);
    await forwarder.waitForDeployment();
    forwarderAddress = await forwarder.getAddress();
    await (await token.setTrustedForwarder(forwarderAddress)).wait();

    await (await usdc.mint(temp.address, 1000n)).wait();
  });

  // --- helpers -------------------------------------------------------------------------------

  async function party(signer: any): Promise<Party> {
    return { signer, address: signer.address, key: await getUserKeyViaProxy(signer, PROXY_URL) };
  }

  async function now(): Promise<bigint> {
    return BigInt((await hre.ethers.provider.getBlock("latest"))!.timestamp);
  }

  async function confidentialBalance(holder: Party): Promise<bigint> {
    await delay(DELAY_BALANCE_SYNC_MS);
    const handle = BigInt(await token.confidentialBalanceOf(holder.address));
    return handle === 0n ? 0n : decryptValueViaProxy(handle, holder.signer, holder.key, PROXY_URL);
  }

  async function authorize(from: Party, data: string) {
    return signExecuteWithAuthorization({
      signer: from.signer,
      forwarder: forwarderAddress,
      tokenName: DOMAIN_NAME,
      chainId,
      from: from.address,
      data,
      validBefore: (await now()) + 3600n,
    });
  }

  async function insertGrant(from: Party) {
    const gcAcl = await getGcAclContract(hre, relayer.signer);
    return signTransientInsertPermission({
      signer: from.signer,
      user: from.address,
      token: tokenAddress,
      chainId,
      gcAcl: getGcAclAddress(chainId),
      nonce: await gcAcl.transientInsertNonce(from.address),
    });
  }

  function submit(auth: Authorization, grant?: { nonce: bigint; signature: string }) {
    return forwarder
      .connect(relayer.signer)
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

  /** `from` signs a call (and its insert grant, if `withGrant`); the relayer submits it. */
  async function relay(from: Party, fn: string, args: unknown[], withGrant = false) {
    const auth = await authorize(from, token.interface.encodeFunctionData(fn, args));
    return (await submit(auth, withGrant ? await insertGrant(from) : undefined)).wait();
  }

  async function expectNoGas() {
    expect(await hre.ethers.provider.getBalance(temp.address), "temp holds gas").to.equal(0n);
  }

  // --- wrap and unwrap -----------------------------------------------------------------------

  describe("wrap and unwrap", function () {
    it("a relayed wrap pulls from the signer, so it fails without the signer's allowance", async function () {
      const data = token.interface.encodeFunctionData("wrap", [temp.address, 300n]);
      await expect(submit(await authorize(temp, data)))
        .to.be.revertedWithCustomError(usdc, "ERC20InsufficientAllowance")
        .withArgs(tokenAddress, 0n, 300n);
    });

    it("a relayed wrap pulls from the signer once it allowed it, by a permit the relayer submits", async function () {
      const p = await signPermit({ signer: temp.signer, token: usdc, spender: tokenAddress, value: 350n, deadline: (await now()) + 3600n, chainId });
      await (await usdc.connect(relayer.signer).permit(temp.address, tokenAddress, 350n, p.deadline, p.v, p.r, p.s)).wait();

      const receipt = await relay(temp, "wrap", [temp.address, 300n]);
      const [wrapped] = findEventsInReceipt(receipt, token, "Wrap");
      expect(wrapped.args[0]).to.equal(temp.address);
      expect(wrapped.args[1]).to.equal(300n);
      expect(await usdc.balanceOf(temp.address)).to.equal(700n);
      expect(await usdc.allowance(temp.address, tokenAddress)).to.equal(50n);
      expect(await confidentialBalance(temp)).to.equal(300n);
      await expectNoGas();
    });

    it("a relayed unwrap of an encrypted amount burns from the signer and pays the recipient it chose", async function () {
      const amount = erc7984Input({ value: 100n, owner: temp.address, ownerAesKey: temp.key, token: tokenAddress });
      const receipt = await relay(temp, UNWRAP_INPUT, [temp.address, carol.address, amount.amount, amount.data], true);
      const [requested] = findEventsInReceipt(receipt, token, "UnwrapRequested");
      expect(requested.args[0]).to.equal(carol.address);
      expect(await token.unwrapHolder(requested.args[1])).to.equal(temp.address);

      const settled = await waitForUnwrapSettlement(token, requested.args[1], receipt.blockNumber, SETTLE_TIMEOUT_MS);
      expect(settled.name).to.equal("UnwrapFinalized");
      expect(settled.amount).to.equal(100n);
      expect(await usdc.balanceOf(carol.address)).to.equal(100n);
      expect(await confidentialBalance(temp)).to.equal(200n);
    });

    it("a relayed unwrap of a handle needs no insert grant", async function () {
      const wrapReceipt = await relay(temp, "wrap", [temp.address, 50n]);
      const [wrapped] = findEventsInReceipt(wrapReceipt, token, "Wrap");
      const minted = wrapped.args[2]; // temp holds persistent rights on it, and so does the token

      const receipt = await relay(temp, UNWRAP_HANDLE, [temp.address, dave.address, minted]);
      const [requested] = findEventsInReceipt(receipt, token, "UnwrapRequested");
      expect(requested.args[0]).to.equal(dave.address);
      expect(await token.unwrapHolder(requested.args[1])).to.equal(temp.address);

      const settled = await waitForUnwrapSettlement(token, requested.args[1], receipt.blockNumber, SETTLE_TIMEOUT_MS);
      expect(settled.amount).to.equal(50n);
      expect(await usdc.balanceOf(dave.address)).to.equal(50n);
      expect(await confidentialBalance(temp)).to.equal(200n);
      await expectNoGas();
    });
  });

  // --- restrictions --------------------------------------------------------------------------

  describe("restrictions", function () {
    it("the denylist checks the signer of a relayed call", async function () {
      await (await token.blockUser(temp.address)).wait();
      const balance = await token.confidentialBalanceOf(temp.address);
      const auth = await authorize(temp, token.interface.encodeFunctionData(TRANSFER_HANDLE, [carol.address, balance]));
      await expect(submit(auth)).to.be.revertedWithCustomError(token, "ERC7984DenylistBlockedAccount").withArgs(temp.address);
      await (await token.unblockUser(temp.address)).wait();
    });

    it("the denylist checks a relayed operator, not the forwarder", async function () {
      // The operator check runs only when the caller is not the holder, so the operator here is carol.
      await relay(temp, "setOperator", [carol.address, (await now()) + 3600n]);
      await (await token.blockUser(carol.address)).wait();
      const amount = erc7984Input({ value: 10n, owner: carol.address, ownerAesKey: carol.key, token: tokenAddress });
      const auth = await authorize(
        carol,
        token.interface.encodeFunctionData(TRANSFER_FROM_INPUT, [temp.address, dave.address, amount.amount, amount.data])
      );
      // Were the check still on msg.sender, it would see the forwarder, which is not blocked, and the transfer would run.
      await expect(submit(auth, await insertGrant(carol)))
        .to.be.revertedWithCustomError(token, "ERC7984DenylistBlockedAccount")
        .withArgs(carol.address);
      await (await token.unblockUser(carol.address)).wait();
    });

    it("a relayed call cannot reach the ERC-1363 wrap hook: it reads msg.sender, the forwarder", async function () {
      const supplyBefore = await token.inferredTotalSupply();
      const auth = await authorize(temp, token.interface.encodeFunctionData("onTransferReceived", [temp.address, temp.address, 100n, "0x"]));
      await expect(submit(auth))
        .to.be.revertedWithCustomError(token, "ERC7984ERC20WrapperUnauthorizedCaller")
        .withArgs(forwarderAddress);
      expect(await token.inferredTotalSupply()).to.equal(supplyBefore);
    });

    it("a relayed pause is refused even when the pauser signed it: the pauser check reads msg.sender", async function () {
      const auth = await authorize(alice, token.interface.encodeFunctionData("pause", []));
      await expect(submit(auth)).to.be.revertedWithCustomError(token, "ERC7984PausableUnauthorizedPauser").withArgs(forwarderAddress);
      expect(await token.paused()).to.equal(false);
    });
  });

  // --- disclosure and observers --------------------------------------------------------------

  describe("disclosure and observers", function () {
    it("a relayed disclosure request is the signer's", async function () {
      const balance = await token.confidentialBalanceOf(temp.address);
      const receipt = await relay(temp, "requestDiscloseEncryptedAmount", [balance]);
      const [requested] = findEventsInReceipt(receipt, token, "AmountDiscloseRequested");
      expect(requested.args[0]).to.equal(balance);
      expect(requested.args[1], "requester").to.equal(temp.address);
    });

    it("a relayed renounceObserver removes the signer", async function () {
      await (await token.addObserver(temp.address)).wait();
      expect(await token.isObserver(temp.address)).to.equal(true);
      // GCACL allows one change of the token's view grants per block, so the removal waits for the next one.
      const added = await token.blockNumber();
      const deadline = Date.now() + ACL_BLOCK_TIMEOUT_MS;
      while ((await token.blockNumber()) <= added) {
        if (Date.now() > deadline) throw new Error(`block.number stayed at ${added}`);
        await delay(1_000);
      }

      const receipt = await relay(temp, "renounceObserver", []);
      const [removed] = findEventsInReceipt(receipt, token, "ObserverRemoved");
      expect(removed.args[0]).to.equal(temp.address);
      expect(await token.isObserver(temp.address)).to.equal(false);
      await expectNoGas();
    });
  });
});
