/**
 * Local checks for ERC7984Forwarder. No MPC: the target is ERC2771TargetMock, which reads the appended signer
 * like ERC7984Gasless and ERC7984NotePoolGasless and records it, so the forwarder's own rules run on the Hardhat
 * network. The gasless token and pool are covered on a Bubble network by ERC7984Gasless.test.ts and
 * ERC7984NotePoolGasless.test.ts.
 *
 * Run: npm test
 */
import { expect } from "chai";
import hre from "hardhat";

import { signCancelAuthorization, signExecuteWithAuthorization } from "./helpers/gaslessAuth";

/** The forwarder's EIP-712 domain name: the deployer names it after its target. */
const DOMAIN_NAME = "Target";
const HOUR = 3600n;

describe("ERC7984Forwarder", function () {
  async function deploy() {
    const [holder, relayer, stranger] = await hre.ethers.getSigners();
    const target: any = await hre.ethers.deployContract("ERC2771TargetMock", ["Target"], holder);
    await target.waitForDeployment();
    const targetAddress = await target.getAddress();
    const forwarder: any = await hre.ethers.deployContract("ERC7984Forwarder", [targetAddress, DOMAIN_NAME], holder);
    await forwarder.waitForDeployment();
    const forwarderAddress = await forwarder.getAddress();
    await (await target.setTrustedForwarder(forwarderAddress)).wait();
    const chainId = Number((await hre.ethers.provider.getNetwork()).chainId);
    return { holder, relayer, stranger, target, targetAddress, forwarder, forwarderAddress, chainId };
  }
  type Ctx = Awaited<ReturnType<typeof deploy>>;

  async function now(): Promise<bigint> {
    return BigInt((await hre.ethers.provider.getBlock("latest"))!.timestamp);
  }

  async function sign(
    ctx: Ctx,
    data: string,
    opts: { signer?: any; from?: string; validAfter?: bigint; validBefore?: bigint } = {}
  ) {
    return signExecuteWithAuthorization({
      signer: opts.signer ?? ctx.holder,
      forwarder: ctx.forwarderAddress,
      tokenName: DOMAIN_NAME,
      chainId: ctx.chainId,
      from: opts.from ?? ctx.holder.address,
      data,
      validAfter: opts.validAfter,
      validBefore: opts.validBefore ?? (await now()) + HOUR,
    });
  }

  function execute(ctx: Ctx, auth: any, data?: string, grant?: { nonce: bigint; signature: string }) {
    return ctx.forwarder
      .connect(ctx.relayer)
      .executeWithAuthorization(
        auth.from,
        data ?? auth.data,
        auth.validAfter,
        auth.validBefore,
        auth.nonce,
        auth.signature,
        grant?.nonce ?? 0n,
        grant?.signature ?? "0x"
      );
  }

  const record = (ctx: Ctx, value: bigint) => ctx.target.interface.encodeFunctionData("record", [value]);

  function cancelSignature(ctx: Ctx, nonce: string, signer = ctx.holder, authorizer = ctx.holder.address) {
    return signCancelAuthorization({
      signer,
      forwarder: ctx.forwarderAddress,
      tokenName: DOMAIN_NAME,
      chainId: ctx.chainId,
      authorizer,
      nonce,
    });
  }

  describe("deployment", function () {
    it("is bound to its target, under the EIP-712 domain named at deployment", async function () {
      const ctx = await deploy();
      expect(await ctx.forwarder.targetContract()).to.equal(ctx.targetAddress);
      const domain = await ctx.forwarder.eip712Domain();
      expect(domain.name).to.equal(DOMAIN_NAME);
      expect(domain.version).to.equal("1");
      expect(domain.verifyingContract).to.equal(ctx.forwarderAddress);
      expect(await ctx.forwarder.domainSeparator()).to.equal(
        hre.ethers.TypedDataEncoder.hashDomain({
          name: DOMAIN_NAME,
          version: "1",
          chainId: ctx.chainId,
          verifyingContract: ctx.forwarderAddress,
        })
      );
    });

    it("refuses the zero address as its target", async function () {
      const ctx = await deploy();
      const factory = await hre.ethers.getContractFactory("ERC7984Forwarder", ctx.holder);
      await expect(factory.deploy(hre.ethers.ZeroAddress, DOMAIN_NAME)).to.be.revertedWithCustomError(
        ctx.forwarder,
        "ERC7984ForwarderZeroTarget"
      );
    });

    it("refuses an empty domain name", async function () {
      const ctx = await deploy();
      const factory = await hre.ethers.getContractFactory("ERC7984Forwarder", ctx.holder);
      await expect(factory.deploy(ctx.targetAddress, "")).to.be.revertedWithCustomError(
        ctx.forwarder,
        "ERC7984ForwarderEmptyName"
      );
    });
  });

  describe("executeWithAuthorization", function () {
    it("runs a signed call as the signer while the relayer pays, once", async function () {
      const ctx = await deploy();
      const auth = await sign(ctx, record(ctx, 42n));
      const tx = await execute(ctx, auth);
      await expect(tx).to.emit(ctx.forwarder, "AuthorizationExecuted").withArgs(ctx.holder.address, auth.nonce);
      const receipt = (await tx.wait())!;
      expect(receipt.from.toLowerCase()).to.equal(ctx.relayer.address.toLowerCase());
      expect(await ctx.target.lastSender()).to.equal(ctx.holder.address);
      expect(await ctx.target.lastValue()).to.equal(42n);
      expect(await ctx.forwarder.authorizationUsed(ctx.holder.address, auth.nonce)).to.equal(true);
      await expect(execute(ctx, auth))
        .to.be.revertedWithCustomError(ctx.forwarder, "ERC7984ForwarderNonceUsed")
        .withArgs(ctx.holder.address, auth.nonce);
    });

    it("has the target consume the insert grant as the signer before the call, and only when one is given", async function () {
      const ctx = await deploy();
      await (await execute(ctx, await sign(ctx, record(ctx, 1n)))).wait();
      expect(await ctx.target.grantCallIndex(), "no grant, no grant call").to.equal(0n);

      await (await execute(ctx, await sign(ctx, record(ctx, 7n)), undefined, { nonce: 5n, signature: "0x1234" })).wait();
      expect(await ctx.target.lastGrantUser()).to.equal(ctx.holder.address);
      expect(await ctx.target.lastGrantNonce()).to.equal(5n);
      expect(await ctx.target.grantCallIndex()).to.be.lessThan(await ctx.target.recordCallIndex());
    });

    it("covers the whole calldata: changed data fails the signature check", async function () {
      const ctx = await deploy();
      const auth = await sign(ctx, record(ctx, 1n));
      await expect(execute(ctx, auth, record(ctx, 2n)))
        .to.be.revertedWithCustomError(ctx.forwarder, "ERC7984ForwarderInvalidSignature")
        .withArgs(ctx.holder.address);
    });

    it("rejects a signature by someone other than `from`", async function () {
      const ctx = await deploy();
      const auth = await sign(ctx, record(ctx, 1n), { signer: ctx.stranger });
      await expect(execute(ctx, auth))
        .to.be.revertedWithCustomError(ctx.forwarder, "ERC7984ForwarderInvalidSignature")
        .withArgs(ctx.holder.address);
    });

    it("runs only inside its window", async function () {
      const ctx = await deploy();
      const data = record(ctx, 1n);
      const t = await now();
      await expect(execute(ctx, await sign(ctx, data, { validBefore: t })))
        .to.be.revertedWithCustomError(ctx.forwarder, "ERC7984ForwarderExpired")
        .withArgs(t);
      await expect(execute(ctx, await sign(ctx, data, { validAfter: t + HOUR, validBefore: t + 2n * HOUR })))
        .to.be.revertedWithCustomError(ctx.forwarder, "ERC7984ForwarderNotYetValid")
        .withArgs(t + HOUR);
    });

    it("refuses the target, itself and zero as `from`", async function () {
      const ctx = await deploy();
      for (const from of [ctx.targetAddress, ctx.forwarderAddress, hre.ethers.ZeroAddress]) {
        await expect(execute(ctx, await sign(ctx, record(ctx, 1n), { from })))
          .to.be.revertedWithCustomError(ctx.forwarder, "ERC7984ForwarderInvalidSigner")
          .withArgs(from);
      }
    });

    it("refuses calldata without a selector", async function () {
      const ctx = await deploy();
      for (const data of ["0x", "0x123456"]) {
        await expect(execute(ctx, await sign(ctx, data))).to.be.revertedWithCustomError(
          ctx.forwarder,
          "ERC7984ForwarderEmptyData"
        );
      }
    });

    it("refuses a target that does not trust it", async function () {
      const ctx = await deploy();
      await (await ctx.target.setTrustedForwarder(hre.ethers.ZeroAddress)).wait();
      await expect(execute(ctx, await sign(ctx, record(ctx, 1n))))
        .to.be.revertedWithCustomError(ctx.forwarder, "ERC7984ForwarderUntrusted")
        .withArgs(ctx.targetAddress);
    });

    it("passes the target's revert up and leaves the nonce unused", async function () {
      const ctx = await deploy();
      const auth = await sign(ctx, ctx.target.interface.encodeFunctionData("fail", []));
      await expect(execute(ctx, auth)).to.be.revertedWith("target failed");
      expect(await ctx.forwarder.authorizationUsed(ctx.holder.address, auth.nonce)).to.equal(false);
    });
  });

  describe("cancellation", function () {
    it("lets the signer cancel directly, once", async function () {
      const ctx = await deploy();
      const auth = await sign(ctx, record(ctx, 1n));
      await expect(ctx.forwarder.connect(ctx.holder).cancelAuthorization(auth.nonce))
        .to.emit(ctx.forwarder, "AuthorizationCanceled")
        .withArgs(ctx.holder.address, auth.nonce);
      await expect(execute(ctx, auth))
        .to.be.revertedWithCustomError(ctx.forwarder, "ERC7984ForwarderNonceUsed")
        .withArgs(ctx.holder.address, auth.nonce);
      await expect(ctx.forwarder.connect(ctx.holder).cancelAuthorization(auth.nonce))
        .to.be.revertedWithCustomError(ctx.forwarder, "ERC7984ForwarderNonceUsed")
        .withArgs(ctx.holder.address, auth.nonce);
    });

    it("cannot cancel an authorization that already ran", async function () {
      const ctx = await deploy();
      const auth = await sign(ctx, record(ctx, 1n));
      await (await execute(ctx, auth)).wait();
      await expect(ctx.forwarder.connect(ctx.holder).cancelAuthorization(auth.nonce))
        .to.be.revertedWithCustomError(ctx.forwarder, "ERC7984ForwarderNonceUsed")
        .withArgs(ctx.holder.address, auth.nonce);
    });

    it("lets a relayer cancel with the signer's signature", async function () {
      const ctx = await deploy();
      const auth = await sign(ctx, record(ctx, 1n));
      const signature = await cancelSignature(ctx, auth.nonce);
      await expect(ctx.forwarder.connect(ctx.relayer).cancelAuthorizationWithSig(ctx.holder.address, auth.nonce, signature))
        .to.emit(ctx.forwarder, "AuthorizationCanceled")
        .withArgs(ctx.holder.address, auth.nonce);
      await expect(execute(ctx, auth))
        .to.be.revertedWithCustomError(ctx.forwarder, "ERC7984ForwarderNonceUsed")
        .withArgs(ctx.holder.address, auth.nonce);
    });

    it("rejects a cancel signature from the wrong account, and zero as the authorizer", async function () {
      const ctx = await deploy();
      const nonce = hre.ethers.hexlify(hre.ethers.randomBytes(32));
      const wrong = await cancelSignature(ctx, nonce, ctx.stranger);
      await expect(ctx.forwarder.connect(ctx.relayer).cancelAuthorizationWithSig(ctx.holder.address, nonce, wrong))
        .to.be.revertedWithCustomError(ctx.forwarder, "ERC7984ForwarderInvalidSignature")
        .withArgs(ctx.holder.address);
      await expect(
        ctx.forwarder.connect(ctx.relayer).cancelAuthorizationWithSig(hre.ethers.ZeroAddress, nonce, wrong)
      )
        .to.be.revertedWithCustomError(ctx.forwarder, "ERC7984ForwarderInvalidSigner")
        .withArgs(hre.ethers.ZeroAddress);
    });
  });
});
