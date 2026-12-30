/**
 * Upgrades the deployed cTUSDC to this branch's implementation on a local fork of Sepolia: the real proxy, state,
 * owner and Bubble contracts, and nothing sent to the live chain. A real 2-of-2 Safe and a gasless holder then spend
 * on it, with inputs the live Bubble testnet validated.
 *
 * A fork has no evaluators, so amounts are not decrypted here: ERC7984OffchainInput.test.ts does that on a live testnet.
 * Not a fork of Arbitrum Sepolia: wrapping runs out of gas on a local fork of it.
 *
 *   npm run test:upgrade
 */
import { expect } from "chai";
import hre from "hardhat";
import { AbiCoder, Contract, Wallet, ZeroHash, getAddress, toBeHex } from "ethers";

import deployments from "../scripts/deployments/sepolia.json";
import { defaultProxyUrl, getUserKeyViaProxy } from "./helpers/bubbleCryptoTransport";
import { signExecuteWithAuthorization } from "./helpers/gaslessAuth";
import { SafeTx, createSafe, execCalldata, signSafeTx } from "./helpers/safe";
import { IMPLEMENTATION_SLOT, findEventsInReceipt, implementationOf, revertOf } from "./helpers/testHelpers";
import { validateCiphertextViaProxy } from "./helpers/validateCiphertext";

const TRANSFER = "confidentialTransfer(address,bytes32,bytes)";
const encodeSignatures = (signatures: string[]) => AbiCoder.defaultAbiCoder().encode(["bytes[]"], [signatures]);

("forking" in hre.network.config && hre.network.config.forking?.enabled ? describe : describe.skip)("Upgrade of the deployed cTUSDC, on a fork of Sepolia", function () {
  this.timeout(300_000);

  const { chainId } = deployments;
  const d = deployments.confidentialTokens.cTUSDC;
  const provider = hre.ethers.provider;
  let next: string; // this branch's implementation
  let stranger: any;

  before(async function () {
    expect(hre.network.name).to.equal("hardhat"); // never a live chain
    expect((await provider.getNetwork()).chainId).to.equal(BigInt(chainId));
    [stranger] = await hre.ethers.getSigners();
    const implementation = await hre.ethers.deployContract("ConfidentialERC20Wrapper");
    next = await implementation.getAddress();
  });

  async function asOwner(token: any): Promise<any> {
    const owner = await token.owner();
    await hre.network.provider.send("hardhat_impersonateAccount", [owner]);
    await hre.network.provider.send("hardhat_setBalance", [owner, "0x8ac7230489e80000"]);
    return token.connect(await hre.ethers.getSigner(owner));
  }

  /** Every getter without arguments, so that a new one is covered too. */
  async function getters(token: any): Promise<Record<string, string>> {
    const fns = token.interface.fragments.filter((f: any) => f.type === "function" && f.constant && f.inputs.length === 0);
    const entries: [string, string][] = [];
    for (const f of fns) {
      entries.push([f.name, await token[f.format()]().then((v: any) => String(v), (e: any) => `reverts ${e.revert?.name ?? e.data}`)]);
    }
    return Object.fromEntries(entries);
  }

  const transferRevert = (token: any, from: string, args: unknown[]) =>
    revertOf(provider, { from, to: d.token, data: token.interface.encodeFunctionData(TRANSFER, args) }, [token.interface]);

  it("upgrades, keeps its state, and can be rolled back", async function () {
    const token: any = await hre.ethers.getContractAt("ConfidentialERC20Wrapper", d.token, stranger);
    const previous = await implementationOf(provider, d.token);
    expect(previous).to.equal(getAddress(deployments.confidentialFactory.tokenImplementation));
    const before = await getters(token);
    expect(before.owner).to.equal(getAddress(d.owner));
    expect(before.trustedForwarder).to.equal(getAddress(d.tokenForwarder));

    // A 256-bit handle with signatures that no evaluator made.
    const handle = toBeHex((1n << 200n) | (6n << 24n), 32);
    const forged = encodeSignatures(await Promise.all([1, 2].map(() => Wallet.createRandom().signMessage("forged"))));
    expect(await transferRevert(token, stranger.address, [stranger.address, handle, forged])).to.equal("ERC7984InvalidEncryptedInput");

    await expect(token.upgradeToAndCall(next, "0x")).to.be.revertedWithCustomError(token, "OwnableUnauthorizedAccount");

    const owned = await asOwner(token);
    const receipt = await (await owned.upgradeToAndCall(next, "0x")).wait();
    expect(await implementationOf(provider, d.token)).to.equal(next);
    // The upgrade writes the implementation slot and nothing else, so every balance, operator and block stays.
    // StorageLayout.test.ts checks that the new code reads them from the same places.
    const trace: any = await hre.network.provider.send("debug_traceTransaction", [receipt.hash, { disableMemory: true, disableStorage: true }]);
    const writes = trace.structLogs.filter((l: any) => l.op === "SSTORE").map((l: any) => BigInt("0x" + l.stack[l.stack.length - 1].replace(/^0x/, "")));
    expect(writes).to.deep.equal([BigInt(IMPLEMENTATION_SLOT)]);
    expect(await getters(token)).to.deep.equal(before);

    // The new form now reaches the chain's own verifier, which refuses the forgery.
    expect(await transferRevert(token, stranger.address, [stranger.address, handle, forged])).to.equal("InvalidSigner");
    const config = { underlying: d.underlying, name: "x", symbol: "x", contractURI: "", owner: stranger.address, pauser: stranger.address, underlyingDenyListSelector: "0x00000000" };
    await expect(token.initialize(config, stranger.address)).to.be.revertedWithCustomError(token, "InvalidInitialization");

    await (await owned.upgradeToAndCall(previous, "0x")).wait();
    expect(await implementationOf(provider, d.token)).to.equal(previous);
    expect(await getters(token)).to.deep.equal(before);
  });

  it("once upgraded, serves a 2-of-2 Safe and a gasless holder", async function () {
    const proxyUrl = process.env.PROXY_URL || defaultProxyUrl(chainId);
    const token: any = await hre.ethers.getContractAt("ConfidentialERC20Wrapper", d.token, stranger);
    const forwarder: any = await hre.ethers.getContractAt("ERC7984Forwarder", d.tokenForwarder, stranger);
    const tusdc: any = await hre.ethers.getContractAt("TUSDC", d.underlying, stranger);
    const owners = [1, 2].map(() => new Wallet(Wallet.createRandom().privateKey, provider));
    const holder = new Wallet(Wallet.createRandom().privateKey, provider);
    const safe: Contract = await createSafe(stranger, owners.map((o) => o.address), 2);
    const safeAddress = await safe.getAddress();

    // Balances made by the old implementation, spent under the new one.
    await (await tusdc.mint(stranger.address, 1500n)).wait();
    await (await tusdc.approve(d.token, 1500n)).wait();
    await (await token.wrap(safeAddress, 1000n)).wait();
    await (await token.wrap(holder.address, 500n)).wait();
    const balances = () => Promise.all([safeAddress, holder.address].map((a) => token.confidentialBalanceOf(a)));
    const wrapped = await balances();
    expect(wrapped).to.not.include(ZeroHash);
    await (await (await asOwner(token)).upgradeToAndCall(next, "0x")).wait();
    expect(await balances()).to.deep.equal(wrapped);

    const transferData = async (signer: Wallet, account: string, to: string) => {
      const userAesKey = await getUserKeyViaProxy(signer, proxyUrl);
      const { handle, signatures } = await validateCiphertextViaProxy({ signer, userAesKey, value: 100n, account, app: d.token, chainId, proxyUrl });
      return token.interface.encodeFunctionData(TRANSFER, [to, handle, encodeSignatures(signatures)]);
    };
    const expectTransfer = (receipt: any, from: string, to: string) => {
      const [event] = findEventsInReceipt(receipt, token, "ConfidentialTransfer");
      expect([event.args[0], event.args[1]]).to.deep.equal([from, to]);
    };

    const tx: SafeTx = { to: d.token, data: await transferData(owners[0], safeAddress, holder.address), operation: 0, nonce: await safe.nonce() };
    const signed = await Promise.all(owners.map(async (o) => ({ owner: o.address, signature: await signSafeTx(o, safeAddress, chainId, tx) })));
    expectTransfer(await (await stranger.sendTransaction({ to: safeAddress, data: execCalldata(tx, signed) })).wait(), safeAddress, holder.address);

    // Through the forwarder deployed with the token.
    const a = await signExecuteWithAuthorization({
      signer: holder, forwarder: d.tokenForwarder, tokenName: d.name, chainId, from: holder.address,
      data: await transferData(holder, holder.address, safeAddress), validBefore: BigInt((await provider.getBlock("latest"))!.timestamp) + 3600n,
    });
    expectTransfer(await (await forwarder.executeWithAuthorization(a.from, a.data, a.validAfter, a.validBefore, a.nonce, a.signature, 0, "0x")).wait(), holder.address, safeAddress);
  });
});
