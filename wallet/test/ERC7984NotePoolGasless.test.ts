/**
 * ERC7984NotePoolGasless (contracts/notes/extensions/ERC7984NotePoolGasless.sol) and ERC7984Forwarder,
 * through ERC7984NotePoolGaslessMock. A relayer pays for a temporary account that never holds gas. Needs a Bubble
 * environment with off-chain note burns and an HTTP proxy with the /burn-note route: the chain's (`defaultProxyUrl`, the
 * testnet proxy on Arbitrum Sepolia), or another one set by PROXY_URL.
 *
 *   npx hardhat test test/ERC7984NotePoolGasless.test.ts --network sepolia-arbitrum
 */
import { expect } from "chai";
import hre from "hardhat";
import { Contract, Wallet, ZeroAddress, ZeroHash } from "ethers";
import dotenv from "dotenv";

import {
  decryptMultipleValuesViaProxy,
  decryptValueViaProxy,
  defaultProxyUrl,
  getUserKeyViaProxy,
} from "./helpers/bubbleCryptoTransport";
import { erc7984Input } from "./helpers/erc7984";
import { BurnedNote, burnNoteViaProxy } from "./helpers/noteBurn";
import { signCancelAuthorization, signExecuteWithAuthorization, signTransientInsertPermission } from "./helpers/gaslessAuth";
import {
  buildUnsignedItUint256,
  DELAY_MPC_EXTENDED_MS,
  delay,
  ERC1967_PROXY_FQN,
  findEventsInReceipt,
  getGcAclAddress,
  getGcAclContract,
} from "./helpers/testHelpers";

dotenv.config();

const PROXY_URL = process.env.PROXY_URL || defaultProxyUrl(hre.network.config.chainId ?? 0);
/** The forwarder's EIP-712 domain name: the deployer names it after its target. */
const DOMAIN_NAME = "Confidential Note Pool";
/** Blocks before a new note's x and y are released to its owner. */
const NOTE_CONFIRMATIONS = 5;
/** The fewest confirmations the test implementation accepts. */
const MIN_NOTE_CONFIRMATIONS = 2;
/**
 * GCHandler's error for a ciphertext validated while someone other than its owner is `tx.origin`, without the owner's
 * insert grant. Only its ABI is used.
 */
const GC_HANDLER_ERRORS = new Contract(ZeroAddress, ["error ACLNotPermittedOnBehalf(address userAddress, address permitter)"]);
const TRANSFER_AND_CALL = "confidentialTransferAndCall(address,bytes32,bytes,bytes)";

type NoteSecret = { x: bigint; y: bigint; q: bigint; amount: bigint };
type MintedHandles = { owner: string; x: bigint; y: bigint; q: bigint };
type Party = { signer: any; address: string; key: Buffer };
type Authorization = Awaited<ReturnType<typeof signExecuteWithAuthorization>>;

describe("ERC7984NotePoolGasless", function () {
  this.timeout(2_400_000);

  let alice: Party; // pool owner and depositor
  let relayer: any; // pays the gas of every relayed call
  let temp: Party; // spends through the relayer, never holds gas
  let carol: Party; // recipient
  let dave: Party; // redeem recipient
  let chainId: number;

  let token: any;
  let pool: any;
  let poolAddress: string;
  let forwarder: any;
  let forwarderAddress: string;

  /** The note alice hands to T, and the handles of its mint (none may appear in T's transactions). */
  let handed: NoteSecret;
  let handedMint: MintedHandles;
  let tempChange: NoteSecret;
  let tempChangeBurned: BurnedNote;
  /** An authorization that ran, to replay. */
  let executed: Authorization;

  before(async function () {
    const network = await hre.ethers.provider.getNetwork();
    if (network.chainId === 31337n || !process.env.MNEMONIC) {
      this.skip();
    }
    chainId = Number(network.chainId);
    const signers = await hre.ethers.getSigners();
    relayer = signers[1] ?? Wallet.createRandom().connect(hre.ethers.provider);
    if ((await hre.ethers.provider.getBalance(relayer.address)) < hre.ethers.parseEther("0.001")) {
      await (await signers[0].sendTransaction({ to: relayer.address, value: hre.ethers.parseEther("0.003") })).wait();
    }
    alice = await party(signers[0]);
    temp = await party(Wallet.createRandom().connect(hre.ethers.provider));
    carol = await party(Wallet.createRandom().connect(hre.ethers.provider));
    dave = await party(Wallet.createRandom().connect(hre.ethers.provider));

    token = await hre.ethers.deployContract("ERC7984Mock", ["Confidential", "cTKN", ""], alice.signer);
    await token.waitForDeployment();
    await (await token.mint(alice.address, 1000n)).wait();

    const implementation = await hre.ethers.deployContract("ERC7984NotePoolGaslessMock", [MIN_NOTE_CONFIRMATIONS], alice.signer);
    await implementation.waitForDeployment();
    const initData = implementation.interface.encodeFunctionData("initialize", [await token.getAddress(), alice.address, NOTE_CONFIRMATIONS]);
    const proxy = await hre.ethers.deployContract(ERC1967_PROXY_FQN, [await implementation.getAddress(), initData], alice.signer);
    await proxy.waitForDeployment();
    poolAddress = await proxy.getAddress();
    pool = await hre.ethers.getContractAt("ERC7984NotePoolGaslessMock", poolAddress, alice.signer);

    forwarder = await hre.ethers.deployContract("ERC7984Forwarder", [poolAddress, DOMAIN_NAME], alice.signer);
    await forwarder.waitForDeployment();
    forwarderAddress = await forwarder.getAddress();
    await (await pool.setTrustedForwarder(forwarderAddress)).wait();
  });

  // --- helpers -------------------------------------------------------------------------------

  async function party(signer: any): Promise<Party> {
    // Onboarding is an off-chain call: no transaction, no gas.
    return { signer, address: signer.address, key: await getUserKeyViaProxy(signer, PROXY_URL) };
  }

  async function afterMpc() {
    await delay(DELAY_MPC_EXTENDED_MS);
  }

  function minted(receipt: any): MintedHandles[] {
    return findEventsInReceipt(receipt, pool, "NoteMinted").map((e: any) => ({
      owner: e.args[0],
      x: BigInt(e.args[1]),
      y: BigInt(e.args[2]),
      q: BigInt(e.args[3]),
    }));
  }

  function mintedTo(receipt: any, owner: string): MintedHandles[] {
    return minted(receipt).filter((m) => m.owner.toLowerCase() === owner.toLowerCase());
  }

  async function open(handles: MintedHandles, owner: Party): Promise<NoteSecret> {
    const [x, y, q] = await decryptMultipleValuesViaProxy([handles.x, handles.y, handles.q], owner.signer, owner.key, PROXY_URL);
    return { x, y, q, amount: q };
  }

  /** `note` burned off-chain for `spender` (BurnNote): an off-chain request the spender signs, so no gas. */
  async function burned(note: NoteSecret, spender: Party): Promise<BurnedNote> {
    return burnNoteViaProxy({ signer: spender.signer, userAesKey: spender.key, note, token: poolAddress, chainId, proxyUrl: PROXY_URL });
  }

  /** A burned note with no signatures, for calls refused before any burn is checked. */
  function unburned(note: NoteSecret): BurnedNote {
    return { y: note.y, qBurned: ZeroHash, signatures: [] };
  }

  function amountArg(value: bigint, spender: Party) {
    return buildUnsignedItUint256({
      value,
      userAddress: spender.address,
      userAesKeyHex: spender.key.toString("hex"),
      contractAddress: poolAddress,
    });
  }

  async function now(): Promise<bigint> {
    return BigInt((await hre.ethers.provider.getBlock("latest"))!.timestamp);
  }

  /** `from`'s EIP-712 authorization to run `data` on the pool. */
  async function authorize(from: Party, data: string, window: { validAfter?: bigint; validBefore?: bigint } = {}) {
    return signExecuteWithAuthorization({
      signer: from.signer,
      forwarder: forwarderAddress,
      tokenName: DOMAIN_NAME,
      chainId,
      from: from.address,
      data,
      validAfter: window.validAfter,
      validBefore: window.validBefore ?? (await now()) + 3600n,
    });
  }

  /** `from`'s GCACL insert grant for the pool, at its current nonce. */
  async function insertGrant(from: Party) {
    const gcAcl = await getGcAclContract(hre, relayer);
    return signTransientInsertPermission({
      signer: from.signer,
      user: from.address,
      token: poolAddress,
      chainId,
      gcAcl: getGcAclAddress(chainId),
      nonce: await gcAcl.transientInsertNonce(from.address),
    });
  }

  /** The relayer submits `auth`, with `grant` if given. Returns the transaction promise. */
  function submit(auth: Authorization, grant?: { nonce: bigint; signature: string }, data = auth.data) {
    return forwarder
      .connect(relayer)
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

  /** `from` signs a call and its insert grant; the relayer submits both. */
  async function relay(from: Party, data: string) {
    const auth = await authorize(from, data);
    const grant = await insertGrant(from);
    const receipt = await (await submit(auth, grant)).wait();
    return { auth, receipt };
  }

  function encode(fn: string, args: unknown[]) {
    return pool.interface.encodeFunctionData(fn, args);
  }

  /**
   * Fails if alice's address or a handle of the note she handed over appears in the transaction's calldata or logs.
   * The relayer here is the test's own second account.
   */
  async function expectNoTraceOfAlice(receipt: any) {
    const tx = await hre.ethers.provider.getTransaction(receipt.hash);
    const needles: Array<[string, string]> = [
      ["alice address", alice.address.slice(2).toLowerCase()],
      ...[handedMint.x, handedMint.y, handedMint.q].map((h, i): [string, string] => [`mint handle ${i}`, h.toString(16).padStart(64, "0")]),
    ];
    for (const [label, needle] of needles) {
      expect(tx!.data.toLowerCase().includes(needle), `${label} in calldata`).to.equal(false);
      for (const log of receipt.logs) {
        expect((log.topics.join("") + log.data).toLowerCase().includes(needle), `${label} in a log of ${log.address}`).to.equal(false);
      }
    }
  }

  // --- forwarder setup -----------------------------------------------------------------------

  describe("trusted forwarder", function () {
    it("trusts the forwarder bound to it", async function () {
      expect(await pool.trustedForwarder()).to.equal(forwarderAddress);
      expect(await pool.isTrustedForwarder(forwarderAddress)).to.equal(true);
      expect(await pool.isTrustedForwarder(ZeroAddress)).to.equal(false);
      expect(await forwarder.targetContract()).to.equal(poolAddress);
    });

    it("refuses an account without code, itself, and a forwarder of another pool", async function () {
      const elsewhere = await hre.ethers.deployContract("ERC7984Forwarder", [alice.address, "Elsewhere"], alice.signer);
      await elsewhere.waitForDeployment();
      for (const bad of [carol.address, poolAddress, await elsewhere.getAddress()]) {
        await expect(pool.setTrustedForwarder(bad)).to.be.revertedWithCustomError(pool, "ERC7984ForwarderContextInvalidForwarder").withArgs(bad);
      }
      await expect(pool.connect(relayer).setTrustedForwarder(ZeroAddress))
        .to.be.revertedWithCustomError(pool, "OwnableUnauthorizedAccount")
        .withArgs(relayer.address);
    });
  });

  // --- relayed spends ------------------------------------------------------------------------

  describe("relayed spends", function () {
    it("still runs direct calls as the caller", async function () {
      const input = erc7984Input({ value: 100n, owner: alice.address, ownerAesKey: alice.key, token: await token.getAddress() });
      const depositReceipt = await (await token[TRANSFER_AND_CALL](poolAddress, input.amount, input.data, "0x")).wait();
      await afterMpc();
      const note = await open(mintedTo(depositReceipt, alice.address)[0], alice);

      const receipt = await (await pool.split([await burned(note, alice)], amountArg(60n, alice))).wait();
      await afterMpc();
      const [spent] = findEventsInReceipt(receipt, pool, "NoteSpent");
      expect(spent.args[0]).to.equal(alice.address);
      const [part] = mintedTo(receipt, alice.address);
      handedMint = part;
      handed = await open(part, alice); // handed to T inside alice's wallet
      expect(handed.amount).to.equal(60n);
    });

    it("relays a transfer for a temporary account that never held gas, with no trace of alice", async function () {
      expect(await hre.ethers.provider.getBalance(temp.address)).to.equal(0n);
      const { auth, receipt } = await relay(temp, encode("transfer", [[await burned(handed, temp)], amountArg(45n, temp), carol.address]));
      executed = auth;
      await afterMpc();

      expect(receipt.from.toLowerCase()).to.equal(relayer.address.toLowerCase());
      expect(await hre.ethers.provider.getBalance(temp.address)).to.equal(0n);
      const [spent] = findEventsInReceipt(receipt, pool, "NoteSpent");
      expect(spent.args[0], "spent as T").to.equal(temp.address);
      const [ran] = findEventsInReceipt(receipt, forwarder, "AuthorizationExecuted");
      expect(ran.args[0]).to.equal(temp.address);
      expect(await forwarder.authorizationUsed(temp.address, auth.nonce)).to.equal(true);
      await expectNoTraceOfAlice(receipt);

      expect((await open(mintedTo(receipt, carol.address)[0], carol)).amount).to.equal(45n);
      tempChange = await open(mintedTo(receipt, temp.address)[0], temp);
      expect(tempChange.amount).to.equal(15n);
      const gcAcl = await getGcAclContract(hre, relayer);
      const toCarol = mintedTo(receipt, carol.address)[0];
      for (const h of [toCarol.x, toCarol.y, toCarol.q]) {
        expect(await gcAcl.isPermitted(h, alice.address), "alice on carol's note").to.equal(false);
      }
    });

    it("relays a redeem to a confidential balance", async function () {
      const { receipt } = await relay(temp, encode("redeem", [[await burned(tempChange, temp)], amountArg(10n, temp), dave.address]));
      await afterMpc();
      const [redeemed] = findEventsInReceipt(receipt, pool, "Redeemed");
      expect(redeemed.args[0]).to.equal(temp.address);
      expect(redeemed.args[1]).to.equal(dave.address);
      expect(await decryptValueViaProxy(BigInt(await token.confidentialBalanceOf(dave.address)), dave.signer, dave.key, PROXY_URL)).to.equal(10n);
      expect(await hre.ethers.provider.getBalance(temp.address)).to.equal(0n);
      await expectNoTraceOfAlice(receipt);
      tempChange = await open(mintedTo(receipt, temp.address)[0], temp);
      expect(tempChange.amount).to.equal(5n);
    });

    it("reverts a relayed spend whose amount comes without the insert grant, leaving everything unspent", async function () {
      tempChangeBurned = await burned(tempChange, temp);
      const auth = await authorize(temp, encode("split", [[tempChangeBurned], amountArg(1n, temp)]));
      // The relayer is tx.origin, and without T's grant GCHandler refuses to validate T's amount for the pool.
      await expect(submit(auth))
        .to.be.revertedWithCustomError(GC_HANDLER_ERRORS, "ACLNotPermittedOnBehalf")
        .withArgs(temp.address, poolAddress);
      expect(await forwarder.authorizationUsed(temp.address, auth.nonce)).to.equal(false);
      expect(await pool.isSpent(tempChange.y), "the note was not spent").to.equal(false);
    });

    it("relays a merge with no insert grant: the notes are burned off-chain, so nothing is encrypted on-chain", async function () {
      // The same signed burn as the reverted split: a revert spent nothing, so it is still good.
      const auth = await authorize(temp, encode("merge", [[tempChangeBurned]]));
      const receipt = await (await submit(auth)).wait();
      await afterMpc();
      expect(await pool.isSpent(tempChange.y)).to.equal(true);
      tempChange = await open(mintedTo(receipt, temp.address)[0], temp);
      expect(tempChange.amount).to.equal(5n);
      expect(await hre.ethers.provider.getBalance(temp.address)).to.equal(0n);
    });
  });

  // --- authorizations ------------------------------------------------------------------------

  describe("authorizations", function () {
    it("cover the whole calldata: a relayer cannot change the recipient", async function () {
      const signed = encode("transfer", [[unburned(tempChange)], amountArg(1n, temp), carol.address]);
      const swapped = encode("transfer", [[unburned(tempChange)], amountArg(1n, temp), relayer.address]);
      const auth = await authorize(temp, signed);
      await expect(submit(auth, await insertGrant(temp), swapped))
        .to.be.revertedWithCustomError(forwarder, "ERC7984ForwarderInvalidSignature")
        .withArgs(temp.address);
    });

    it("run once", async function () {
      await expect(submit(executed, await insertGrant(temp)))
        .to.be.revertedWithCustomError(forwarder, "ERC7984ForwarderNonceUsed")
        .withArgs(temp.address, executed.nonce);
    });

    it("run only inside their window", async function () {
      const data = encode("merge", [[unburned(tempChange)]]);
      const t = await now();
      const expired = await authorize(temp, data, { validBefore: t - 1n });
      await expect(submit(expired)).to.be.revertedWithCustomError(forwarder, "ERC7984ForwarderExpired");
      const early = await authorize(temp, data, { validAfter: t + 3600n, validBefore: t + 7200n });
      await expect(submit(early)).to.be.revertedWithCustomError(forwarder, "ERC7984ForwarderNotYetValid");
    });

    it("can be cancelled by a signature the relayer submits", async function () {
      const auth = await authorize(temp, encode("merge", [[unburned(tempChange)]]));
      const signature = await signCancelAuthorization({
        signer: temp.signer,
        forwarder: forwarderAddress,
        tokenName: DOMAIN_NAME,
        chainId,
        authorizer: temp.address,
        nonce: auth.nonce,
      });
      await (await forwarder.connect(relayer).cancelAuthorizationWithSig(temp.address, auth.nonce, signature)).wait();
      await expect(submit(auth, await insertGrant(temp)))
        .to.be.revertedWithCustomError(forwarder, "ERC7984ForwarderNonceUsed")
        .withArgs(temp.address, auth.nonce);
    });

    it("cannot come from the pool or the forwarder", async function () {
      const auth = await authorize(temp, encode("merge", [[unburned(tempChange)]]));
      for (const bad of [poolAddress, forwarderAddress, ZeroAddress]) {
        await expect(
          forwarder.connect(relayer).executeWithAuthorization(bad, auth.data, 0n, auth.validBefore, auth.nonce, auth.signature, 0n, "0x")
        )
          .to.be.revertedWithCustomError(forwarder, "ERC7984ForwarderInvalidSigner")
          .withArgs(bad);
      }
    });
  });

  // --- what a forwarded call cannot do ---------------------------------------------------------

  describe("limits", function () {
    it("owner functions refuse forwarded calls, even ones the owner signed", async function () {
      const next = await hre.ethers.deployContract("ERC7984NotePoolGaslessMock", [MIN_NOTE_CONFIRMATIONS], alice.signer);
      await next.waitForDeployment();
      for (const data of [
        encode("recoverSurplus", [alice.address]),
        encode("setNoteConfirmations", [NOTE_CONFIRMATIONS]),
        encode("setTrustedForwarder", [ZeroAddress]),
        encode("upgradeToAndCall", [await next.getAddress(), "0x"]),
        encode("transferOwnership", [relayer.address]),
        encode("acceptOwnership", []),
      ]) {
        await expect(submit(await authorize(alice, data))).to.be.revertedWithCustomError(
          pool,
          "ERC7984ForwarderContextForwardedCall"
        );
      }
    });

    it("only the forwarder consumes an insert grant", async function () {
      const grant = await insertGrant(temp);
      await expect(pool.connect(relayer).consumeInsertGrant(grant.nonce, grant.signature)).to.be.revertedWithCustomError(
        pool,
        "ERC7984ForwarderContextOnlyForwarder"
      );
    });

    it("a forwarded call cannot pose as the asset's deposit hook", async function () {
      const data = encode("onConfidentialTransferReceived", [temp.address, temp.address, "0x" + "00".repeat(31) + "01", "0x"]);
      await expect(submit(await authorize(temp, data)))
        .to.be.revertedWithCustomError(pool, "ERC7984NotePoolUnsupportedToken")
        .withArgs(forwarderAddress);
    });

    it("the forwarder stops once the pool no longer trusts it", async function () {
      await (await pool.setTrustedForwarder(ZeroAddress)).wait();
      const auth = await authorize(temp, encode("merge", [[unburned(tempChange)]]));
      await expect(submit(auth, await insertGrant(temp)))
        .to.be.revertedWithCustomError(forwarder, "ERC7984ForwarderUntrusted")
        .withArgs(poolAddress);
      await (await pool.setTrustedForwarder(forwarderAddress)).wait();
    });
  });
});
