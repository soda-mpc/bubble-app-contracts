/** The checks upgrade-confidential-token.ts makes around an upgrade. Local, no Bubble. */
import { expect } from "chai";
import hre from "hardhat";
import { Wallet } from "ethers";
import { checkBubbleAddresses, checkCode, readState, unexpectedChanges } from "../scripts/upgrade-utils";
import { BUBBLE_GETTERS, bubbleAddress } from "./helpers/bubbleAddresses";

const CONTRACT = "ConfidentialERC20Wrapper";

describe("Upgrade checks", function () {
  let implementation: string;
  let other: string;

  before(async function () {
    if (hre.network.name !== "hardhat") this.skip();
    implementation = await (await hre.ethers.deployContract(CONTRACT)).getAddress();
    other = await (await hre.ethers.deployContract("TUSDC", ["Test USDC", "TUSDC"])).getAddress();
  });

  it("accept an implementation of this source only", async function () {
    await checkCode(CONTRACT, implementation);
    for (const address of [other, Wallet.createRandom().address]) {
      await expect(checkCode(CONTRACT, address)).to.be.rejectedWith("is not this source's");
    }
  });

  it("accept a deployed token only with this source's Bubble addresses", async function () {
    const code = await hre.ethers.provider.getCode(implementation);
    checkBubbleAddresses(code, 1);
    const address = bubbleAddress(BUBBLE_GETTERS[0], 1).slice(2).toLowerCase();
    expect(() => checkBubbleAddresses(code.split(address).join("00".repeat(20)), 1)).to.throw("does not use this source's");
  });

  it("read a deployed version that lacks some getters", async function () {
    const state = await readState(await hre.ethers.getContractAt(CONTRACT, other));
    expect([state.symbol, state.inferredTotalSupply]).to.deep.equal(["TUSDC", "reverts"]);
    expect(unexpectedChanges(state, { ...state, inferredTotalSupply: "0" })).to.deep.equal([]);
  });

  it("tell the token's use from a change of its settings", function () {
    const before = { owner: "a", inferredTotalSupply: "1000", totalParkedUnwrap: "0", confidentialTotalSupply: "x" };
    expect(unexpectedChanges(before, { ...before, inferredTotalSupply: "1001", totalParkedUnwrap: "5" })).to.deep.equal([]);
    expect(unexpectedChanges(before, { ...before, owner: "b" })).to.deep.equal(["owner"]);
  });
});
