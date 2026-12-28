/**
 * ERC7984Gasless (contracts/token/ERC7984/extensions/ERC7984Gasless.sol) and ERC7984Forwarder, through
 * ERC7984GaslessMock (which also accepts `tx.origin` inputs). A relayer pays for holders that never hold gas. Needs
 * the Soda MPC precompiles, so it runs on a Bubble network:
 *
 *   npx hardhat test test/ERC7984Gasless.test.ts --network sepolia-arbitrum
 */
import { expect } from "chai";
import hre from "hardhat";
import { Contract, Wallet, ZeroAddress } from "ethers";
import dotenv from "dotenv";

import { decryptValueViaProxy, defaultProxyUrl, getUserKeyViaProxy } from "./helpers/bubbleCryptoTransport";
import { erc7984Input } from "./helpers/erc7984";
import { signExecuteWithAuthorization, signTransientInsertPermission } from "./helpers/gaslessAuth";
import { DELAY_BALANCE_SYNC_MS, delay, findEventsInReceipt, getGcAclAddress, getGcAclContract } from "./helpers/testHelpers";

dotenv.config();

const PROXY_URL = process.env.PROXY_URL || defaultProxyUrl(hre.network.config.chainId ?? 0);
/** The forwarder's EIP-712 domain name: the deployer names it after its target. */
const DOMAIN_NAME = "Confidential";
/**
 * GCHandler's error for a ciphertext validated while someone other than its owner is `tx.origin`, without the owner's
 * insert grant. Only its ABI is used.
 */
const GC_HANDLER_ERRORS = new Contract(ZeroAddress, ["error ACLNotPermittedOnBehalf(address userAddress, address permitter)"]);
const TRANSFER_INPUT = "confidentialTransfer(address,bytes32,bytes)";
const TRANSFER_HANDLE = "confidentialTransfer(address,bytes32)";
const TRANSFER_FROM_INPUT = "confidentialTransferFrom(address,address,bytes32,bytes)";
const TRANSFER_AND_CALL_INPUT = "confidentialTransferAndCall(address,bytes32,bytes,bytes)";
/** ERC7984ReceiverMock.Mode.CallThenReject */
const RECEIVER_CALL_THEN_REJECT = 7;

type Party = { signer: any; address: string; key: Buffer };
type Authorization = Awaited<ReturnType<typeof signExecuteWithAuthorization>>;

describe("ERC7984Gasless", function () {
  this.timeout(1_800_000);

  let alice: Party; // token owner, mints
  let relayer: Party; // pays the gas of every relayed call
  let temp: Party; // holder that never holds gas
  let carol: Party; // recipient, and temp's operator; never holds gas either
  let chainId: number;

  let token: any;
  let tokenAddress: string;
  let forwarder: any;
  let forwarderAddress: string;
  let receiver: any;
  let receiverAddress: string;

  /** Expected clear balances. */
  let tempBalance = 1000n;
  let carolBalance = 0n;
  /** The amount handle of temp's first relayed transfer: temp and this token hold rights on it. */
  let firstTransferred: string;
  /** An authorization that ran, to replay. */
  let executed: Authorization;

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

    token = await hre.ethers.deployContract("ERC7984GaslessMock", ["Confidential", "cTKN", ""], alice.signer);
    await token.waitForDeployment();
    tokenAddress = await token.getAddress();

    forwarder = await hre.ethers.deployContract("ERC7984Forwarder", [tokenAddress, DOMAIN_NAME], alice.signer);
    await forwarder.waitForDeployment();
    forwarderAddress = await forwarder.getAddress();
    await (await token.setTrustedForwarder(forwarderAddress)).wait();

    receiver = await hre.ethers.deployContract("ERC7984ReceiverMock", [], alice.signer);
    await receiver.waitForDeployment();
    receiverAddress = await receiver.getAddress();

    await (await token.mint(temp.address, tempBalance)).wait();
  });

  // --- helpers -------------------------------------------------------------------------------

  async function party(signer: any): Promise<Party> {
    // Onboarding is an off-chain call: no transaction, no gas.
    return { signer, address: signer.address, key: await getUserKeyViaProxy(signer, PROXY_URL) };
  }

  function input(owner: Party, value: bigint) {
    return erc7984Input({ value, owner: owner.address, ownerAesKey: owner.key, token: tokenAddress });
  }

  async function balanceOf(holder: Party): Promise<bigint> {
    await delay(DELAY_BALANCE_SYNC_MS);
    return decryptValueViaProxy(BigInt(await token.confidentialBalanceOf(holder.address)), holder.signer, holder.key, PROXY_URL);
  }

  async function now(): Promise<bigint> {
    return BigInt((await hre.ethers.provider.getBlock("latest"))!.timestamp);
  }

  /** `from`'s EIP-712 authorization to run `data` on the token. */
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

  /** `from`'s GCACL insert grant for the token, at its current nonce. */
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

  /** The relayer submits `auth`, with `grant` if given. Returns the transaction promise. */
  function submit(auth: Authorization, grant?: { nonce: bigint; signature: string }, data = auth.data) {
    return forwarder
      .connect(relayer.signer)
      .executeWithAuthorization(
        auth.from,
        data,
        auth.validAfter,
        auth.validBefore,
        auth.nonce,
        auth.signature,
        grant?.nonce ?? 0n,
        grant?.signature ?? "0x"
      );
  }

  /** `from` signs a call (and its insert grant, if `withGrant`); the relayer submits it. */
  async function relay(from: Party, data: string, withGrant = true) {
    const auth = await authorize(from, data);
    const receipt = await (await submit(auth, withGrant ? await insertGrant(from) : undefined)).wait();
    return { auth, receipt };
  }

  function encode(fn: string, args: unknown[]) {
    return token.interface.encodeFunctionData(fn, args);
  }

  async function expectNoGas(...parties: Party[]) {
    for (const p of parties) {
      expect(await hre.ethers.provider.getBalance(p.address), `${p.address} holds gas`).to.equal(0n);
    }
  }

  // --- forwarder setup -----------------------------------------------------------------------

  describe("trusted forwarder", function () {
    it("trusts the forwarder bound to it", async function () {
      expect(await token.trustedForwarder()).to.equal(forwarderAddress);
      expect(await token.isTrustedForwarder(forwarderAddress)).to.equal(true);
      expect(await token.isTrustedForwarder(ZeroAddress)).to.equal(false);
      expect(await forwarder.targetContract()).to.equal(tokenAddress);
    });

    it("refuses an account without code, itself, and a forwarder bound elsewhere", async function () {
      const elsewhere = await hre.ethers.deployContract("ERC7984Forwarder", [alice.address, "Elsewhere"], alice.signer);
      await elsewhere.waitForDeployment();
      for (const bad of [carol.address, tokenAddress, await elsewhere.getAddress()]) {
        await expect(token.setTrustedForwarder(bad)).to.be.revertedWithCustomError(token, "ERC7984ForwarderContextInvalidForwarder").withArgs(bad);
      }
      await expect(token.connect(relayer.signer).setTrustedForwarder(ZeroAddress))
        .to.be.revertedWithCustomError(token, "OwnableUnauthorizedAccount")
        .withArgs(relayer.address);
    });
  });

  // --- relayed calls -------------------------------------------------------------------------

  describe("relayed calls", function () {
    it("relays an encrypted-input transfer for a holder that never held gas", async function () {
      await expectNoGas(temp);
      const amount = input(temp, 100n);
      const { auth, receipt } = await relay(temp, encode(TRANSFER_INPUT, [carol.address, amount.amount, amount.data]));
      executed = auth;

      expect(receipt.from.toLowerCase()).to.equal(relayer.address.toLowerCase());
      const [transfer] = findEventsInReceipt(receipt, token, "ConfidentialTransfer");
      expect(transfer.args[0], "debited from temp").to.equal(temp.address);
      expect(transfer.args[1]).to.equal(carol.address);
      firstTransferred = transfer.args[2];
      const [ran] = findEventsInReceipt(receipt, forwarder, "AuthorizationExecuted");
      expect(ran.args[0]).to.equal(temp.address);
      expect(await forwarder.authorizationUsed(temp.address, auth.nonce)).to.equal(true);

      tempBalance -= 100n;
      carolBalance += 100n;
      expect(await balanceOf(temp)).to.equal(tempBalance);
      expect(await balanceOf(carol)).to.equal(carolBalance);
      await expectNoGas(temp, carol);
    });

    it("reverts a relayed encrypted input without the insert grant, leaving the nonce unused", async function () {
      const amount = input(temp, 1n);
      const auth = await authorize(temp, encode(TRANSFER_INPUT, [carol.address, amount.amount, amount.data]));
      // The relayer is tx.origin, and without temp's grant GCHandler refuses to validate temp's amount for the token.
      await expect(submit(auth))
        .to.be.revertedWithCustomError(GC_HANDLER_ERRORS, "ACLNotPermittedOnBehalf")
        .withArgs(temp.address, tokenAddress);
      expect(await forwarder.authorizationUsed(temp.address, auth.nonce)).to.equal(false);
    });

    it("relays a handle transfer with no insert grant, for a handle the token created", async function () {
      const { receipt } = await relay(temp, encode(TRANSFER_HANDLE, [carol.address, firstTransferred]), false);
      const [transfer] = findEventsInReceipt(receipt, token, "ConfidentialTransfer");
      expect(transfer.args[0]).to.equal(temp.address);
      tempBalance -= 100n;
      carolBalance += 100n;
      expect(await balanceOf(temp)).to.equal(tempBalance);
      expect(await balanceOf(carol)).to.equal(carolBalance);
    });

    it("refuses a relayed handle the token holds no rights on", async function () {
      const other = await hre.ethers.deployContract("ERC7984Mock", ["Other", "OTH", ""], alice.signer);
      await other.waitForDeployment();
      const receipt = await (await other.mint(temp.address, 5n)).wait();
      const [minted] = findEventsInReceipt(receipt, other, "ConfidentialTransfer");
      const foreign = minted.args[2];
      // temp holds persistent rights on it, but only the other token can use it.
      await expect(submit(await authorize(temp, encode(TRANSFER_HANDLE, [carol.address, foreign]))))
        .to.be.revertedWithCustomError(token, "ERC7984GaslessUnusableHandle")
        .withArgs(foreign);
    });

    it("refuses a relayed handle the signer holds no rights on", async function () {
      const carols = await token.confidentialBalanceOf(carol.address);
      await expect(submit(await authorize(temp, encode(TRANSFER_HANDLE, [relayer.address, carols]))))
        .to.be.revertedWithCustomError(token, "ERC7984UnauthorizedUseOfEncryptedAmount")
        .withArgs(carols, temp.address);
    });

    it("relays setOperator, then a transfer by that operator, both gasless", async function () {
      const until = (await now()) + 3600n;
      const { receipt } = await relay(temp, encode("setOperator", [carol.address, until]), false);
      const [set] = findEventsInReceipt(receipt, token, "OperatorSet");
      expect(set.args[0]).to.equal(temp.address);
      expect(set.args[1]).to.equal(carol.address);
      expect(await token.isOperator(temp.address, carol.address)).to.equal(true);

      // carol's own input: the operator's, not the holder's.
      const amount = input(carol, 50n);
      const pulled = await relay(carol, encode(TRANSFER_FROM_INPUT, [temp.address, carol.address, amount.amount, amount.data]));
      const [transfer] = findEventsInReceipt(pulled.receipt, token, "ConfidentialTransfer");
      expect(transfer.args[0]).to.equal(temp.address);
      expect(transfer.args[1]).to.equal(carol.address);
      tempBalance -= 50n;
      carolBalance += 50n;
      expect(await balanceOf(temp)).to.equal(tempBalance);
      expect(await balanceOf(carol)).to.equal(carolBalance);
      await expectNoGas(temp, carol);
    });

    it("relays transferAndCall: the receiver sees the signer as operator", async function () {
      const amount = input(temp, 30n);
      const { receipt } = await relay(temp, encode(TRANSFER_AND_CALL_INPUT, [receiverAddress, amount.amount, amount.data, "0x1234"]));
      const [received] = findEventsInReceipt(receipt, receiver, "Received");
      expect(received.args[0], "operator").to.equal(temp.address);
      expect(received.args[1], "from").to.equal(temp.address);
      expect(received.args[3]).to.equal("0x1234");
      tempBalance -= 30n;
      expect(await balanceOf(temp)).to.equal(tempBalance);
    });
  });

  // --- authorizations ------------------------------------------------------------------------

  describe("authorizations", function () {
    it("cover the whole calldata: a relayer cannot change the recipient", async function () {
      const amount = input(temp, 1n);
      const auth = await authorize(temp, encode(TRANSFER_INPUT, [carol.address, amount.amount, amount.data]));
      const swapped = encode(TRANSFER_INPUT, [relayer.address, amount.amount, amount.data]);
      await expect(submit(auth, await insertGrant(temp), swapped))
        .to.be.revertedWithCustomError(forwarder, "ERC7984ForwarderInvalidSignature")
        .withArgs(temp.address);
    });

    it("run once", async function () {
      await expect(submit(executed, await insertGrant(temp)))
        .to.be.revertedWithCustomError(forwarder, "ERC7984ForwarderNonceUsed")
        .withArgs(temp.address, executed.nonce);
    });
  });

  // --- what a forwarded call cannot do ---------------------------------------------------------

  describe("limits", function () {
    it("a forwarded call never accepts tx.origin's input: the relayer's own ciphertext is refused", async function () {
      // The token accepts tx.origin inputs on direct calls; forwarded, tx.origin is the relayer.
      const relayers = input(relayer, 1n);
      await expect(submit(await authorize(temp, encode(TRANSFER_INPUT, [carol.address, relayers.amount, relayers.data]))))
        .to.be.revertedWithCustomError(token, "ERC7984UnauthorizedInputOwner")
        .withArgs(relayer.address, temp.address);
    });

    it("a receiver callback cannot use the signer's insert grant", async function () {
      await (await receiver.setMode(RECEIVER_CALL_THEN_REJECT)).wait();
      await (await receiver.setSink(tokenAddress)).wait();
      const smuggled = input(temp, 1n);
      await (await receiver.setCallData(encode(TRANSFER_INPUT, [receiverAddress, smuggled.amount, smuggled.data]))).wait();

      // The grant is live when the callback runs, but the callback's caller is the receiver and tx.origin the
      // relayer, so temp's input is refused.
      const amount = input(temp, 1n);
      const auth = await authorize(temp, encode(TRANSFER_AND_CALL_INPUT, [receiverAddress, amount.amount, amount.data, "0x"]));
      await expect(submit(auth, await insertGrant(temp)))
        .to.be.revertedWithCustomError(token, "ERC7984UnauthorizedInputOwner")
        .withArgs(temp.address, receiverAddress);
      await (await receiver.setMode(0)).wait();
    });

    it("owner functions refuse forwarded calls, even ones the owner signed", async function () {
      for (const data of [
        encode("setTrustedForwarder", [ZeroAddress]),
        encode("transferOwnership", [relayer.address]),
        encode("renounceOwnership", []),
      ]) {
        await expect(submit(await authorize(alice, data))).to.be.revertedWithCustomError(token, "ERC7984ForwarderContextForwardedCall");
      }
      expect(await token.owner()).to.equal(alice.address);

      // Ownable2Step's acceptOwnership checks the pending owner without _checkOwner, so it is guarded on its own.
      await (await token.transferOwnership(carol.address)).wait();
      await expect(submit(await authorize(carol, encode("acceptOwnership", [])))).to.be.revertedWithCustomError(
        token,
        "ERC7984ForwarderContextForwardedCall"
      );
      expect(await token.owner()).to.equal(alice.address);
      expect(await token.pendingOwner()).to.equal(carol.address);
      await (await token.transferOwnership(ZeroAddress)).wait();
    });

    it("only the forwarder consumes an insert grant", async function () {
      const grant = await insertGrant(temp);
      await expect(token.connect(relayer.signer).consumeInsertGrant(grant.nonce, grant.signature)).to.be.revertedWithCustomError(
        token,
        "ERC7984ForwarderContextOnlyForwarder"
      );
    });

    it("the forwarder stops once the token no longer trusts it", async function () {
      await (await token.setTrustedForwarder(ZeroAddress)).wait();
      const auth = await authorize(temp, encode("setOperator", [carol.address, 0n]));
      await expect(submit(auth)).to.be.revertedWithCustomError(forwarder, "ERC7984ForwarderUntrusted").withArgs(tokenAddress);
      await (await token.setTrustedForwarder(forwarderAddress)).wait();
    });
  });
});
