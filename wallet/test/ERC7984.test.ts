/**
 * ERC-7984 core (contracts/token/ERC7984/ERC7984.sol) through ERC7984Mock.
 *
 * The "interface" suite runs anywhere (it only reads compiled ABIs). The "behaviour" suite needs the Soda MPC
 * precompiles and runs on a Bubble network:
 *
 *   npx hardhat test test/ERC7984.test.ts --network sepolia-arbitrum
 */
import { expect } from "chai";
import hre from "hardhat";
import { HDNodeWallet, Interface, keccak256, Wallet, ZeroAddress, ZeroHash } from "ethers";
import dotenv from "dotenv";

import { decryptValueViaProxy, getUserKeyViaProxy, defaultProxyUrl } from "./helpers/bubbleCryptoTransport";
import { erc7984Input } from "./helpers/erc7984";
import { DELAY_BALANCE_SYNC_MS, delay, findEventsInReceipt, getGcAclContract } from "./helpers/testHelpers";

dotenv.config();

const PROXY_URL = process.env.PROXY_URL || defaultProxyUrl(hre.network.config.chainId ?? 0);
const ERC7984_INTERFACE_ID = "0x4958f2a4";
const ERC165_INTERFACE_ID = "0x01ffc9a7";

/** ERC-7984 functions exactly as https://eips.ethereum.org/EIPS/eip-7984 lists them. */
const EIP_SIGNATURES = [
  "name()",
  "symbol()",
  "decimals()",
  "contractURI()",
  "confidentialTotalSupply()",
  "confidentialBalanceOf(address)",
  "isOperator(address,address)",
  "setOperator(address,uint48)",
  "confidentialTransfer(address,bytes32)",
  "confidentialTransfer(address,bytes32,bytes)",
  "confidentialTransferFrom(address,address,bytes32)",
  "confidentialTransferFrom(address,address,bytes32,bytes)",
  "confidentialTransferAndCall(address,bytes32,bytes)",
  "confidentialTransferAndCall(address,bytes32,bytes,bytes)",
  "confidentialTransferFromAndCall(address,address,bytes32,bytes)",
  "confidentialTransferFromAndCall(address,address,bytes32,bytes,bytes)",
];

const EIP_EVENTS = [
  "ConfidentialTransfer(address,address,bytes32)",
  "OperatorSet(address,address,uint48)",
  "AmountDisclosed(bytes32,uint256)",
];

enum ReceiverMode {
  Accept,
  Reject,
  RejectZero,
  RevertWithReason,
  RevertEmpty,
  ForeignHandle,
  SpendAllAndReject,
  CallThenReject,
  ShortAnswer,
  LongAnswer,
}

describe("ERC7984 interface", function () {
  it("declares exactly the EIP functions and events", async function () {
    const artifact = await hre.artifacts.readArtifact("contracts/interfaces/IERC7984.sol:IERC7984");
    const iface = new Interface(artifact.abi);
    const own = iface.fragments
      .filter((f) => f.type === "function")
      .map((f: any) => f.format("sighash"))
      .filter((s: string) => s !== "supportsInterface(bytes4)");
    expect(own.sort()).to.deep.equal([...EIP_SIGNATURES].sort());

    const events = iface.fragments.filter((f) => f.type === "event").map((f: any) => f.format("sighash"));
    expect(events.sort()).to.deep.equal([...EIP_EVENTS].sort());
  });

  it("has ERC-165 id 0x4958f2a4", async function () {
    let id = 0n;
    for (const sig of EIP_SIGNATURES) {
      id ^= BigInt(keccak256(Buffer.from(sig)).slice(0, 10));
    }
    expect("0x" + id.toString(16).padStart(8, "0")).to.equal(ERC7984_INTERFACE_ID);
  });

  it("exposes every EIP function on the token", async function () {
    const artifact = await hre.artifacts.readArtifact("contracts/tests/ERC7984Mock.sol:ERC7984Mock");
    const iface = new Interface(artifact.abi);
    for (const sig of EIP_SIGNATURES) {
      expect(iface.getFunction(sig), sig).to.not.be.null;
    }
  });
});

describe("ERC7984 behaviour", function () {
  this.timeout(1_800_000);

  let owner: any;
  let bob: any;
  let carol: HDNodeWallet;
  let ownerKey: Buffer;
  let bobKey: Buffer;
  let token: any;
  let tokenAddress: string;
  let receiver: any;
  let receiverAddress: string;
  let mintReceipt: any;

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

    token = await (await hre.ethers.getContractFactory("ERC7984Mock", owner)).deploy(
      "Confidential Test",
      "cTEST",
      "ipfs://contract-uri"
    );
    await token.waitForDeployment();
    tokenAddress = await token.getAddress();

    receiver = await (await hre.ethers.getContractFactory("ERC7984ReceiverMock", owner)).deploy();
    await receiver.waitForDeployment();
    receiverAddress = await receiver.getAddress();

    mintReceipt = await (await token.mint(owner.address, 1000n)).wait();
  });

  // --- helpers -------------------------------------------------------------------------------

  /** Encrypted input for the `bytes data` overloads: `data = abi.encode(itUint256)`, `amount = keccak256(data)`. */
  function input(signer: { address: string }, key: Buffer, value: bigint, contractAddress = tokenAddress) {
    return erc7984Input({ value, owner: signer.address, ownerAesKey: key, token: contractAddress });
  }

  async function decrypt(handle: string | bigint, signer: any, key: Buffer): Promise<bigint> {
    const h = BigInt(handle);
    if (h === 0n) return 0n;
    return decryptValueViaProxy(h, signer, key, PROXY_URL);
  }

  async function balanceOf(account: any, key: Buffer): Promise<bigint> {
    await delay(DELAY_BALANCE_SYNC_MS);
    return decrypt(await token.confidentialBalanceOf(account.address), account, key);
  }

  function transfers(receipt: any): { from: string; to: string; amount: string }[] {
    return findEventsInReceipt(receipt, token, "ConfidentialTransfer").map((e: any) => ({
      from: e.args[0],
      to: e.args[1],
      amount: e.args[2],
    }));
  }

  async function send(txPromise: Promise<any>) {
    return (await txPromise).wait();
  }

  // --- metadata ------------------------------------------------------------------------------

  describe("metadata", function () {
    it("supports ERC-165 and ERC-7984", async function () {
      expect(await token.supportsInterface(ERC7984_INTERFACE_ID)).to.equal(true);
      expect(await token.supportsInterface(ERC165_INTERFACE_ID)).to.equal(true);
      expect(await token.supportsInterface("0xffffffff")).to.equal(false);
    });

    it("returns name, symbol, decimals and contract URI", async function () {
      expect(await token.name()).to.equal("Confidential Test");
      expect(await token.symbol()).to.equal("cTEST");
      expect(await token.decimals()).to.equal(18n);
      expect(await token.contractURI()).to.equal("ipfs://contract-uri");
      await expect(token.setContractURI("ipfs://next")).to.emit(token, "ContractURIUpdated");
      expect(await token.contractURI()).to.equal("ipfs://next");
    });

    it("has a total supply handle and a zero pointer for unknown accounts", async function () {
      expect(await token.confidentialTotalSupply()).to.not.equal(ZeroHash);
      expect(await token.confidentialBalanceOf(carol.address)).to.equal(ZeroHash);
    });
  });

  // --- mint / burn ---------------------------------------------------------------------------

  describe("mint and burn", function () {
    it("minted 1000 to the owner and emitted ConfidentialTransfer from zero", async function () {
      const events = transfers(mintReceipt);
      expect(events).to.have.length(1);
      expect(events[0].from).to.equal(ZeroAddress);
      expect(events[0].to).to.equal(owner.address);
      expect(await balanceOf(owner, ownerKey)).to.equal(1000n);
      expect(await decrypt(events[0].amount, owner, ownerKey), "the owner decrypts the minted amount").to.equal(1000n);
    });

    it("mints zero when the supply would overflow", async function () {
      const events = transfers(await send(token.mint(owner.address, 2n ** 256n - 1n)));
      expect(events).to.have.length(1);
      await delay(DELAY_BALANCE_SYNC_MS);
      expect(await decrypt(events[0].amount, owner, ownerKey)).to.equal(0n);
      expect(await balanceOf(owner, ownerKey)).to.equal(1000n);
    });

    it("burns what the balance covers and nothing otherwise", async function () {
      const ok = transfers(await send(token.burn(owner.address, 100n)));
      expect(ok).to.have.length(1);
      expect(ok[0].to).to.equal(ZeroAddress);
      await delay(DELAY_BALANCE_SYNC_MS);
      expect(await decrypt(ok[0].amount, owner, ownerKey)).to.equal(100n);

      const tooMuch = transfers(await send(token.burn(owner.address, 10n ** 9n)));
      await delay(DELAY_BALANCE_SYNC_MS);
      expect(await decrypt(tooMuch[0].amount, owner, ownerKey)).to.equal(0n);
      expect(await balanceOf(owner, ownerKey)).to.equal(900n);
    });

    it("lowers the total supply by what was burned", async function () {
      // 1000 minted, the overflowing mint added 0, the burns took 100 and then 0.
      await send(token.connect(owner).revealTotalSupply());
      await delay(DELAY_BALANCE_SYNC_MS);
      expect(await decrypt(await token.confidentialTotalSupply(), owner, ownerKey)).to.equal(900n);
    });

    it("rejects minting to and burning from the zero address", async function () {
      await expect(token.mint(ZeroAddress, 1n)).to.be.revertedWithCustomError(token, "ERC7984InvalidReceiver");
      await expect(token.burn(ZeroAddress, 1n)).to.be.revertedWithCustomError(token, "ERC7984InvalidSender");
    });

    it("rejects minting to the token itself", async function () {
      await expect(token.mint(tokenAddress, 1n))
        .to.be.revertedWithCustomError(token, "ERC7984InvalidReceiver")
        .withArgs(tokenAddress);
    });
  });

  // --- transfers -----------------------------------------------------------------------------

  describe("confidentialTransfer", function () {
    let movedToBob: string;

    it("moves an encrypted input and emits what moved", async function () {
      const { amount, data } = input(owner, ownerKey, 100n);
      const events = transfers(
        await send(token.connect(owner)["confidentialTransfer(address,bytes32,bytes)"](bob.address, amount, data))
      );
      expect(events).to.have.length(1);
      expect(events[0].from).to.equal(owner.address);
      expect(events[0].to).to.equal(bob.address);
      movedToBob = events[0].amount;

      await delay(DELAY_BALANCE_SYNC_MS);
      expect(await decrypt(movedToBob, owner, ownerKey), "sender decrypts").to.equal(100n);
      expect(await decrypt(movedToBob, bob, bobKey), "recipient decrypts").to.equal(100n);
      expect(await balanceOf(owner, ownerKey)).to.equal(800n);
      expect(await balanceOf(bob, bobKey)).to.equal(100n);
    });

    it("moves zero when the balance does not cover the amount", async function () {
      const { amount, data } = input(owner, ownerKey, 10n ** 9n);
      const events = transfers(
        await send(token.connect(owner)["confidentialTransfer(address,bytes32,bytes)"](bob.address, amount, data))
      );
      await delay(DELAY_BALANCE_SYNC_MS);
      expect(await decrypt(events[0].amount, owner, ownerKey)).to.equal(0n);
      expect(await balanceOf(owner, ownerKey)).to.equal(800n);
      expect(await balanceOf(bob, bobKey)).to.equal(100n);
    });

    it("moves a handle the caller holds rights on", async function () {
      await send(token.connect(owner)["confidentialTransfer(address,bytes32)"](bob.address, movedToBob));
      expect(await balanceOf(owner, ownerKey)).to.equal(700n);
      expect(await balanceOf(bob, bobKey)).to.equal(200n);
    });

    it("rejects a handle the caller holds no rights on", async function () {
      await expect(
        token.connect(carol)["confidentialTransfer(address,bytes32)"].staticCall(carol.address, movedToBob)
      ).to.be.revertedWithCustomError(token, "ERC7984UnauthorizedUseOfEncryptedAmount");
    });

    it("rejects an input whose amount is not keccak256(data)", async function () {
      const { data } = input(owner, ownerKey, 1n);
      await expect(
        token.connect(owner)["confidentialTransfer(address,bytes32,bytes)"](bob.address, ZeroHash, data)
      ).to.be.revertedWithCustomError(token, "ERC7984InvalidEncryptedInput");
    });

    it("rejects an input owned by someone else", async function () {
      const { amount, data } = input(bob, bobKey, 1n);
      await expect(
        token.connect(owner)["confidentialTransfer(address,bytes32,bytes)"](owner.address, amount, data)
      ).to.be.revertedWithCustomError(token, "ERC7984UnauthorizedInputOwner");
    });

    it("rejects the zero address as recipient", async function () {
      const { amount, data } = input(owner, ownerKey, 1n);
      await expect(
        token.connect(owner)["confidentialTransfer(address,bytes32,bytes)"](ZeroAddress, amount, data)
      ).to.be.revertedWithCustomError(token, "ERC7984InvalidReceiver");
    });

    it("rejects the token itself as recipient", async function () {
      const { amount, data } = input(owner, ownerKey, 1n);
      await expect(token.connect(owner)["confidentialTransfer(address,bytes32,bytes)"](tokenAddress, amount, data))
        .to.be.revertedWithCustomError(token, "ERC7984InvalidReceiver")
        .withArgs(tokenAddress);
    });

    it("self-transfers leave the balance alone and emit what the balance covers", async function () {
      const covered = input(owner, ownerKey, 10n);
      const ok = transfers(
        await send(
          token.connect(owner)["confidentialTransfer(address,bytes32,bytes)"](owner.address, covered.amount, covered.data)
        )
      );
      const uncovered = input(owner, ownerKey, 10n ** 9n);
      const ko = transfers(
        await send(
          token
            .connect(owner)
            ["confidentialTransfer(address,bytes32,bytes)"](owner.address, uncovered.amount, uncovered.data)
        )
      );
      await delay(DELAY_BALANCE_SYNC_MS);
      expect(await decrypt(ok[0].amount, owner, ownerKey)).to.equal(10n);
      expect(await decrypt(ko[0].amount, owner, ownerKey)).to.equal(0n);
      expect(await balanceOf(owner, ownerKey)).to.equal(700n);
    });
  });

  // --- operators -----------------------------------------------------------------------------

  describe("operators", function () {
    it("a holder is its own operator; others are not until set", async function () {
      expect(await token.isOperator(owner.address, owner.address)).to.equal(true);
      expect(await token.isOperator(owner.address, bob.address)).to.equal(false);
      const { amount, data } = input(bob, bobKey, 1n);
      await expect(
        token
          .connect(bob)
          ["confidentialTransferFrom(address,address,bytes32,bytes)"](owner.address, bob.address, amount, data)
      ).to.be.revertedWithCustomError(token, "ERC7984UnauthorizedSpender");
    });

    it("cannot set itself or the zero address", async function () {
      await expect(token.connect(owner).setOperator(owner.address, 1n)).to.be.revertedWithCustomError(
        token,
        "ERC7984InvalidOperator"
      );
      await expect(token.connect(owner).setOperator(ZeroAddress, 1n)).to.be.revertedWithCustomError(
        token,
        "ERC7984InvalidOperator"
      );
    });

    it("an operator moves the holder's tokens with its own input and with a handle", async function () {
      const until = BigInt(Math.floor(Date.now() / 1000) + 3600);
      await expect(token.connect(owner).setOperator(bob.address, until))
        .to.emit(token, "OperatorSet")
        .withArgs(owner.address, bob.address, until);
      expect(await token.isOperator(owner.address, bob.address)).to.equal(true);

      const { amount, data } = input(bob, bobKey, 50n);
      const events = transfers(
        await send(
          token
            .connect(bob)
            ["confidentialTransferFrom(address,address,bytes32,bytes)"](owner.address, bob.address, amount, data)
        )
      );
      expect(events[0].from).to.equal(owner.address);
      expect(await balanceOf(owner, ownerKey)).to.equal(650n);
      expect(await balanceOf(bob, bobKey)).to.equal(250n);

      // Bob holds rights on the moved amount (he is the recipient), so he can reuse the handle.
      await send(
        token
          .connect(bob)
          ["confidentialTransferFrom(address,address,bytes32)"](owner.address, bob.address, events[0].amount)
      );
      expect(await balanceOf(owner, ownerKey)).to.equal(600n);
      expect(await balanceOf(bob, bobKey)).to.equal(300n);
    });

    it("revokes with until = 0 and expires once until has passed", async function () {
      await send(token.connect(owner).setOperator(bob.address, 0n));
      expect(await token.isOperator(owner.address, bob.address)).to.equal(false);
      await send(token.connect(owner).setOperator(bob.address, 1n));
      expect(await token.isOperator(owner.address, bob.address)).to.equal(false);
    });

    it("an operator gets transient rights on what it moves to a third party", async function () {
      // The operator is neither `from` nor `to`, so its only rights on the moved amount are the token's grant.
      const operator: any = await hre.ethers.deployContract("ERC7984OperatorMock", [], owner);
      await operator.waitForDeployment();
      const operatorAddress = await operator.getAddress();
      await send(token.connect(owner).setOperator(operatorAddress, BigInt(Math.floor(Date.now() / 1000) + 3600)));

      // moveTwice reuses the first transfer's result, which needs those rights.
      const events = transfers(await send(operator.moveTwice(tokenAddress, owner.address, carol.address, 25n)));
      expect(events).to.have.length(2);
      expect(events[0].to).to.equal(carol.address);
      expect(await operator.hadRightsInTx(), "rights during the transaction").to.equal(true);
      expect(await operator.hasRights(events[0].amount), "no rights after it").to.equal(false);
      expect(await balanceOf(owner, ownerKey)).to.equal(550n);

      await send(token.connect(owner).setOperator(operatorAddress, 0n));
    });
  });

  // --- transfer and call ---------------------------------------------------------------------

  describe("confidentialTransferAndCall", function () {
    let sentToReceiver: string;

    async function transferAndCall(value: bigint, callData = "0x1234") {
      const { amount, data } = input(owner, ownerKey, value);
      return send(
        token
          .connect(owner)
          ["confidentialTransferAndCall(address,bytes32,bytes,bytes)"](receiverAddress, amount, data, callData)
      );
    }

    it("keeps the tokens when the receiver accepts", async function () {
      await send(receiver.setMode(ReceiverMode.Accept));
      const receipt = await transferAndCall(20n);
      const received = findEventsInReceipt(receipt, receiver, "Received");
      expect(received).to.have.length(1);
      expect(received[0].args[0]).to.equal(owner.address); // operator
      expect(received[0].args[1]).to.equal(owner.address); // from
      expect(received[0].args[3]).to.equal("0x1234");

      const [sent, refund] = transfers(receipt);
      expect(refund.from).to.equal(receiverAddress);
      expect(refund.to).to.equal(owner.address);
      await delay(DELAY_BALANCE_SYNC_MS);
      expect(await decrypt(sent.amount, owner, ownerKey)).to.equal(20n);
      expect(await decrypt(refund.amount, owner, ownerKey)).to.equal(0n);
      expect(await balanceOf(owner, ownerKey)).to.equal(530n);
      sentToReceiver = sent.amount;
    });

    for (const mode of [ReceiverMode.Reject, ReceiverMode.RejectZero]) {
      it(`refunds when the receiver answers ${ReceiverMode[mode]}`, async function () {
        await send(receiver.setMode(mode));
        const [sent, refund] = transfers(await transferAndCall(20n));
        await delay(DELAY_BALANCE_SYNC_MS);
        expect(await decrypt(sent.amount, owner, ownerKey)).to.equal(20n);
        expect(await decrypt(refund.amount, owner, ownerKey)).to.equal(20n);
        expect(await balanceOf(owner, ownerKey)).to.equal(530n);
      });
    }

    it("moves a handle the caller holds rights on", async function () {
      await send(receiver.setMode(ReceiverMode.Accept));
      const receipt = await send(
        token
          .connect(owner)
          ["confidentialTransferAndCall(address,bytes32,bytes)"](receiverAddress, sentToReceiver, "0x")
      );
      expect(findEventsInReceipt(receipt, receiver, "Received")).to.have.length(1);
      const [sent, refund] = transfers(receipt);
      await delay(DELAY_BALANCE_SYNC_MS);
      expect(await decrypt(sent.amount, owner, ownerKey)).to.equal(20n);
      expect(await decrypt(refund.amount, owner, ownerKey)).to.equal(0n);
      expect(await balanceOf(owner, ownerKey)).to.equal(510n);
    });

    it("rejects a non-operator on both transferFromAndCall overloads", async function () {
      const { amount, data } = input(bob, bobKey, 1n);
      await expect(
        token
          .connect(bob)
          ["confidentialTransferFromAndCall(address,address,bytes32,bytes,bytes)"].staticCall(
            owner.address,
            receiverAddress,
            amount,
            data,
            "0x"
          )
      ).to.be.revertedWithCustomError(token, "ERC7984UnauthorizedSpender");

      // Bob holds rights on his own balance handle, so only the operator check can reject him.
      const bobBalance = await token.confidentialBalanceOf(bob.address);
      await expect(
        token
          .connect(bob)
          ["confidentialTransferFromAndCall(address,address,bytes32,bytes)"].staticCall(
            owner.address,
            receiverAddress,
            bobBalance,
            "0x"
          )
      ).to.be.revertedWithCustomError(token, "ERC7984UnauthorizedSpender");
    });

    it("an operator's transferFromAndCall names it as operator and refunds the holder", async function () {
      await send(token.connect(owner).setOperator(bob.address, BigInt(Math.floor(Date.now() / 1000) + 3600)));
      await send(receiver.setMode(ReceiverMode.Reject));

      const { amount, data } = input(bob, bobKey, 15n);
      const receipt = await send(
        token
          .connect(bob)
          ["confidentialTransferFromAndCall(address,address,bytes32,bytes,bytes)"](
            owner.address,
            receiverAddress,
            amount,
            data,
            "0xabcd"
          )
      );
      const received = findEventsInReceipt(receipt, receiver, "Received");
      expect(received).to.have.length(1);
      expect(received[0].args[0]).to.equal(bob.address); // operator
      expect(received[0].args[1]).to.equal(owner.address); // from
      expect(received[0].args[3]).to.equal("0xabcd");
      const [sent, refund] = transfers(receipt);
      expect(sent.from).to.equal(owner.address);
      expect(refund.from).to.equal(receiverAddress);
      expect(refund.to).to.equal(owner.address);
      await delay(DELAY_BALANCE_SYNC_MS);
      expect(await decrypt(sent.amount, owner, ownerKey)).to.equal(15n);
      expect(await decrypt(refund.amount, owner, ownerKey)).to.equal(15n);

      // The handle overload, with a handle bob holds rights on (his balance, 300).
      const [sent2, refund2] = transfers(
        await send(
          token
            .connect(bob)
            ["confidentialTransferFromAndCall(address,address,bytes32,bytes)"](
              owner.address,
              receiverAddress,
              await token.confidentialBalanceOf(bob.address),
              "0x"
            )
        )
      );
      expect(refund2.to).to.equal(owner.address);
      await delay(DELAY_BALANCE_SYNC_MS);
      expect(await decrypt(sent2.amount, owner, ownerKey)).to.equal(300n);
      expect(await decrypt(refund2.amount, owner, ownerKey)).to.equal(300n);
      expect(await balanceOf(owner, ownerKey)).to.equal(510n);

      await send(token.connect(owner).setOperator(bob.address, 0n));
    });

    it("refunds nothing when the receiver spent the tokens during the callback", async function () {
      // The receiver holds 40 from the accepted transfers. It receives 40 more, sends all 80 to bob, then answers
      // false: its balance no longer covers the 40, so the all-or-nothing refund moves zero.
      await send(receiver.setSink(bob.address));
      await send(receiver.setMode(ReceiverMode.SpendAllAndReject));
      const [sent, spent, refund] = transfers(await transferAndCall(40n, "0x"));
      expect(spent.from).to.equal(receiverAddress);
      expect(spent.to).to.equal(bob.address);
      expect(refund.from).to.equal(receiverAddress);
      expect(refund.to).to.equal(owner.address);
      await delay(DELAY_BALANCE_SYNC_MS);
      expect(await decrypt(sent.amount, owner, ownerKey)).to.equal(40n);
      expect(await decrypt(spent.amount, bob, bobKey)).to.equal(80n);
      expect(await decrypt(refund.amount, owner, ownerKey)).to.equal(0n);
      expect(await balanceOf(owner, ownerKey)).to.equal(470n);
      expect(await balanceOf(bob, bobKey)).to.equal(380n);
    });

    it("reverts with the receiver's reason", async function () {
      await send(receiver.setMode(ReceiverMode.RevertWithReason));
      await expect(transferAndCall(1n)).to.be.revertedWithCustomError(receiver, "ReceiverRejected");
    });

    it("reverts with ERC7984InvalidReceiver on an empty revert", async function () {
      await send(receiver.setMode(ReceiverMode.RevertEmpty));
      await expect(transferAndCall(1n)).to.be.revertedWithCustomError(token, "ERC7984InvalidReceiver");
    });

    it("reverts with ERC7984InvalidReceiver when a fallback accepts the call without answering", async function () {
      const fallbackOnly = await (await hre.ethers.getContractFactory("PermissiveFallbackMock", owner)).deploy();
      await fallbackOnly.waitForDeployment();
      const fallbackAddress = await fallbackOnly.getAddress();
      const { amount, data } = input(owner, ownerKey, 1n);
      await expect(
        token
          .connect(owner)
          ["confidentialTransferAndCall(address,bytes32,bytes,bytes)"](fallbackAddress, amount, data, "0x1234")
      )
        .to.be.revertedWithCustomError(token, "ERC7984InvalidReceiver")
        .withArgs(fallbackAddress);
    });

    for (const mode of [ReceiverMode.ShortAnswer, ReceiverMode.LongAnswer]) {
      it(`reverts with ERC7984InvalidReceiver on a ${ReceiverMode[mode]} (not exactly one word)`, async function () {
        await send(receiver.setMode(mode));
        try {
          await expect(transferAndCall(1n))
            .to.be.revertedWithCustomError(token, "ERC7984InvalidReceiver")
            .withArgs(receiverAddress);
        } finally {
          await send(receiver.setMode(ReceiverMode.Accept));
        }
      });
    }

    it("rejects the token itself as receiver", async function () {
      const { amount, data } = input(owner, ownerKey, 1n);
      await expect(
        token
          .connect(owner)
          ["confidentialTransferAndCall(address,bytes32,bytes,bytes)"](tokenAddress, amount, data, "0x")
      )
        .to.be.revertedWithCustomError(token, "ERC7984InvalidReceiver")
        .withArgs(tokenAddress);
    });

    it("rejects an answer handle the receiver holds no rights on", async function () {
      await send(receiver.setMode(ReceiverMode.ForeignHandle));
      await expect(transferAndCall(1n)).to.be.revertedWithCustomError(
        token,
        "ERC7984UnauthorizedUseOfEncryptedAmount"
      );
    });

    it("behaves as a plain transfer to an account without code", async function () {
      const { amount, data } = input(owner, ownerKey, 30n);
      const events = transfers(
        await send(
          token
            .connect(owner)
            ["confidentialTransferAndCall(address,bytes32,bytes,bytes)"](bob.address, amount, data, "0x")
        )
      );
      expect(events).to.have.length(1);
      expect(await balanceOf(owner, ownerKey)).to.equal(440n);
      expect(await balanceOf(bob, bobKey)).to.equal(410n);
    });
  });

  // --- input ownership through a contract (e.g. a Safe) -------------------------------------

  describe("encrypted input spent through a contract", function () {
    let relay: any;
    let relayAddress: string;
    let originToken: any;
    let originTokenAddress: string;

    before(async function () {
      relay = await hre.ethers.deployContract("CallRelayMock", [], owner);
      await relay.waitForDeployment();
      relayAddress = await relay.getAddress();

      originToken = await (await hre.ethers.getContractFactory("ERC7984TxOriginInputsMock", owner)).deploy(
        "Confidential Origin",
        "cORIG",
        ""
      );
      await originToken.waitForDeployment();
      originTokenAddress = await originToken.getAddress();

      // The relay plays the Safe: it holds the balance, its owner EOA holds the key.
      await (await token.mint(relayAddress, 100n)).wait();
      await (await originToken.mint(relayAddress, 100n)).wait();
    });

    function relayedTransfer(target: any, targetAddress: string, value: bigint) {
      const { amount, data } = input(owner, ownerKey, value, targetAddress);
      const call = target.interface.encodeFunctionData("confidentialTransfer(address,bytes32,bytes)", [
        bob.address,
        amount,
        data,
      ]);
      return relay.connect(owner).relay(targetAddress, call);
    }

    it("the core rejects an input owned by tx.origin rather than the caller", async function () {
      await expect(relayedTransfer(token, tokenAddress, 10n))
        .to.be.revertedWithCustomError(token, "ERC7984UnauthorizedInputOwner")
        .withArgs(owner.address, relayAddress);
    });

    it("ERC7984TxOriginInputs accepts it and debits the calling contract", async function () {
      const receipt = await send(relayedTransfer(originToken, originTokenAddress, 10n));
      const events = findEventsInReceipt(receipt, originToken, "ConfidentialTransfer");
      expect(events).to.have.length(1);
      expect(events[0].args[0]).to.equal(relayAddress);
      expect(events[0].args[1]).to.equal(bob.address);

      await delay(DELAY_BALANCE_SYNC_MS);
      expect(await decrypt(events[0].args[2], bob, bobKey)).to.equal(10n);
      expect(await decrypt(await originToken.confidentialBalanceOf(bob.address), bob, bobKey)).to.equal(10n);
    });

    it("ERC7984TxOriginInputs still rejects an input owned by a third party", async function () {
      const { amount, data } = input(bob, bobKey, 1n, originTokenAddress);
      const call = originToken.interface.encodeFunctionData("confidentialTransfer(address,bytes32,bytes)", [
        bob.address,
        amount,
        data,
      ]);
      await expect(relay.connect(owner).relay(originTokenAddress, call)).to.be.revertedWithCustomError(
        originToken,
        "ERC7984UnauthorizedInputOwner"
      );
    });
  });

  // --- total supply observer -----------------------------------------------------------------

  describe("ERC7984TotalSupplyObserver", function () {
    let gcAcl: any;
    let supplyToken: any;

    const permitted = async (handle: string, account: string): Promise<boolean> =>
      gcAcl.isPermitted(BigInt(handle), account);

    async function supplyAsObserver(): Promise<bigint> {
      await delay(DELAY_BALANCE_SYNC_MS);
      return decrypt(await supplyToken.confidentialTotalSupply(), bob, bobKey);
    }

    before(async function () {
      gcAcl = await getGcAclContract(hre, owner);
      supplyToken = await (await hre.ethers.getContractFactory("ERC7984TotalSupplyObserverMock", owner)).deploy(
        "Confidential Supply",
        "cSUP",
        ""
      );
      await supplyToken.waitForDeployment();
      await (await supplyToken.mint(owner.address, 500n)).wait();
    });

    it("without the extension nobody but the token can read the supply", async function () {
      // Mint first for a fresh supply handle: the core suite's revealTotalSupply permitted an older one.
      await send(token.mint(owner.address, 1n));
      const supply = await token.confidentialTotalSupply();
      expect(await permitted(supply, owner.address)).to.equal(false);
      expect(await permitted(supply, tokenAddress)).to.equal(true);
    });

    it("without an observer nobody can read the supply", async function () {
      expect(await supplyToken.totalSupplyObserver()).to.equal(ZeroAddress);
      expect(await permitted(await supplyToken.confidentialTotalSupply(), owner.address)).to.equal(false);
    });

    it("setting an observer permits the current supply right away", async function () {
      await expect(supplyToken.setTotalSupplyObserver(bob.address))
        .to.emit(supplyToken, "TotalSupplyObserverSet")
        .withArgs(ZeroAddress, bob.address);
      expect(await supplyToken.totalSupplyObserver()).to.equal(bob.address);
      expect(await supplyAsObserver()).to.equal(500n);
    });

    it("setting the same observer again is a no-op", async function () {
      await expect(supplyToken.setTotalSupplyObserver(bob.address)).to.not.emit(supplyToken, "TotalSupplyObserverSet");
    });

    it("the observer can read the supply after mints and burns", async function () {
      await send(supplyToken.mint(owner.address, 200n));
      expect(await supplyAsObserver()).to.equal(700n);
      await send(supplyToken.burn(owner.address, 100n));
      expect(await supplyAsObserver()).to.equal(600n);
      expect(await permitted(await supplyToken.confidentialTotalSupply(), owner.address), "holder").to.equal(false);
    });

    it("transfers leave the supply handle unchanged", async function () {
      const before = await supplyToken.confidentialTotalSupply();
      const { amount, data } = input(owner, ownerKey, 50n, await supplyToken.getAddress());
      await send(
        supplyToken.connect(owner)["confidentialTransfer(address,bytes32,bytes)"](bob.address, amount, data)
      );
      expect(await supplyToken.confidentialTotalSupply()).to.equal(before);
    });

    it("a replaced observer keeps old values but gets no new ones", async function () {
      const oldHandle = await supplyToken.confidentialTotalSupply();
      await expect(supplyToken.setTotalSupplyObserver(carol.address))
        .to.emit(supplyToken, "TotalSupplyObserverSet")
        .withArgs(bob.address, carol.address);
      expect(await permitted(oldHandle, carol.address), "new observer gets the current supply").to.equal(true);

      await send(supplyToken.mint(owner.address, 1n));
      const newHandle = await supplyToken.confidentialTotalSupply();
      expect(await permitted(newHandle, carol.address), "new observer").to.equal(true);
      expect(await permitted(newHandle, bob.address), "old observer, new value").to.equal(false);
      expect(await permitted(oldHandle, bob.address), "old observer, old value (permits are permanent)").to.equal(
        true
      );
    });

    it("an observer set before the first mint reads the initial zero, then each mint", async function () {
      const fresh: any = await (await hre.ethers.getContractFactory("ERC7984TotalSupplyObserverMock", owner)).deploy(
        "Confidential Fresh",
        "cFRSH",
        ""
      );
      await fresh.waitForDeployment();
      await send(fresh.setTotalSupplyObserver(bob.address));
      await delay(DELAY_BALANCE_SYNC_MS);
      expect(await decrypt(await fresh.confidentialTotalSupply(), bob, bobKey), "before any mint").to.equal(0n);

      await send(fresh.mint(owner.address, 42n));
      await delay(DELAY_BALANCE_SYNC_MS);
      expect(await decrypt(await fresh.confidentialTotalSupply(), bob, bobKey), "after the first mint").to.equal(42n);
    });

    it("setting zero stops permits", async function () {
      await expect(supplyToken.setTotalSupplyObserver(ZeroAddress))
        .to.emit(supplyToken, "TotalSupplyObserverSet")
        .withArgs(carol.address, ZeroAddress);
      await send(supplyToken.mint(owner.address, 1n));
      expect(await permitted(await supplyToken.confidentialTotalSupply(), carol.address)).to.equal(false);
    });
  });
});
