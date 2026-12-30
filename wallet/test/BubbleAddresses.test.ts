/**
 * The `BubbleAddresses.sol` parser the test helpers rely on, and the per-chain proxy default. Local, no network.
 *
 * Run: npx hardhat test test/BubbleAddresses.test.ts
 */
import { expect } from "chai";

import {
  BUBBLE_GETTERS,
  bubbleAddress,
  bubbleAddresses,
  bubbleChainConstants,
  installedSource,
} from "./helpers/bubbleAddresses";
import {
  DEFAULT_PROXY_URL,
  MAINNET_CHAIN_IDS,
  MAINNET_PROXY_URL,
  TESTNET_PROXY_CHAIN_IDS,
  defaultProxyUrl,
} from "./helpers/bubbleCryptoTransport";

const INSTALLED_TABLE = installedSource();

describe("BubbleAddresses.sol parser", function () {
  it("every getter maps every CHAIN_* constant", function () {
    const ids = [...bubbleChainConstants().values()].sort();
    for (const getter of BUBBLE_GETTERS) {
      expect([...bubbleAddresses(getter).keys()].sort(), getter).to.deep.equal(ids);
    }
  });

  it("the three getters share their chains but not their addresses", function () {
    const [acl, handler, verifier] = BUBBLE_GETTERS.map((g) => bubbleAddresses(g));
    for (const [id, a] of acl) {
      expect(new Set([a, handler.get(id), verifier.get(id)]).size, `chain ${id}`).to.equal(3);
    }
  });

  it("an unsupported chain throws", function () {
    expect(() => bubbleAddress("gcAcl", 31337)).to.throw(/no gcAcl\(\) address for chain 31337/);
  });

  it("a getter without its UnsupportedBubbleChain revert throws instead of reading the next getter", function () {
    const broken = INSTALLED_TABLE.replace("revert UnsupportedBubbleChain", "revert Other");
    expect(() => bubbleAddresses("gcAcl", broken)).to.throw(/no UnsupportedBubbleChain revert/);
  });
});

describe("defaultProxyUrl", function () {
  it("lists no chain as both mainnet and testnet", function () {
    for (const id of MAINNET_CHAIN_IDS) {
      expect(TESTNET_PROXY_CHAIN_IDS.has(id), `chain ${id}`).to.equal(false);
    }
  });

  it("lists every public chain of BubbleAddresses.sol", function () {
    for (const [name, id] of bubbleChainConstants()) {
      if (name === "CHAIN_PRIVATE_ETHEREUM") continue;
      expect(MAINNET_CHAIN_IDS.has(id) || TESTNET_PROXY_CHAIN_IDS.has(id), name).to.equal(true);
    }
  });

  it("uses the mainnet proxy only on Bubble mainnets", function () {
    for (const id of MAINNET_CHAIN_IDS) expect(defaultProxyUrl(id), `${id}`).to.equal(MAINNET_PROXY_URL);
    for (const id of [11155111, 421614, 31337, 0]) expect(defaultProxyUrl(id), `${id}`).to.equal(DEFAULT_PROXY_URL);
  });
});
