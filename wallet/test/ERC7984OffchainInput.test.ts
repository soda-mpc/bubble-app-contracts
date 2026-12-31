/**
 * Off-chain validated inputs in the standard ERC-7984 `(amount, data)` functions: `amount` is the handle and
 * `data` the evaluators' signatures. A real 2-of-2 Safe (official v1.4.1) spends with one standard call.
 *
 * The token starts on the `ConfidentialERC20Wrapper` implementation of the Arbitrum Sepolia factory and is upgraded to
 * this branch's, as the deployed tokens were. The Safe's owners and the gasless holder never hold ETH.
 *
 *   npm run test:offchain-input:arbitrum-sepolia
 */
import { expect } from "chai";
import hre from "hardhat";
import { AbiCoder, Contract, Interface, TypedDataEncoder, Wallet, ZeroAddress, hexlify, randomBytes } from "ethers";
import dotenv from "dotenv";

import deployments from "../scripts/deployments/sepolia-arbitrum.json";
import {
  decryptValueOnBehalfViaProxy, decryptValueViaProxy, defaultProxyUrl, getUserKeyViaProxy, retryWithBackoff,
} from "./helpers/bubbleCryptoTransport";
import { erc7984Input, waitForUnwrapSettlement } from "./helpers/erc7984";
import { EXECUTE_WITH_AUTHORIZATION_TYPES, signExecuteWithAuthorization } from "./helpers/gaslessAuth";
import { SafeTx, createSafe, execCalldata, joinSignatures, signSafeMessage, signSafeTx } from "./helpers/safe";
import { ERC1967_PROXY_FQN, findEventsInReceipt, getGcAclAddress, revertOf } from "./helpers/testHelpers";
import { validateCiphertextViaProxy } from "./helpers/validateCiphertext";

dotenv.config();

const PROXY_URL = process.env.PROXY_URL || defaultProxyUrl(hre.network.config.chainId ?? 0);
const TRANSFER = "confidentialTransfer(address,bytes32,bytes)";
const TRANSFER_HANDLE = "confidentialTransfer(address,bytes32)";
const TRANSFER_FROM = "confidentialTransferFrom(address,address,bytes32,bytes)";
const TRANSFER_AND_CALL = "confidentialTransferAndCall(address,bytes32,bytes,bytes)";
const TRANSFER_FROM_AND_CALL = "confidentialTransferFromAndCall(address,address,bytes32,bytes,bytes)";
const UNWRAP = "unwrap(address,address,bytes32,bytes)";
const NAME = "Confidential Safe Test";
const ACL = new Interface(["function permitFullViewAccess(address permittee, uint64 expirationDate)"]);

type Party = { signer: Wallet; address: string; key: Buffer };
/** `amount` and `data` of an encrypted input. */
type Input = { amount: string; data: string };

describe("ERC-7984 inputs validated off-chain, with a real 2-of-2 Safe", function () {
  this.timeout(600_000);
  this.bail(true); // each case builds on the balances the one before left

  const chainId = deployments.chainId;
  let funder: any, relayer: Wallet;
  let alice: Party, bob: Party, carol: Party, mallory: Party;
  let token: any, tokenAddress: string, forwarder: any, tusdc: any;
  let safe: Contract, safeAddress: string;
  let input: Input; // 100, validated by Alice for the Safe and this token
  let signed: { tx: SafeTx; signatures: Array<{ owner: string; signature: string }> };

  before(async function () {
    if (hre.network.config.chainId !== chainId || !process.env.MNEMONIC) this.skip();
    const fresh = () => new Wallet(Wallet.createRandom().privateKey, hre.ethers.provider);
    [funder] = await hre.ethers.getSigners();
    relayer = fresh();
    await (await funder.sendTransaction({ to: relayer.address, value: hre.ethers.parseEther("0.005") })).wait();
    [alice, bob, carol, mallory] = await Promise.all([1, 2, 3, 4].map(async () => {
      const signer = fresh();
      return { signer, address: signer.address, key: await getUserKeyViaProxy(signer, PROXY_URL) };
    }));

    const underlying = deployments.confidentialTokens.cTUSDC.underlying;
    const proxy = await hre.ethers.deployContract(ERC1967_PROXY_FQN, [deployments.confidentialFactory.tokenImplementation, "0x"], relayer);
    await proxy.waitForDeployment();
    tokenAddress = await proxy.getAddress();
    forwarder = await hre.ethers.deployContract("ERC7984Forwarder", [tokenAddress, NAME], relayer);
    await forwarder.waitForDeployment();
    token = await hre.ethers.getContractAt("ConfidentialERC20Wrapper", tokenAddress, relayer);
    await (await token.initialize({
      underlying, name: NAME, symbol: "cSAFE", contractURI: "", owner: relayer.address, pauser: ZeroAddress,
      underlyingDenyListSelector: "0x00000000",
    }, await forwarder.getAddress())).wait();

    safe = await createSafe(relayer, [alice.address, bob.address], 2);
    safeAddress = await safe.getAddress();
    tusdc = await hre.ethers.getContractAt("TUSDC", underlying, relayer);
    await (await tusdc.mint(relayer.address, 2000n)).wait();
    await (await tusdc.approve(tokenAddress, 2000n)).wait();
    await (await token.wrap(safeAddress, 1000n)).wait();
    await (await token.wrap(carol.address, 500n)).wait();
    const expiry = BigInt((await hre.ethers.provider.getBlock("latest"))!.timestamp) + 86_400n;
    for (const o of [alice, bob]) await run(getGcAclAddress(chainId), ACL.encodeFunctionData("permitFullViewAccess", [o.address, expiry]));
  });

  after(async function () {
    if (!relayer) return;
    const balance = await hre.ethers.provider.getBalance(relayer.address);
    const { maxFeePerGas } = await hre.ethers.provider.getFeeData();
    const fee = 100_000n * (maxFeePerGas ?? 0n) * 2n;
    if (balance > fee) await (await relayer.sendTransaction({ to: funder.address, value: balance - fee, gasLimit: 100_000n })).wait();
  });

  // --- helpers -------------------------------------------------------------------------------

  /** `value`, encrypted and validated by `by` for `account` to spend on `app`: a standard `(amount, data)` pair. */
  async function validated(by: Party, value: bigint, account = safeAddress, app = tokenAddress, bitSize: 128 | 256 = 256): Promise<Input> {
    const { handle, signatures } = await validateCiphertextViaProxy({
      signer: by.signer, userAesKey: by.key, value, bitSize, account, app, chainId, proxyUrl: PROXY_URL,
    });
    return { amount: handle, data: AbiCoder.defaultAbiCoder().encode(["bytes[]"], [signatures]) };
  }
  const encode = (fn: string, args: unknown[]): string => token.interface.encodeFunctionData(fn, args);

  /** One plain Safe call (no batch), signed by both owners. */
  async function sign(to: string, data: string) {
    const tx: SafeTx = { to, data, operation: 0, nonce: await safe.nonce() };
    const signatures = await Promise.all([alice, bob].map(async (o) => ({ owner: o.address, signature: await signSafeTx(o.signer, safeAddress, chainId, tx) })));
    return { tx, signatures };
  }
  async function submit({ tx, signatures }: Awaited<ReturnType<typeof sign>>) {
    const receipt = await (await relayer.sendTransaction({ to: safeAddress, data: execCalldata(tx, signatures) })).wait();
    expect(findEventsInReceipt(receipt, safe, "ExecutionSuccess")).to.have.length(1);
    return receipt!;
  }
  const run = async (to: string, data: string) => submit(await sign(to, data));

  const refusal = (from: string, to: string, data: string) =>
    revertOf(hre.ethers.provider, { from, to, data }, [token.interface, forwarder.interface]);

  const safeBalance = () => retryWithBackoff(async () =>
    decryptValueOnBehalfViaProxy(BigInt(await token.confidentialBalanceOf(safeAddress)), bob.signer, bob.key, safeAddress, PROXY_URL), 2, 2000);
  const carolBalance = async () =>
    decryptValueViaProxy(BigInt(await token.confidentialBalanceOf(carol.address)), carol.signer, carol.key, PROXY_URL);

  /** Runs `data` on the token as Carol, who holds no ETH, through the forwarder and WITHOUT an insert grant. */
  async function gaslessAsCarol(data: string) {
    const now = BigInt((await hre.ethers.provider.getBlock("latest"))!.timestamp);
    const a = await signExecuteWithAuthorization({
      signer: carol.signer, forwarder: await forwarder.getAddress(), tokenName: NAME, chainId, from: carol.address, data, validBefore: now + 3600n,
    });
    return (await forwarder.executeWithAuthorization(a.from, a.data, a.validAfter, a.validBefore, a.nonce, a.signature, 0, "0x")).wait();
  }

  // --- cases ---------------------------------------------------------------------------------

  it("the deployed implementation refuses the new input form", async function () {
    input = await validated(alice, 100n);
    expect(await refusal(safeAddress, tokenAddress, encode(TRANSFER, [carol.address, input.amount, input.data]))).to.equal("ERC7984InvalidEncryptedInput");
  });

  it("upgrades in place and keeps the balances", async function () {
    const implementation = await hre.ethers.deployContract("ConfidentialERC20Wrapper", [], relayer);
    await implementation.waitForDeployment();
    await (await token.upgradeToAndCall(await implementation.getAddress(), "0x")).wait();
    expect(await safeBalance()).to.equal(1000n);
    expect(await token.supportsInterface("0x4958f2a4")).to.equal(true);
  });

  it("only the Safe can spend the input: not its author, a stranger or the relayer", async function () {
    const call = encode(TRANSFER, [mallory.address, input.amount, input.data]);
    for (const from of [alice.address, mallory.address, relayer.address]) {
      expect(await refusal(from, tokenAddress, call)).to.equal("InvalidSigner");
    }
  });

  it("refuses an input for another token, of another type, or with too few signatures", async function () {
    const [other, narrow] = await Promise.all([
      validated(alice, 100n, safeAddress, deployments.confidentialTokens.cTUSDC.token), validated(alice, 100n, safeAddress, tokenAddress, 128),
    ]);
    const as = (i: Input) => refusal(safeAddress, tokenAddress, encode(TRANSFER, [carol.address, i.amount, i.data]));
    expect(await as(other)).to.equal("InvalidSigner");
    expect(await as(narrow)).to.equal("ERC7984InvalidEncryptedInput");
    const [signatures] = AbiCoder.defaultAbiCoder().decode(["bytes[]"], input.data);
    expect(signatures.length).to.be.greaterThan(1);
    for (const n of [0, 1]) {
      const data = AbiCoder.defaultAbiCoder().encode(["bytes[]"], [signatures.slice(0, n)]);
      expect(await as({ amount: input.amount, data }), `${n} signatures`).to.equal("InvalidInputSignatures");
    }
  });

  it("refuses a handle other than the proven one: the proof of 100 does not carry the balance handle", async function () {
    const balance = await token.confidentialBalanceOf(safeAddress);
    expect(await refusal(safeAddress, tokenAddress, encode(TRANSFER, [carol.address, balance, input.data]))).to.equal("InvalidSigner");
  });

  it("the standard two-argument transfer of a handle the Safe holds still works", async function () {
    const balance = await token.confidentialBalanceOf(safeAddress);
    expect(await refusal(safeAddress, tokenAddress, encode(TRANSFER_HANDLE, [carol.address, balance]))).to.equal("no revert");
  });

  it("the Safe transfers with one standard call, submitted by the relayer", async function () {
    signed = await sign(tokenAddress, encode(TRANSFER, [carol.address, input.amount, input.data]));
    await submit(signed);
    expect(await safeBalance()).to.equal(900n);
    expect(await carolBalance()).to.equal(600n);
  });

  it("the Safe's nonce stops a replay", async function () {
    await expect(hre.ethers.provider.call({ from: relayer.address, to: safeAddress, data: execCalldata(signed.tx, signed.signatures) }))
      .to.be.rejectedWith(/GS026/);
    expect(await refusal(safeAddress, tokenAddress, encode(TRANSFER, [carol.address, input.amount, input.data]))).to.equal("no revert");
  });

  it("the Safe uses transferAndCall the same way", async function () {
    const i = await validated(alice, 50n);
    await run(tokenAddress, encode(TRANSFER_AND_CALL, [carol.address, i.amount, i.data, "0x"]));
    expect(await safeBalance()).to.equal(850n);
  });

  it("the Safe unwraps to plain TUSDC", async function () {
    const i = await validated(bob, 200n); // either owner can author an input
    const recipient = Wallet.createRandom().address;
    const receipt = await run(tokenAddress, encode(UNWRAP, [safeAddress, recipient, i.amount, i.data]));
    const [requested] = findEventsInReceipt(receipt, token, "UnwrapRequested");
    const settled = await waitForUnwrapSettlement(token, requested.args[1], receipt.blockNumber);
    expect([settled.name, settled.amount]).to.deep.equal(["UnwrapFinalized", 200n]);
    expect(await tusdc.balanceOf(recipient)).to.equal(200n);
    expect(await safeBalance()).to.equal(650n);
  });

  it("a gasless holder sends with it, without an insert grant", async function () {
    const i = await validated(carol, 30n, carol.address);
    await gaslessAsCarol(encode(TRANSFER, [safeAddress, i.amount, i.data]));
    expect(await carolBalance()).to.equal(620n); // 600 + 50 - 30
    expect(await safeBalance()).to.equal(680n);
  });

  it("the Safe spends as an operator, with its own input", async function () {
    const until = BigInt((await hre.ethers.provider.getBlock("latest"))!.timestamp) + 3600n;
    const i = await validated(alice, 20n);
    const call = encode(TRANSFER_FROM, [carol.address, safeAddress, i.amount, i.data]);
    expect(await refusal(safeAddress, tokenAddress, call)).to.equal("ERC7984UnauthorizedSpender");
    await gaslessAsCarol(encode("setOperator", [safeAddress, until]));
    await run(tokenAddress, call);
    expect(await carolBalance()).to.equal(600n);
    expect(await safeBalance()).to.equal(700n);
  });

  it("the existing on-chain input form still works after the upgrade", async function () {
    await (await relayer.sendTransaction({ to: carol.address, value: hre.ethers.parseEther("0.0003") })).wait();
    const { amount, data } = erc7984Input({ value: 1n, owner: carol.address, ownerAesKey: carol.key, token: tokenAddress });
    await (await token.connect(carol.signer)[TRANSFER](safeAddress, amount, data)).wait();
    expect(await carolBalance()).to.equal(599n);
  });

  it("a relayer cannot run a Safe transfer that one owner signed, nor change the one both signed", async function () {
    const i = await validated(alice, 5n);
    const { tx, signatures } = await sign(tokenAddress, encode(TRANSFER, [carol.address, i.amount, i.data]));
    const attempt = (t: SafeTx, s: typeof signatures) => hre.ethers.provider.call({ from: relayer.address, to: safeAddress, data: execCalldata(t, s) });
    await expect(attempt(tx, signatures.slice(0, 1))).to.be.rejectedWith(/GS020/);
    const changed = { ...tx, data: encode(TRANSFER, [mallory.address, i.amount, i.data]) };
    await expect(attempt(changed, signatures)).to.be.rejectedWith(/GS026/);
    await attempt(tx, signatures); // as signed, it runs
  });

  it("the Safe sends through the token's own forwarder: both owners sign the gasless authorization (EIP-1271)", async function () {
    const i = await validated(alice, 40n);
    const forwarderAddress = await forwarder.getAddress();
    const now = BigInt((await hre.ethers.provider.getBlock("latest"))!.timestamp);
    const m = { from: safeAddress, data: encode(TRANSFER, [carol.address, i.amount, i.data]), validAfter: 0n, validBefore: now + 3600n, nonce: hexlify(randomBytes(32)) };
    const digest = TypedDataEncoder.hash({ name: NAME, version: "1", chainId, verifyingContract: forwarderAddress }, EXECUTE_WITH_AUTHORIZATION_TYPES, m);
    const signatures = await Promise.all([alice, bob].map(async (o) => ({ owner: o.address, signature: await signSafeMessage(o.signer, safeAddress, chainId, digest) })));
    const args = (data: string, s: typeof signatures) => [m.from, data, m.validAfter, m.validBefore, m.nonce, joinSignatures(s), 0, "0x"];
    const refusalOf = (data: string, s: typeof signatures) =>
      refusal(relayer.address, forwarderAddress, forwarder.interface.encodeFunctionData("executeWithAuthorization", args(data, s)));

    expect(await refusalOf(m.data, signatures.slice(0, 1))).to.equal("ERC7984ForwarderInvalidSignature");
    expect(await refusalOf(encode(TRANSFER, [mallory.address, i.amount, i.data]), signatures)).to.equal("ERC7984ForwarderInvalidSignature");
    const nonce = await safe.nonce();
    await (await forwarder.executeWithAuthorization(...args(m.data, signatures))).wait();
    expect(await safe.nonce()).to.equal(nonce); // not a Safe transaction: the forwarder's nonce stops the replay
    expect(await refusalOf(m.data, signatures)).to.equal("ERC7984ForwarderNonceUsed");
    expect(await safeBalance()).to.equal(661n); // 701 - 40
    expect(await carolBalance()).to.equal(639n);
  });

  it("a gasless holder unwraps with it", async function () {
    const i = await validated(carol, 9n, carol.address);
    const recipient = Wallet.createRandom().address;
    const receipt = await gaslessAsCarol(encode(UNWRAP, [carol.address, recipient, i.amount, i.data]));
    const [requested] = findEventsInReceipt(receipt, token, "UnwrapRequested");
    const settled = await waitForUnwrapSettlement(token, requested.args[1], receipt.blockNumber);
    expect([settled.name, settled.amount]).to.deep.equal(["UnwrapFinalized", 9n]);
    expect(await tusdc.balanceOf(recipient)).to.equal(9n);
    expect(await carolBalance()).to.equal(630n);
  });

  it("a receiver contract keeps or returns what the Safe sends it, from its own balance or as an operator", async function () {
    const receiver = await hre.ethers.deployContract("ERC7984ReceiverMock", [], relayer);
    await receiver.waitForDeployment();
    const to = await receiver.getAddress();
    const received = async (from: string, value: bigint) => {
      const i = await validated(alice, value);
      const call = from === safeAddress
        ? encode(TRANSFER_AND_CALL, [to, i.amount, i.data, "0x1234"])
        : encode(TRANSFER_FROM_AND_CALL, [from, to, i.amount, i.data, "0x1234"]);
      const [event] = findEventsInReceipt(await run(tokenAddress, call), receiver, "Received");
      expect([event.args[0], event.args[1], event.args[3]]).to.deep.equal([safeAddress, from, "0x1234"]);
    };
    await received(safeAddress, 11n);
    await received(carol.address, 30n);
    expect(await safeBalance()).to.equal(650n); // 661 - 11
    expect(await carolBalance()).to.equal(600n); // 630 - 30

    await (await receiver.setMode(1)).wait(); // Reject: the token refunds
    await received(safeAddress, 12n);
    await received(carol.address, 31n);
    expect(await safeBalance()).to.equal(650n);
    expect(await carolBalance()).to.equal(600n);
  });

  it("a contract that verifies its user's input itself spends it for that user only", async function () {
    const operator = await hre.ethers.deployContract("ERC7984OperatorMock", [], relayer);
    await operator.waitForDeployment();
    const operatorAddress = await operator.getAddress();
    const until = BigInt((await hre.ethers.provider.getBlock("latest"))!.timestamp) + 3600n;
    await gaslessAsCarol(encode("setOperator", [operatorAddress, until]));
    const { handle, signatures } = await validateCiphertextViaProxy({
      signer: carol.signer, userAesKey: carol.key, value: 25n, account: carol.address, app: operatorAddress, chainId, proxyUrl: PROXY_URL,
    });
    await (await relayer.sendTransaction({ to: carol.address, value: hre.ethers.parseEther("0.0003") })).wait();
    await (await (operator.connect(carol.signer) as any).moveInput(tokenAddress, safeAddress, handle, signatures)).wait();
    expect(await carolBalance()).to.equal(575n);
    expect(await safeBalance()).to.equal(675n);
    const replay = operator.interface.encodeFunctionData("moveInput", [tokenAddress, mallory.address, handle, signatures]);
    expect(await refusal(mallory.address, operatorAddress, replay)).to.equal("InvalidSigner");
  });

  it("the Safe's owners still hold no ETH", async function () {
    for (const o of [alice, bob]) expect(await hre.ethers.provider.getBalance(o.address)).to.equal(0n);
  });
});
