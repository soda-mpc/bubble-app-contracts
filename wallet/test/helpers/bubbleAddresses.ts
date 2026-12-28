/**
 * Bubble core addresses read from the installed `@sodalabs/bubble-core-contracts` `BubbleAddresses.sol`, the same
 * source the contracts compile in, so the tests cannot drift from the pinned package.
 */
import fs from "fs";

export type BubbleGetter = "gcAcl" | "gcHandler" | "gcDecryptionVerifier";

export const BUBBLE_GETTERS: readonly BubbleGetter[] = ["gcAcl", "gcHandler", "gcDecryptionVerifier"];

let cachedSource: string | undefined;
/** The installed `BubbleAddresses.sol`, read once. */
export function installedSource(): string {
  cachedSource ??= fs.readFileSync(
    require.resolve("@sodalabs/bubble-core-contracts/contracts/bubble/BubbleAddresses.sol"),
    "utf8"
  );
  return cachedSource;
}

/** `CHAIN_*` constant name → chain id. `src` defaults to the installed `BubbleAddresses.sol`. */
export function bubbleChainConstants(src: string = installedSource()): Map<string, number> {
  const constants = new Map<string, number>();
  for (const m of src.matchAll(/constant\s+(CHAIN_\w+)\s*=\s*(\d+)/g)) constants.set(m[1], Number(m[2]));
  return constants;
}

/**
 * Chain id → address that `getter()` returns there. Throws if the getter, or the `UnsupportedBubbleChain` revert that
 * ends it, is missing, or if it maps no chain. `src` defaults to the installed `BubbleAddresses.sol`.
 */
export function bubbleAddresses(getter: BubbleGetter, src: string = installedSource()): Map<number, string> {
  const start = src.indexOf(`function ${getter}()`);
  if (start === -1) {
    throw new Error(`BubbleAddresses.sol: ${getter}() not found; the address lookup has changed shape`);
  }
  // End at the getter's own revert, never past the next function: a getter missing its revert must not read the
  // addresses of the one after it.
  const next = src.indexOf("function ", start + 1);
  const end = src.slice(start, next === -1 ? undefined : next).lastIndexOf("revert UnsupportedBubbleChain");
  if (end === -1) {
    throw new Error(`BubbleAddresses.sol: ${getter}() has no UnsupportedBubbleChain revert; the address lookup has changed shape`);
  }
  const constants = bubbleChainConstants(src);
  const addresses = new Map<number, string>();
  for (const m of src.slice(start, start + end).matchAll(/chainId == (CHAIN_\w+)\) return (0x[0-9a-fA-F]{40})/g)) {
    const id = constants.get(m[1]);
    if (id !== undefined) addresses.set(id, m[2]);
  }
  if (addresses.size === 0) throw new Error(`BubbleAddresses.sol: parsed no chains for ${getter}()`);
  return addresses;
}

/** The address `getter()` returns on `chainId`, or throws if the library does not support that chain. */
export function bubbleAddress(getter: BubbleGetter, chainId: number): string {
  const address = bubbleAddresses(getter).get(chainId);
  if (!address) throw new Error(`BubbleAddresses.sol: no ${getter}() address for chain ${chainId}`);
  return address;
}
