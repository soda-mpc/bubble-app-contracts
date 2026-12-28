/**
 * ConfidentialERC20WrapperFactory and what it deploys: a ConfidentialERC20Wrapper over TUSDC, its ConfidentialNotePool
 * and an ERC7984Forwarder for each. Checks the wiring, the owner's powers, and relayed calls through both forwarders
 * from a holder that never holds gas. Needs the Soda MPC precompiles (the token and the pool encrypt at
 * initialization):
 *
 *   npx hardhat test test/ConfidentialERC20WrapperFactory.test.ts --network sepolia-arbitrum
 */
import { expect } from "chai";
import hre from "hardhat";
import { Wallet, ZeroAddress, ZeroHash } from "ethers";
import dotenv from "dotenv";

import { decryptValueViaProxy, defaultProxyUrl, getUserKeyViaProxy } from "./helpers/bubbleCryptoTransport";
import { erc7984Input } from "./helpers/erc7984";
import { signExecuteWithAuthorization, signPermit, signTransientInsertPermission } from "./helpers/gaslessAuth";
import { DELAY_BALANCE_SYNC_MS, delay, findEventsInReceipt, getGcAclAddress, getGcAclContract } from "./helpers/testHelpers";

dotenv.config();

const PROXY_URL = process.env.PROXY_URL || defaultProxyUrl(hre.network.config.chainId ?? 0);
const NAME = "Confidential Test USDC";
const SYMBOL = "cTUSDC";
const CONTRACT_URI = "https://example.com/ctusdc.json";
/** The fewest confirmations the pool implementation accepts, and what the pools get. */
const MIN_NOTE_CONFIRMATIONS = 2;
const NOTE_CONFIRMATIONS = 3;
const TRANSFER_INPUT = "confidentialTransfer(address,bytes32,bytes)";
const TRANSFER_AND_CALL_INPUT = "confidentialTransferAndCall(address,bytes32,bytes,bytes)";
const POOL_INITIALIZE = "initialize(address,address,uint32,address)";
const POOL_INITIALIZE_3 = "initialize(address,address,uint32)";
/** keccak256("eip1967.proxy.implementation") - 1 */
const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

type Party = { signer: any; address: string; key: Buffer };
type Config = {
  underlying: string;
  name: string;
  symbol: string;
  contractURI: string;
  owner: string;
  pauser: string;
  underlyingDenyListSelector: string;
};

describe("ConfidentialERC20WrapperFactory", function () {
  this.timeout(1_800_000);

  let alice: Party; // deployer and owner
  let relayer: Party; // pays the gas of every relayed call; never encrypts
  let pauserSigner: any; // can only pause
  let temp: Party; // holder that never holds gas
  let carol: Party;
  let chainId: number;

  let usdc: any;
  let usdcAddress: string;
  let tokenImplementation: any;
  let poolImplementation: any;
  let factory: any;

  let token: any;
  let tokenAddress: string;
  let tokenForwarder: any;
  let pool: any;
  let poolAddress: string;
  let poolForwarder: any;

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
    pauserSigner = Wallet.createRandom().connect(hre.ethers.provider);
    await (await signers[0].sendTransaction({ to: pauserSigner.address, value: hre.ethers.parseEther("0.0005") })).wait();
    alice = await party(signers[0]);
    relayer = await party(relayerSigner);
    temp = await party(Wallet.createRandom().connect(hre.ethers.provider));
    carol = await party(Wallet.createRandom().connect(hre.ethers.provider));

    usdc = await hre.ethers.deployContract("TUSDC", ["Test USDC", "TUSDC"], alice.signer);
    await usdc.waitForDeployment();
    usdcAddress = await usdc.getAddress();
    await (await usdc.setDecimals(6)).wait();

    tokenImplementation = await hre.ethers.deployContract("ConfidentialERC20Wrapper", [], alice.signer);
    await tokenImplementation.waitForDeployment();
    poolImplementation = await hre.ethers.deployContract("ConfidentialNotePool", [MIN_NOTE_CONFIRMATIONS], alice.signer);
    await poolImplementation.waitForDeployment();
    factory = await hre.ethers.deployContract(
      "ConfidentialERC20WrapperFactory",
      [await tokenImplementation.getAddress(), await poolImplementation.getAddress()],
      alice.signer
    );
    await factory.waitForDeployment();
  });

  // --- helpers -------------------------------------------------------------------------------

  async function party(signer: any): Promise<Party> {
    return { signer, address: signer.address, key: await getUserKeyViaProxy(signer, PROXY_URL) };
  }

  async function now(): Promise<bigint> {
    return BigInt((await hre.ethers.provider.getBlock("latest"))!.timestamp);
  }

  function config(overrides: Partial<Config> = {}): Config {
    return {
      underlying: usdcAddress,
      name: NAME,
      symbol: SYMBOL,
      contractURI: CONTRACT_URI,
      owner: alice.address,
      pauser: pauserSigner.address,
      underlyingDenyListSelector: "0x00000000",
      ...overrides,
    };
  }

  async function confidentialBalance(holder: Party): Promise<bigint> {
    await delay(DELAY_BALANCE_SYNC_MS);
    const handle = BigInt(await token.confidentialBalanceOf(holder.address));
    return handle === 0n ? 0n : decryptValueViaProxy(handle, holder.signer, holder.key, PROXY_URL);
  }

  async function insertGrant(from: Party, target: string) {
    const gcAcl = await getGcAclContract(hre, relayer.signer);
    return signTransientInsertPermission({
      signer: from.signer,
      user: from.address,
      token: target,
      chainId,
      gcAcl: getGcAclAddress(chainId),
      nonce: await gcAcl.transientInsertNonce(from.address),
    });
  }

  /** `from` signs a call to the forwarder's target (and its insert grant, if `withGrant`); the relayer submits it. */
  async function relay(forwarder: any, domainName: string, from: Party, data: string, withGrant = false) {
    const auth = await signExecuteWithAuthorization({
      signer: from.signer,
      forwarder: await forwarder.getAddress(),
      tokenName: domainName,
      chainId,
      from: from.address,
      data,
      validBefore: (await now()) + 3600n,
    });
    const grant = withGrant ? await insertGrant(from, await forwarder.targetContract()) : undefined;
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

  async function expectNoGas() {
    expect(await hre.ethers.provider.getBalance(temp.address), "temp holds gas").to.equal(0n);
  }

  async function implementationOf(proxy: string): Promise<string> {
    const word = await hre.ethers.provider.getStorage(proxy, IMPLEMENTATION_SLOT);
    return hre.ethers.getAddress("0x" + word.slice(26));
  }

  // --- deployment ----------------------------------------------------------------------------

  describe("deployment", function () {
    it("refuses implementations without code", async function () {
      const Factory = await hre.ethers.getContractFactory("ConfidentialERC20WrapperFactory", alice.signer);
      const poolImpl = await poolImplementation.getAddress();
      await expect(Factory.deploy(carol.address, poolImpl))
        .to.be.revertedWithCustomError(factory, "ConfidentialERC20WrapperFactoryInvalidImplementation")
        .withArgs(carol.address);
      await expect(Factory.deploy(await tokenImplementation.getAddress(), carol.address))
        .to.be.revertedWithCustomError(factory, "ConfidentialERC20WrapperFactoryInvalidImplementation")
        .withArgs(carol.address);
    });

    it("deploys the token, its pool and both forwarders in one transaction, and names them all in one event", async function () {
      const receipt = await (await factory.createToken(config(), NOTE_CONFIRMATIONS)).wait();
      const events = findEventsInReceipt(receipt, factory, "ConfidentialTokenCreated");
      expect(events).to.have.length(1);
      const [tokenAddr, underlying, owner, tokenForwarderAddr, poolAddr, poolForwarderAddr, creator] = events[0].args;
      expect(underlying).to.equal(usdcAddress);
      expect(owner).to.equal(alice.address);
      expect(creator).to.equal(alice.address);

      tokenAddress = tokenAddr;
      poolAddress = poolAddr;
      token = await hre.ethers.getContractAt("ConfidentialERC20Wrapper", tokenAddr, alice.signer);
      pool = await hre.ethers.getContractAt("ConfidentialNotePool", poolAddr, alice.signer);
      tokenForwarder = await hre.ethers.getContractAt("ERC7984Forwarder", tokenForwarderAddr, alice.signer);
      poolForwarder = await hre.ethers.getContractAt("ERC7984Forwarder", poolForwarderAddr, alice.signer);

      // Each proxy runs the factory's implementation.
      expect(await implementationOf(tokenAddr)).to.equal(await tokenImplementation.getAddress());
      expect(await implementationOf(poolAddr)).to.equal(await poolImplementation.getAddress());

      // The token, as configured.
      expect(await token.name()).to.equal(NAME);
      expect(await token.symbol()).to.equal(SYMBOL);
      expect(await token.contractURI()).to.equal(CONTRACT_URI);
      expect(await token.decimals()).to.equal(6n);
      expect(await token.underlying()).to.equal(usdcAddress);
      expect(await token.pauser()).to.equal(pauserSigner.address);
      expect(await token.paused()).to.equal(false);
      expect(await token.getUnderlyingDenyListSelector()).to.equal("0x00000000");

      // The pool, backed by the token.
      expect(await pool.asset()).to.equal(tokenAddr);
      expect(await pool.noteConfirmations()).to.equal(BigInt(NOTE_CONFIRMATIONS));
      expect(await pool.minNoteConfirmations()).to.equal(BigInt(MIN_NOTE_CONFIRMATIONS));
      expect(await pool.tokenKeyHandle()).to.not.equal(0n);

      // Each forwarder is bound to its target, and each target trusts it.
      expect(await tokenForwarder.targetContract()).to.equal(tokenAddr);
      expect(await token.trustedForwarder()).to.equal(tokenForwarderAddr);
      expect(await poolForwarder.targetContract()).to.equal(poolAddr);
      expect(await pool.trustedForwarder()).to.equal(poolForwarderAddr);
      expect((await tokenForwarder.eip712Domain()).name).to.equal(NAME);
      expect((await poolForwarder.eip712Domain()).name).to.equal(`${NAME} Note Pool`);

      // The owner owns both from the start; the factory holds nothing.
      for (const c of [token, pool]) {
        expect(await c.owner()).to.equal(alice.address);
        expect(await c.pendingOwner()).to.equal(ZeroAddress);
      }
    });

    it("the proxies and the implementations cannot be initialized again", async function () {
      const cfg = config();
      for (const t of [token, tokenImplementation]) {
        await expect(t.initialize(cfg, ZeroAddress)).to.be.revertedWithCustomError(token, "InvalidInitialization");
      }
      for (const p of [pool, poolImplementation]) {
        await expect(p[POOL_INITIALIZE](tokenAddress, alice.address, NOTE_CONFIRMATIONS, ZeroAddress))
          .to.be.revertedWithCustomError(pool, "InvalidInitialization");
        await expect(p[POOL_INITIALIZE_3](tokenAddress, alice.address, NOTE_CONFIRMATIONS))
          .to.be.revertedWithCustomError(pool, "InvalidInitialization");
      }
    });

    it("refuses an underlying without code", async function () {
      await expect(factory.createToken(config({ underlying: carol.address }), NOTE_CONFIRMATIONS))
        .to.be.revertedWithCustomError(factory, "ConfidentialERC20WrapperFactoryInvalidUnderlying")
        .withArgs(carol.address);
    });

    it("passes up the pool's, the owner's and the forwarder's checks", async function () {
      await expect(factory.createToken(config(), MIN_NOTE_CONFIRMATIONS - 1))
        .to.be.revertedWithCustomError(pool, "ERC7984NotePoolConfirmationsTooLow")
        .withArgs(MIN_NOTE_CONFIRMATIONS - 1, MIN_NOTE_CONFIRMATIONS);
      await expect(factory.createToken(config({ owner: ZeroAddress }), NOTE_CONFIRMATIONS))
        .to.be.revertedWithCustomError(token, "OwnableInvalidOwner")
        .withArgs(ZeroAddress);
      await expect(factory.createToken(config({ name: "" }), NOTE_CONFIRMATIONS))
        .to.be.revertedWithCustomError(tokenForwarder, "ERC7984ForwarderEmptyName");
    });
  });

  // --- gasless use ---------------------------------------------------------------------------

  describe("gasless use", function () {
    it("a holder with no gas transfers through the token's forwarder", async function () {
      await (await usdc.mint(alice.address, 1000n)).wait();
      await (await usdc.approve(tokenAddress, 1000n)).wait();
      await (await token.wrap(temp.address, 300n)).wait();

      const amount = erc7984Input({ value: 40n, owner: temp.address, ownerAesKey: temp.key, token: tokenAddress });
      const data = token.interface.encodeFunctionData(TRANSFER_INPUT, [carol.address, amount.amount, amount.data]);
      await (await relay(tokenForwarder, NAME, temp, data, true)).wait();
      expect(await confidentialBalance(temp)).to.equal(260n);
      expect(await confidentialBalance(carol)).to.equal(40n);
      await expectNoGas();
    });

    it("a holder with no gas deposits into the pool through the token's forwarder", async function () {
      const amount = erc7984Input({ value: 60n, owner: temp.address, ownerAesKey: temp.key, token: tokenAddress });
      const data = token.interface.encodeFunctionData(TRANSFER_AND_CALL_INPUT, [poolAddress, amount.amount, amount.data, "0x"]);
      const receipt = await (await relay(tokenForwarder, NAME, temp, data, true)).wait();
      const [deposited] = findEventsInReceipt(receipt, pool, "Deposited");
      expect(deposited.args[0], "from").to.equal(temp.address);
      expect(deposited.args[1], "note owner").to.equal(temp.address);
      expect(await decryptValueViaProxy(BigInt(deposited.args[2]), temp.signer, temp.key, PROXY_URL)).to.equal(60n);
      expect(await confidentialBalance(temp)).to.equal(200n);
      await expectNoGas();
    });

    it("a holder with no gas wraps and deposits through the pool's forwarder", async function () {
      await (await usdc.mint(temp.address, 100n)).wait();
      const p = await signPermit({ signer: temp.signer, token: usdc, spender: poolAddress, value: 100n, deadline: (await now()) + 3600n, chainId });
      await (await usdc.connect(relayer.signer).permit(temp.address, poolAddress, 100n, p.deadline, p.v, p.r, p.s)).wait();

      const data = pool.interface.encodeFunctionData("wrapAndDeposit", [100n, carol.address]);
      const receipt = await (await relay(poolForwarder, `${NAME} Note Pool`, temp, data)).wait();
      const [deposited] = findEventsInReceipt(receipt, pool, "Deposited");
      expect(deposited.args[0], "from").to.equal(temp.address);
      expect(deposited.args[1], "note owner").to.equal(carol.address);
      expect(await usdc.balanceOf(temp.address)).to.equal(0n);
      expect(await usdc.balanceOf(tokenAddress)).to.equal(400n);
      await expectNoGas();
    });

    it("a holder with no gas wraps with a permit through the token's forwarder, with no insert grant", async function () {
      await (await usdc.mint(temp.address, 50n)).wait();
      const p = await signPermit({ signer: temp.signer, token: usdc, spender: tokenAddress, value: 50n, deadline: (await now()) + 3600n, chainId });
      const data = token.interface.encodeFunctionData("wrapWithPermit", [temp.address, 50n, p.deadline, p.v, p.r, p.s]);
      const receipt = await (await relay(tokenForwarder, NAME, temp, data)).wait();
      const [wrapped] = findEventsInReceipt(receipt, token, "Wrap");
      expect(wrapped.args[0]).to.equal(temp.address);
      expect(wrapped.args[1]).to.equal(50n);
      expect(await usdc.balanceOf(temp.address)).to.equal(0n);
      expect(await usdc.allowance(temp.address, tokenAddress)).to.equal(0n);
      expect(await confidentialBalance(temp)).to.equal(250n);
      await expectNoGas();
    });
  });

  // --- admin ---------------------------------------------------------------------------------

  describe("admin", function () {
    it("only the owner blocks and unblocks", async function () {
      await expect(token.connect(relayer.signer).blockUser(carol.address))
        .to.be.revertedWithCustomError(token, "OwnableUnauthorizedAccount")
        .withArgs(relayer.address);
      await (await token.blockUser(carol.address)).wait();
      expect(await token.isBlocked(carol.address)).to.equal(true);
      await (await token.unblockUser(carol.address)).wait();
      expect(await token.isBlocked(carol.address)).to.equal(false);
    });

    it("the pauser pauses, only the owner unpauses", async function () {
      await expect(token.pause()).to.be.revertedWithCustomError(token, "ERC7984PausableUnauthorizedPauser").withArgs(alice.address);
      await (await token.connect(pauserSigner).pause()).wait();
      expect(await token.paused()).to.equal(true);
      await expect(token.connect(pauserSigner).unpause())
        .to.be.revertedWithCustomError(token, "OwnableUnauthorizedAccount")
        .withArgs(pauserSigner.address);
      await (await token.unpause()).wait();
      expect(await token.paused()).to.equal(false);
    });

    it("owner functions refuse forwarded calls, even signed by the owner", async function () {
      const blockData = token.interface.encodeFunctionData("blockUser", [carol.address]);
      await expect(relay(tokenForwarder, NAME, alice, blockData))
        .to.be.revertedWithCustomError(token, "ERC7984ForwarderContextForwardedCall");
      const confirmationsData = pool.interface.encodeFunctionData("setNoteConfirmations", [NOTE_CONFIRMATIONS + 1]);
      await expect(relay(poolForwarder, `${NAME} Note Pool`, alice, confirmationsData))
        .to.be.revertedWithCustomError(pool, "ERC7984ForwarderContextForwardedCall");
    });

    it("acceptOwnership refuses a forwarded call; the pending owner accepts with its own transaction", async function () {
      await (await alice.signer.sendTransaction({ to: carol.address, value: hre.ethers.parseEther("0.0005") })).wait();
      await (await token.transferOwnership(carol.address)).wait();
      expect(await token.pendingOwner()).to.equal(carol.address);

      const acceptData = token.interface.encodeFunctionData("acceptOwnership", []);
      await expect(relay(tokenForwarder, NAME, carol, acceptData))
        .to.be.revertedWithCustomError(token, "ERC7984ForwarderContextForwardedCall");
      expect(await token.owner()).to.equal(alice.address);

      await (await token.connect(carol.signer).acceptOwnership()).wait();
      expect(await token.owner()).to.equal(carol.address);

      // Hand it back, so the upgrade test runs as alice.
      await (await token.connect(carol.signer).transferOwnership(alice.address)).wait();
      await (await token.acceptOwnership()).wait();
      expect(await token.owner()).to.equal(alice.address);
    });

    it("ownership cannot be renounced", async function () {
      await expect(token.renounceOwnership()).to.be.revertedWithCustomError(
        token,
        "ConfidentialERC20WrapperRenounceOwnershipDisabled"
      );
    });

    it("only the owner upgrades the token, which keeps its state", async function () {
      const next = await hre.ethers.deployContract("ConfidentialERC20Wrapper", [], alice.signer);
      await next.waitForDeployment();
      const nextAddress = await next.getAddress();
      await expect(token.connect(relayer.signer).upgradeToAndCall(nextAddress, "0x"))
        .to.be.revertedWithCustomError(token, "OwnableUnauthorizedAccount")
        .withArgs(relayer.address);

      const balance = await token.confidentialBalanceOf(temp.address);
      await (await token.upgradeToAndCall(nextAddress, "0x")).wait();
      expect(await implementationOf(tokenAddress)).to.equal(nextAddress);
      expect(await token.name()).to.equal(NAME);
      expect(await token.trustedForwarder()).to.equal(await tokenForwarder.getAddress());
      expect(await token.confidentialBalanceOf(temp.address)).to.equal(balance);
      expect(balance).to.not.equal(ZeroHash);
    });
  });
});
