/**
 * ERC7984NotePool (contracts/notes/ERC7984NotePool.sol) through ERC7984NotePoolMock, which only adds reveals of the
 * outstanding total and the backing. Needs a Bubble environment with off-chain note burns and an HTTP
 * proxy with the /burn-note route: the chain's (`defaultProxyUrl`, the testnet proxy on Arbitrum Sepolia), or another
 * one set by PROXY_URL.
 *
 *   npx hardhat test test/ERC7984NotePool.test.ts --network sepolia-arbitrum
 */
import { expect } from "chai";
import hre from "hardhat";
import { AbiCoder, Contract, HDNodeWallet, Wallet, ZeroAddress, ZeroHash } from "ethers";
import dotenv from "dotenv";

import { decryptMultipleValuesViaProxy, decryptValueViaProxy, getUserKeyViaProxy, defaultProxyUrl } from "./helpers/bubbleCryptoTransport";
import { erc7984Input, waitForUnwrapSettlement } from "./helpers/erc7984";
import { BurnedNote, burnNoteViaProxy } from "./helpers/noteBurn";
import {
  buildUnsignedItUint256,
  DELAY_MPC_EXTENDED_MS,
  delay,
  ERC1967_PROXY_FQN,
  findEventsInReceipt,
  getGcAclContract,
} from "./helpers/testHelpers";

dotenv.config();

const PROXY_URL = process.env.PROXY_URL || defaultProxyUrl(hre.network.config.chainId ?? 0);
const SETTLE_TIMEOUT_MS = 180_000;
/** Blocks before a new note's x and y are released to its owner. */
const NOTE_CONFIRMATIONS = 5;
/** The fewest confirmations the test implementation accepts. */
const MIN_NOTE_CONFIRMATIONS = 2;
const TRANSFER_AND_CALL = "confidentialTransferAndCall(address,bytes32,bytes,bytes)";
const TRANSFER_INPUT = "confidentialTransfer(address,bytes32,bytes)";
/**
 * The verifier's errors, which the pool passes up; only their ABI is used. A signature over another digest recovers
 * to an address that is no MPC signer (InvalidSigner); signers that fall short of the threshold give
 * InvalidNoteSignatures.
 */
const GC_VERIFIER_ERRORS = new Contract(ZeroAddress, [
  "error InvalidSigner(address invalidSigner)",
  "error InvalidNoteSignatures(uint128 y)",
]);

/** A note's plaintext, as its owner keeps it off-chain. `amount` is `q`, the note's amount. */
type NoteSecret = { x: bigint; y: bigint; q: bigint; amount: bigint };
/** The handles of a NoteMinted event. */
type MintedHandles = { owner: string; x: bigint; y: bigint; q: bigint };

type Party = { signer: Wallet | HDNodeWallet | any; address: string; key: Buffer };

describe("ERC7984NotePool", function () {
  this.timeout(3_600_000);

  let alice: Party;
  let bob: Party;
  let carol: Party; // redeem recipient, never sends a transaction
  let dave: Party; // surplus recipient, never sends a transaction

  let token: any;
  let tokenAddress: string;
  let pool: any;
  let poolAddress: string;

  /** Expected outstanding total of `pool`, tracked alongside the tests. */
  let expectedOutstanding = 0n;
  let chainId: number;

  before(async function () {
    const network = await hre.ethers.provider.getNetwork();
    if (network.chainId === 31337n || !process.env.MNEMONIC) {
      this.skip();
    }
    chainId = Number(network.chainId);

    const signers = await hre.ethers.getSigners();
    const bobSigner = signers[1] ?? Wallet.createRandom().connect(hre.ethers.provider);
    if ((await hre.ethers.provider.getBalance(bobSigner.address)) < hre.ethers.parseEther("0.0002")) {
      await (await signers[0].sendTransaction({ to: bobSigner.address, value: hre.ethers.parseEther("0.002") })).wait();
    }
    alice = await party(signers[0]);
    bob = await party(bobSigner);
    carol = await party(Wallet.createRandom().connect(hre.ethers.provider));
    dave = await party(Wallet.createRandom().connect(hre.ethers.provider));

    token = await hre.ethers.deployContract("ERC7984Mock", ["Confidential", "cTKN", ""], alice.signer);
    await token.waitForDeployment();
    tokenAddress = await token.getAddress();
    await (await token.mint(alice.address, 1000n)).wait();

    pool = await deployPool(tokenAddress);
    poolAddress = await pool.getAddress();
  });

  // --- helpers -------------------------------------------------------------------------------

  async function party(signer: any): Promise<Party> {
    // Onboarding is an off-chain call: no transaction, no gas.
    return { signer, address: signer.address, key: await getUserKeyViaProxy(signer, PROXY_URL) };
  }

  async function deployPool(asset: string) {
    const implementation = await hre.ethers.deployContract("ERC7984NotePoolMock", [MIN_NOTE_CONFIRMATIONS], alice.signer);
    await implementation.waitForDeployment();
    const initData = implementation.interface.encodeFunctionData("initialize", [asset, alice.address, NOTE_CONFIRMATIONS]);
    const proxy = await hre.ethers.deployContract(ERC1967_PROXY_FQN, [await implementation.getAddress(), initData], alice.signer);
    await proxy.waitForDeployment();
    return (await hre.ethers.getContractAt("ERC7984NotePoolMock", await proxy.getAddress(), alice.signer)) as any;
  }

  /** Lets the MPC network process the last transaction before anything it produced is decrypted. */
  async function afterMpc() {
    await delay(DELAY_MPC_EXTENDED_MS);
  }

  async function send(txPromise: Promise<any>) {
    return (await txPromise).wait();
  }

  /** Deposits `value` from `from`'s confidential balance in `asset`, minting the note to `owner` (default `from`). */
  async function deposit(from: Party, value: bigint, owner?: string, asset = token, to = poolAddress) {
    const input = erc7984Input({ value, owner: from.address, ownerAesKey: from.key, token: await asset.getAddress() });
    const callData = owner === undefined ? "0x" : AbiCoder.defaultAbiCoder().encode(["address"], [owner]);
    return send(asset.connect(from.signer)[TRANSFER_AND_CALL](to, input.amount, input.data, callData));
  }

  function minted(receipt: any, p = pool): MintedHandles[] {
    return findEventsInReceipt(receipt, p, "NoteMinted").map((e: any) => ({
      owner: e.args[0],
      x: BigInt(e.args[1]),
      y: BigInt(e.args[2]),
      q: BigInt(e.args[3]),
    }));
  }

  function mintedTo(receipt: any, owner: string, p = pool): MintedHandles[] {
    return minted(receipt, p).filter((m) => m.owner.toLowerCase() === owner.toLowerCase());
  }

  /** Decrypts a minted note as its owner. */
  async function open(handles: MintedHandles, owner: Party): Promise<NoteSecret> {
    const [x, y, q] = await decryptMultipleValuesViaProxy([handles.x, handles.y, handles.q], owner.signer, owner.key, PROXY_URL);
    return { x, y, q, amount: q };
  }

  /** `note` burned off-chain for `spender` under the key of pool `p` (BurnNote), ready to spend there. */
  async function burned(note: NoteSecret, spender: Party, p = poolAddress): Promise<BurnedNote> {
    return burnNoteViaProxy({ signer: spender.signer, userAesKey: spender.key, note, token: p, chainId, proxyUrl: PROXY_URL });
  }

  /** A burned note with no signatures, for calls that revert before any burn is checked. */
  function unburned(note: NoteSecret): BurnedNote {
    return { y: note.y, qBurned: ZeroHash, signatures: [] };
  }

  function amountArg(value: bigint, spender: Party, p = poolAddress) {
    return buildUnsignedItUint256({
      value,
      userAddress: spender.address,
      userAesKeyHex: spender.key.toString("hex"),
      contractAddress: p,
    });
  }

  async function decrypt(handle: bigint | string, as: Party): Promise<bigint> {
    const h = BigInt(handle);
    return h === 0n ? 0n : decryptValueViaProxy(h, as.signer, as.key, PROXY_URL);
  }

  async function balanceOf(asset: any, account: Party): Promise<bigint> {
    return decrypt(await asset.confidentialBalanceOf(account.address), account);
  }

  async function outstanding(p = pool): Promise<bigint> {
    await send(p.connect(alice.signer).revealOutstanding());
    await afterMpc();
    return decrypt(await p.confidentialOutstanding(), alice);
  }

  async function backing(p = pool, asset = token): Promise<bigint> {
    await send(p.connect(alice.signer).revealBacking());
    await afterMpc();
    return decrypt(await asset.confidentialBalanceOf(await p.getAddress()), alice);
  }

  /** Deposits `value` for `owner` and returns the opened note. */
  async function depositNote(from: Party, value: bigint, owner: Party = from): Promise<NoteSecret> {
    const receipt = await deposit(from, value, owner === from ? undefined : owner.address);
    await afterMpc();
    expectedOutstanding += value;
    return open(mintedTo(receipt, owner.address)[0], owner);
  }

  // --- setup ---------------------------------------------------------------------------------

  describe("setup", function () {
    it("starts with its asset, owner, confirmations, its own key and an outstanding total of zero", async function () {
      expect(await pool.asset()).to.equal(tokenAddress);
      expect(await pool.owner()).to.equal(alice.address);
      expect(await pool.MAX_NOTES_PER_CALL()).to.equal(10n);
      expect(await pool.noteConfirmations()).to.equal(BigInt(NOTE_CONFIRMATIONS));
      expect(await pool.minNoteConfirmations()).to.equal(BigInt(MIN_NOTE_CONFIRMATIONS));
      // Bubble burns the pool's notes under this key, and refuses one the pool holds no rights on.
      const key: bigint = await pool.tokenKeyHandle();
      expect(key).to.not.equal(0n);
      const gcAcl = await getGcAclContract(hre, alice.signer);
      expect(await gcAcl.isPermitted(key, poolAddress), "pool holds its key").to.equal(true);
      expect(await gcAcl.isPermitted(key, alice.address), "nobody else does").to.equal(false);
      expect(await outstanding()).to.equal(0n);
    });

    it("cannot be initialized again, nor its implementation at all", async function () {
      await expect(pool.initialize(tokenAddress, alice.address, NOTE_CONFIRMATIONS)).to.be.revertedWithCustomError(
        pool,
        "InvalidInitialization"
      );
      const implementation = await hre.ethers.deployContract("ERC7984NotePoolMock", [MIN_NOTE_CONFIRMATIONS], alice.signer);
      await implementation.waitForDeployment();
      await expect(implementation.initialize(tokenAddress, alice.address, NOTE_CONFIRMATIONS)).to.be.revertedWithCustomError(
        implementation,
        "InvalidInitialization"
      );
    });

    it("lets only the owner change the confirmation count, never below the implementation's minimum", async function () {
      await expect(pool.connect(bob.signer).setNoteConfirmations(NOTE_CONFIRMATIONS + 1))
        .to.be.revertedWithCustomError(pool, "OwnableUnauthorizedAccount")
        .withArgs(bob.address);
      for (const tooLow of [0, MIN_NOTE_CONFIRMATIONS - 1]) {
        await expect(pool.setNoteConfirmations(tooLow))
          .to.be.revertedWithCustomError(pool, "ERC7984NotePoolConfirmationsTooLow")
          .withArgs(tooLow, MIN_NOTE_CONFIRMATIONS);
      }
      await expect(pool.setNoteConfirmations(MIN_NOTE_CONFIRMATIONS))
        .to.emit(pool, "NoteConfirmationsUpdated")
        .withArgs(MIN_NOTE_CONFIRMATIONS);
      await send(pool.setNoteConfirmations(NOTE_CONFIRMATIONS));
      expect(await pool.noteConfirmations()).to.equal(BigInt(NOTE_CONFIRMATIONS));
    });

    it("rejects a zero asset, and a confirmation count below the implementation's minimum", async function () {
      const implementation = await hre.ethers.deployContract("ERC7984NotePoolMock", [MIN_NOTE_CONFIRMATIONS], alice.signer);
      await implementation.waitForDeployment();
      const proxyFactory = await hre.ethers.getContractFactory(ERC1967_PROXY_FQN, alice.signer);
      const at = await implementation.getAddress();
      const iface = implementation.interface;
      await expect(
        proxyFactory.deploy(at, iface.encodeFunctionData("initialize", [ZeroAddress, alice.address, NOTE_CONFIRMATIONS]))
      ).to.be.revertedWithCustomError(implementation, "ERC7984NotePoolInvalidAsset");
      await expect(
        proxyFactory.deploy(
          at,
          iface.encodeFunctionData("initialize", [tokenAddress, alice.address, MIN_NOTE_CONFIRMATIONS - 1])
        )
      )
        .to.be.revertedWithCustomError(implementation, "ERC7984NotePoolConfirmationsTooLow")
        .withArgs(MIN_NOTE_CONFIRMATIONS - 1, MIN_NOTE_CONFIRMATIONS);
    });
  });

  // --- deposits ------------------------------------------------------------------------------

  let noteA: NoteSecret; // alice, 100
  let noteB: NoteSecret; // bob, 50

  describe("deposits", function () {
    it("mints a note from a confidential balance, the amount staying encrypted", async function () {
      const receipt = await deposit(alice, 100n);
      await afterMpc();
      expectedOutstanding += 100n;

      const [dep] = findEventsInReceipt(receipt, pool, "Deposited");
      expect(dep.args[0]).to.equal(alice.address);
      expect(dep.args[1]).to.equal(alice.address);
      const notes = minted(receipt);
      expect(notes).to.have.length(1);
      expect(notes[0].owner).to.equal(alice.address);

      // q is the owner's at once; x and y only once NOTE_CONFIRMATIONS blocks follow the mint.
      const gcAcl = await getGcAclContract(hre, alice.signer);
      const qRelease: bigint = await gcAcl.releaseBlock(notes[0].q, alice.address);
      expect(await gcAcl.releaseBlock(notes[0].x, alice.address), "x release block").to.equal(qRelease + BigInt(NOTE_CONFIRMATIONS));
      expect(await gcAcl.releaseBlock(notes[0].y, alice.address), "y release block").to.equal(qRelease + BigInt(NOTE_CONFIRMATIONS));

      noteA = await open(notes[0], alice);
      expect(noteA.amount).to.equal(100n);
      expect(await decrypt(dep.args[2], alice), "Deposited amount handle").to.equal(100n);
      expect(await balanceOf(token, alice)).to.equal(900n);
      expect(await outstanding()).to.equal(expectedOutstanding);
      expect(await backing()).to.equal(expectedOutstanding);
    });

    it("mints the note to the owner named in callData", async function () {
      const receipt = await deposit(alice, 50n, bob.address);
      await afterMpc();
      expectedOutstanding += 50n;

      const [dep] = findEventsInReceipt(receipt, pool, "Deposited");
      expect(dep.args[0]).to.equal(alice.address);
      expect(dep.args[1]).to.equal(bob.address);
      const [note] = mintedTo(receipt, bob.address);
      noteB = await open(note, bob);
      expect(noteB.amount).to.equal(50n);
      const gcAcl = await getGcAclContract(hre, alice.signer);
      expect(await gcAcl.isPermitted(note.x, alice.address), "depositor cannot read the note").to.equal(false);
    });

    it("rejects deposit data that is not empty or an address, and the pool, its asset or zero as owner", async function () {
      const input = erc7984Input({ value: 1n, owner: alice.address, ownerAesKey: alice.key, token: tokenAddress });
      await expect(
        token[TRANSFER_AND_CALL](poolAddress, input.amount, input.data, "0x" + "11".repeat(16))
      ).to.be.revertedWithCustomError(pool, "ERC7984NotePoolInvalidDepositData");
      for (const bad of [poolAddress, tokenAddress, ZeroAddress]) {
        const callData = AbiCoder.defaultAbiCoder().encode(["address"], [bad]);
        await expect(token[TRANSFER_AND_CALL](poolAddress, input.amount, input.data, callData))
          .to.be.revertedWithCustomError(pool, "ERC7984NotePoolInvalidOwner")
          .withArgs(bad);
      }
    });

    it("takes deposits from its asset only", async function () {
      const other = await hre.ethers.deployContract("ERC7984Mock", ["Other", "OTH", ""], alice.signer);
      await other.waitForDeployment();
      await (await other.mint(alice.address, 10n)).wait();
      const input = erc7984Input({ value: 1n, owner: alice.address, ownerAesKey: alice.key, token: await other.getAddress() });
      await expect(other[TRANSFER_AND_CALL](poolAddress, input.amount, input.data, "0x"))
        .to.be.revertedWithCustomError(pool, "ERC7984NotePoolUnsupportedToken")
        .withArgs(await other.getAddress());
      await expect(pool.onConfidentialTransferReceived(alice.address, alice.address, "0x" + "00".repeat(31) + "01", "0x"))
        .to.be.revertedWithCustomError(pool, "ERC7984NotePoolUnsupportedToken")
        .withArgs(alice.address);
    });
  });

  // --- spends --------------------------------------------------------------------------------

  let part30: NoteSecret;
  let burnedA: BurnedNote;
  let change70: NoteSecret;
  let merged100: NoteSecret;
  let change60: NoteSecret;

  describe("spends", function () {
    it("splits a note into an amount and the change", async function () {
      burnedA = await burned(noteA, alice);
      const receipt = await send(pool.split([burnedA], amountArg(30n, alice)));
      await afterMpc();
      const [spent] = findEventsInReceipt(receipt, pool, "NoteSpent");
      expect(spent.args[0]).to.equal(alice.address);
      expect(spent.args[1]).to.equal(noteA.y);

      const [part, change] = mintedTo(receipt, alice.address);
      part30 = await open(part, alice);
      change70 = await open(change, alice);
      expect(part30.amount).to.equal(30n);
      expect(change70.amount).to.equal(70n);
      expect(await outstanding(), "spends leave the outstanding total").to.equal(expectedOutstanding);
    });

    it("refuses a note spent before, even with the very burn it was spent with", async function () {
      expect(await pool.isSpent(noteA.y)).to.equal(true);
      // The signed burn verifies again on every call (the verifier keeps no record); only the pool's own refuses it.
      await expect(pool.merge([burnedA]))
        .to.be.revertedWithCustomError(pool, "ERC7984NotePoolNoteAlreadySpent")
        .withArgs(noteA.y);
    });

    it("refuses a spent note that Bubble burns again: Bubble keeps no spent list, so it signs a second burn", async function () {
      // A wallet that lost its signed burn asks again with fresh ciphertexts. Bubble must sign it, and only the
      // pool's own record refuses the spend.
      const again = await burned(noteA, alice);
      expect(again.qBurned, "a fresh request gets fresh handles").to.not.equal(burnedA.qBurned);
      await expect(pool.merge([again]))
        .to.be.revertedWithCustomError(pool, "ERC7984NotePoolNoteAlreadySpent")
        .withArgs(noteA.y);
    });

    it("refuses the same note twice in one call, and the same signed burns spend once that call reverted", async function () {
      const b30 = await burned(part30, alice);
      const b70 = await burned(change70, alice);
      await expect(pool.merge([b30, b70, b30]))
        .to.be.revertedWithCustomError(pool, "ERC7984NotePoolNoteAlreadySpent")
        .withArgs(part30.y);
      expect(await pool.isSpent(part30.y), "the revert rolled the spend back").to.equal(false);

      const receipt = await send(pool.merge([b30, b70]));
      await afterMpc();
      merged100 = await open(minted(receipt)[0], alice);
      expect(merged100.amount).to.equal(100n);
    });

    it("cannot burn a note under another pool's key, and the note stays spendable in its own pool", async function () {
      // Each pool draws its own key; Bubble checks a note under the key of the pool the request names.
      const other = await deployPool(tokenAddress);
      // Bubble learns a new pool's key from the chain, some blocks behind the head; until then a burn under it
      // answers 404 (unknown handle), not 412.
      await afterMpc();
      let refused = "";
      try {
        await burned(merged100, alice, await other.getAddress());
      } catch (e: any) {
        refused = String(e.message);
      }
      expect(refused, "Bubble refuses the burn").to.match(/^HTTP 412/);

      const receipt = await send(pool.merge([await burned(merged100, alice)]));
      await afterMpc();
      merged100 = await open(minted(receipt)[0], alice);
      expect(merged100.amount, "still worth 100 here").to.equal(100n);
    });

    it("transfers part of a note to a recipient, who alone can read it", async function () {
      const receipt = await send(pool.transfer([await burned(merged100, alice)], amountArg(40n, alice), bob.address));
      await afterMpc();
      const [toBob] = mintedTo(receipt, bob.address);
      const [toAlice] = mintedTo(receipt, alice.address);
      expect((await open(toBob, bob)).amount).to.equal(40n);
      change60 = await open(toAlice, alice);
      expect(change60.amount).to.equal(60n);
      const gcAcl = await getGcAclContract(hre, alice.signer);
      expect(await gcAcl.isPermitted(toBob.x, alice.address), "sender cannot read the recipient's note").to.equal(false);
    });

    it("sends nothing when the notes fall short, and the change keeps everything", async function () {
      const receipt = await send(pool.transfer([await burned(change60, alice)], amountArg(500n, alice), bob.address));
      await afterMpc();
      expect((await open(mintedTo(receipt, bob.address)[0], bob)).amount).to.equal(0n);
      change60 = await open(mintedTo(receipt, alice.address)[0], alice);
      expect(change60.amount).to.equal(60n);
    });

    it("spends a burn only for the user it was signed for, and only with the caller's own amount", async function () {
      // Burns signed for alice, sent by bob: the digest names bob as the user, so the evaluators' signatures over
      // alice's digest recover to addresses that are no MPC signers, and the verifier refuses them.
      await expect(
        pool.connect(bob.signer).merge([await burned(change60, alice)])
      ).to.be.revertedWithCustomError(GC_VERIFIER_ERRORS, "InvalidSigner");
      expect(await pool.isSpent(change60.y), "nothing spent").to.equal(false);
      // Bob's own note with alice's encrypted amount.
      await expect(pool.connect(bob.signer).split([await burned(noteB, bob)], amountArg(1n, alice)))
        .to.be.revertedWithCustomError(pool, "ERC7984NotePoolUnauthorizedInputOwner")
        .withArgs(alice.address, bob.address);
    });

    it("rejects an empty or oversized list of notes", async function () {
      await expect(pool.merge([])).to.be.revertedWithCustomError(pool, "ERC7984NotePoolInvalidNoteCount").withArgs(0n);
      const eleven = Array.from({ length: 11 }, () => unburned(change60));
      await expect(pool.merge(eleven)).to.be.revertedWithCustomError(pool, "ERC7984NotePoolInvalidNoteCount").withArgs(11n);
    });

    it("rejects the zero address, the pool and its asset as a recipient", async function () {
      for (const bad of [ZeroAddress, poolAddress, tokenAddress]) {
        await expect(pool.transfer([unburned(change60)], amountArg(1n, alice), bad))
          .to.be.revertedWithCustomError(pool, "ERC7984NotePoolInvalidRecipient")
          .withArgs(bad);
        await expect(pool.redeem([unburned(change60)], amountArg(1n, alice), bad))
          .to.be.revertedWithCustomError(pool, "ERC7984NotePoolInvalidRecipient")
          .withArgs(bad);
      }
    });
  });

  // --- redeems -------------------------------------------------------------------------------

  let change35: NoteSecret;

  describe("redeems", function () {
    it("pays a confidential balance out of the pool and mints the change", async function () {
      const receipt = await send(pool.redeem([await burned(change60, alice)], amountArg(25n, alice), carol.address));
      await afterMpc();
      expectedOutstanding -= 25n;

      const [redeemed] = findEventsInReceipt(receipt, pool, "Redeemed");
      expect(redeemed.args[0]).to.equal(alice.address);
      expect(redeemed.args[1]).to.equal(carol.address);
      expect(await decrypt(redeemed.args[2], alice), "paid").to.equal(25n);
      expect(await balanceOf(token, carol)).to.equal(25n);
      change35 = await open(mintedTo(receipt, alice.address)[0], alice);
      expect(change35.amount).to.equal(35n);
      expect(await outstanding()).to.equal(expectedOutstanding);
      expect(await backing()).to.equal(expectedOutstanding);
    });
  });

  // --- surplus -------------------------------------------------------------------------------

  describe("surplus", function () {
    it("lets the owner send out tokens that reached the pool without a deposit, never the backing", async function () {
      const input = erc7984Input({ value: 10n, owner: alice.address, ownerAesKey: alice.key, token: tokenAddress });
      await send(token[TRANSFER_INPUT](poolAddress, input.amount, input.data));
      await afterMpc();
      expect(await backing()).to.equal(expectedOutstanding + 10n);

      await expect(pool.connect(bob.signer).recoverSurplus(bob.address))
        .to.be.revertedWithCustomError(pool, "OwnableUnauthorizedAccount")
        .withArgs(bob.address);

      const receipt = await send(pool.recoverSurplus(dave.address));
      await afterMpc();
      const [recovered] = findEventsInReceipt(receipt, pool, "SurplusRecovered");
      expect(recovered.args[0]).to.equal(dave.address);
      expect(await decrypt(recovered.args[1], alice)).to.equal(10n);
      expect(await balanceOf(token, dave)).to.equal(10n);
      expect(await backing()).to.equal(expectedOutstanding);
    });
  });

  // --- anonymous payment ---------------------------------------------------------------------

  describe("anonymous payment from a temporary account", function () {
    it("pays bob from a fresh EOA, with no trace of alice in its transaction", async function () {
      const receipt0 = await deposit(alice, 70n);
      await afterMpc();
      expectedOutstanding += 70n;
      const mint = mintedTo(receipt0, alice.address)[0];
      const note = await open(mint, alice); // handed to T inside alice's wallet

      // T needs gas for its one transaction; the test account funds it here.
      const temp = await party(Wallet.createRandom().connect(hre.ethers.provider));
      await (await alice.signer.sendTransaction({ to: temp.address, value: hre.ethers.parseEther("0.001") })).wait();

      const receipt = await send(pool.connect(temp.signer).transfer([await burned(note, temp)], amountArg(70n, temp), bob.address));
      await afterMpc();
      expect(receipt.from.toLowerCase()).to.equal(temp.address.toLowerCase());

      const tx = await hre.ethers.provider.getTransaction(receipt.hash);
      const needles: Array<[string, string]> = [
        ["alice address", alice.address.slice(2).toLowerCase()],
        ...[mint.x, mint.y, mint.q].map((h, i): [string, string] => [`deposit handle ${i}`, h.toString(16).padStart(64, "0")]),
      ];
      for (const [label, needle] of needles) {
        expect(tx!.data.toLowerCase().includes(needle), `${label} in calldata`).to.equal(false);
        for (const log of receipt.logs) {
          expect((log.topics.join("") + log.data).toLowerCase().includes(needle), `${label} in a log of ${log.address}`).to.equal(false);
        }
      }

      const [toBob] = mintedTo(receipt, bob.address);
      expect((await open(toBob, bob)).amount).to.equal(70n);
      const gcAcl = await getGcAclContract(hre, alice.signer);
      for (const h of [toBob.x, toBob.y, toBob.q]) {
        expect(await gcAcl.isPermitted(h, alice.address), "alice permitted on bob's note").to.equal(false);
      }
      expect(await outstanding(), "a transfer leaves the outstanding total").to.equal(expectedOutstanding);
    });
  });

  // --- upgrades ------------------------------------------------------------------------------

  describe("upgrades", function () {
    it("only the owner upgrades, and the key survives: a note minted before still spends", async function () {
      const note = await depositNote(alice, 5n);
      const next = await hre.ethers.deployContract("ERC7984NotePoolMock", [MIN_NOTE_CONFIRMATIONS], alice.signer);
      await next.waitForDeployment();

      await expect(pool.connect(bob.signer).upgradeToAndCall(await next.getAddress(), "0x"))
        .to.be.revertedWithCustomError(pool, "OwnableUnauthorizedAccount")
        .withArgs(bob.address);
      await send(pool.upgradeToAndCall(await next.getAddress(), "0x"));
      expect(await pool.asset()).to.equal(tokenAddress);

      const receipt = await send(pool.merge([await burned(note, alice)]));
      await afterMpc();
      expect((await open(minted(receipt)[0], alice)).amount).to.equal(5n);
    });

    it("an upgrade that raises the minimum applies to the next mint, and the stored count returns after it", async function () {
      const raised = NOTE_CONFIRMATIONS + 3;
      const higher = await hre.ethers.deployContract("ERC7984NotePoolMock", [raised], alice.signer);
      await higher.waitForDeployment();
      await send(pool.upgradeToAndCall(await higher.getAddress(), "0x"));
      expect(await pool.minNoteConfirmations()).to.equal(BigInt(raised));
      expect(await pool.noteConfirmations(), "the stored 5 is below the new minimum").to.equal(BigInt(raised));

      const receipt = await deposit(alice, 4n);
      await afterMpc();
      expectedOutstanding += 4n;
      const [note] = minted(receipt);
      const gcAcl = await getGcAclContract(hre, alice.signer);
      const qRelease: bigint = await gcAcl.releaseBlock(note.q, alice.address);
      expect(await gcAcl.releaseBlock(note.x, alice.address), "x release block").to.equal(qRelease + BigInt(raised));
      expect(await gcAcl.releaseBlock(note.y, alice.address), "y release block").to.equal(qRelease + BigInt(raised));

      // Back on an implementation with the lower minimum, the stored count applies again.
      const lower = await hre.ethers.deployContract("ERC7984NotePoolMock", [MIN_NOTE_CONFIRMATIONS], alice.signer);
      await lower.waitForDeployment();
      await send(pool.upgradeToAndCall(await lower.getAddress(), "0x"));
      expect(await pool.noteConfirmations()).to.equal(BigInt(NOTE_CONFIRMATIONS));
    });
  });

  // --- short payout (runs last) ---------------------------------------------------------------

  describe("short payout", function () {
    it("returns what the token did not pay in the change note", async function () {
      // A short payout: the token pays nothing for this redeem.
      const held = await backing();
      await (await token.burn(poolAddress, held)).wait();
      await afterMpc();
      expect(await backing()).to.equal(0n);
      const carolBefore = await balanceOf(token, carol);

      const receipt = await send(pool.redeem([await burned(change35, alice)], amountArg(35n, alice), carol.address));
      await afterMpc();
      const [redeemed] = findEventsInReceipt(receipt, pool, "Redeemed");
      expect(await decrypt(redeemed.args[2], alice), "paid").to.equal(0n);
      expect(await balanceOf(token, carol)).to.equal(carolBefore);
      expect((await open(mintedTo(receipt, alice.address)[0], alice)).amount, "change keeps the note").to.equal(35n);
      expect(await outstanding(), "nothing paid, nothing taken off").to.equal(expectedOutstanding);
    });

    it("sends the owner nothing while the pool holds less than the outstanding total", async function () {
      // 3 tokens arrive without a deposit.
      const input = erc7984Input({ value: 3n, owner: alice.address, ownerAesKey: alice.key, token: tokenAddress });
      await send(token[TRANSFER_INPUT](poolAddress, input.amount, input.data));
      await afterMpc();
      expect(await backing()).to.equal(3n);
      expect(expectedOutstanding).to.be.greaterThan(3n);
      const daveBefore = await balanceOf(token, dave);

      const receipt = await send(pool.recoverSurplus(dave.address));
      await afterMpc();
      const [recovered] = findEventsInReceipt(receipt, pool, "SurplusRecovered");
      expect(await decrypt(recovered.args[1], alice), "no surplus").to.equal(0n);
      expect(await balanceOf(token, dave)).to.equal(daveBefore);
      expect(await backing(), "what is left stays for the notes").to.equal(3n);
    });
  });
});

describe("ERC7984NotePool over an ERC-20 wrapper", function () {
  this.timeout(1_800_000);

  let alice: Party;
  let erin: string; // underlying recipient
  let usdc: any;
  let wrapper: any;
  let pool: any;
  let poolAddress: string;
  let note200: NoteSecret;
  let chainId: number;

  before(async function () {
    const network = await hre.ethers.provider.getNetwork();
    if (network.chainId === 31337n || !process.env.MNEMONIC) {
      this.skip();
    }
    chainId = Number(network.chainId);
    const [signer] = await hre.ethers.getSigners();
    alice = { signer, address: signer.address, key: await getUserKeyViaProxy(signer, PROXY_URL) };
    erin = Wallet.createRandom().address;

    usdc = await hre.ethers.deployContract("TUSDC", ["Test USDC", "TUSDC"], signer);
    await usdc.waitForDeployment();
    wrapper = await hre.ethers.deployContract("ERC7984ERC20WrapperMock", [await usdc.getAddress(), "Confidential", "cUSDC"], signer);
    await wrapper.waitForDeployment();

    const implementation = await hre.ethers.deployContract("ERC7984NotePoolMock", [MIN_NOTE_CONFIRMATIONS], signer);
    await implementation.waitForDeployment();
    const initData = implementation.interface.encodeFunctionData("initialize", [await wrapper.getAddress(), signer.address, NOTE_CONFIRMATIONS]);
    const proxy = await hre.ethers.deployContract(ERC1967_PROXY_FQN, [await implementation.getAddress(), initData], signer);
    await proxy.waitForDeployment();
    poolAddress = await proxy.getAddress();
    pool = await hre.ethers.getContractAt("ERC7984NotePoolMock", poolAddress, signer);

    await (await usdc.mint(signer.address, 1000n)).wait();
    await (await usdc.approve(poolAddress, hre.ethers.MaxUint256)).wait();
  });

  async function open(handles: MintedHandles): Promise<NoteSecret> {
    const [x, y, q] = await decryptMultipleValuesViaProxy([handles.x, handles.y, handles.q], alice.signer, alice.key, PROXY_URL);
    return { x, y, q, amount: q };
  }

  function notesOf(receipt: any): MintedHandles[] {
    return findEventsInReceipt(receipt, pool, "NoteMinted").map((e: any) => ({
      owner: e.args[0],
      x: BigInt(e.args[1]),
      y: BigInt(e.args[2]),
      q: BigInt(e.args[3]),
    }));
  }

  async function its(note: NoteSecret, value: bigint) {
    const base = { userAddress: alice.address, userAesKeyHex: alice.key.toString("hex"), contractAddress: poolAddress };
    return {
      note: await burnNoteViaProxy({ signer: alice.signer, userAesKey: alice.key, note, token: poolAddress, chainId, proxyUrl: PROXY_URL }),
      amount: buildUnsignedItUint256({ ...base, value }),
    };
  }

  it("wraps clear ERC-20 into a note", async function () {
    const receipt = await (await pool.wrapAndDeposit(200n, alice.address)).wait();
    await delay(DELAY_MPC_EXTENDED_MS);
    note200 = await open(notesOf(receipt)[0]);
    expect(note200.amount).to.equal(200n);
    expect(await usdc.balanceOf(await wrapper.getAddress())).to.equal(200n);
    expect(await usdc.allowance(poolAddress, await wrapper.getAddress()), "no allowance left").to.equal(0n);

    await (await pool.revealOutstanding()).wait();
    await delay(DELAY_MPC_EXTENDED_MS);
    expect(await decryptValueViaProxy(BigInt(await pool.confidentialOutstanding()), alice.signer, alice.key, PROXY_URL)).to.equal(200n);
  });

  it("redeems a note to the underlying, paid when the unwrap settles", async function () {
    const fromBlock = await hre.ethers.provider.getBlockNumber();
    const { note, amount } = await its(note200, 80n);
    const receipt = await (await pool.redeemToUnderlying([note], amount, erin)).wait();
    const [requested] = findEventsInReceipt(receipt, wrapper, "UnwrapRequested");
    expect(requested.args[0]).to.equal(erin);
    const settlement = await waitForUnwrapSettlement(wrapper, requested.args[1], fromBlock, SETTLE_TIMEOUT_MS);
    expect(settlement.name).to.equal("UnwrapFinalized");
    expect(settlement.amount).to.equal(80n);
    expect(await usdc.balanceOf(erin)).to.equal(80n);

    await delay(DELAY_MPC_EXTENDED_MS);
    const change = await open(notesOf(receipt).filter((m) => m.owner === alice.address)[0]);
    expect(change.amount).to.equal(120n);
    await (await pool.revealOutstanding()).wait();
    await delay(DELAY_MPC_EXTENDED_MS);
    expect(await decryptValueViaProxy(BigInt(await pool.confidentialOutstanding()), alice.signer, alice.key, PROXY_URL)).to.equal(120n);
  });
});
