/**
 * Storage layout checks for the UUPS contracts the factory deploys behind proxies: ConfidentialERC20Wrapper and
 * ConfidentialNotePool. Static: compiler output only, no MPC, no network.
 *
 *   1. The OpenZeppelin upgrades plugin accepts each implementation.
 *   2. Every `@custom:storage-location erc7201:<id>` slot constant matches the ERC-7201 formula for its id.
 *   3. Each current layout is an upgrade-compatible, unchanged copy of its committed snapshot, struct members
 *      included (so a member appended to a struct stored as a mapping value is caught too).
 *   4. Negative controls: the comparator rejects reordered, retyped and removed fields and accepts appends.
 *
 * A deliberate layout change (append-only) must update the snapshots in the same change. Run without the variable
 * first; regenerate only when the "Storage layout changed" assertion is the only failure, because a run with the
 * variable set overwrites the snapshots before comparing and so passes for any change:
 *   UPDATE_LAYOUT_SNAPSHOT=1 npm run test:layout
 *
 * Run: npm run test:layout
 */
import { expect } from "chai";
import fs from "fs";
import path from "path";
import hre from "hardhat";
import {
  getStorageLayout,
  getStorageUpgradeReport,
  getVersion,
  StorageLayout,
  withValidationDefaults,
} from "@openzeppelin/upgrades-core";
// Not a public API of @openzeppelin/hardhat-upgrades; both packages are pinned in package.json.
import { readValidations } from "@openzeppelin/hardhat-upgrades/dist/utils/validations";

const CONTRACTS = ["ConfidentialERC20Wrapper", "ConfidentialNotePool"] as const;
/** Constructor arguments the implementations take (the pool's immutable minimum confirmation count). */
const CONSTRUCTOR_ARGS: Record<(typeof CONTRACTS)[number], unknown[]> = {
  ConfidentialERC20Wrapper: [],
  ConfidentialNotePool: [5],
};
const CONTRACTS_DIR = path.join(__dirname, "../contracts");
const snapshotPath = (name: string) => path.join(__dirname, `fixtures/${name}.storage-layout.json`);

function erc7201Slot(id: string): bigint {
  const { ethers } = hre;
  const inner = BigInt(ethers.keccak256(ethers.toUtf8Bytes(id))) - 1n;
  const outer = BigInt(ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["uint256"], [inner])));
  return outer & ~0xffn;
}

function solidityFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "tests" ? [] : solidityFiles(full);
    return e.name.endsWith(".sol") ? [full] : [];
  });
}

/**
 * label@slot:offset type, for every linear variable, every namespaced field and every member of every struct in the
 * layout. Struct members are listed because the plugin lets a struct stored as a mapping value grow, and the
 * mapping's own label does not change when it does: without them such an append would leave the snapshot stale.
 * Types are compared by their readable label: the type ids embed AST ids, which change between compilations.
 */
function fieldList(layout: StorageLayout): string[] {
  const entry = (f: { label: string; slot?: string; offset?: number; type: string }) =>
    `${f.label}@${f.slot}:${f.offset} ${(layout.types as any)[f.type]?.label ?? f.type}`;
  const linear = layout.storage.map((f) => `storage ${entry(f)}`);
  const namespaced = Object.entries(layout.namespaces ?? {}).flatMap(([id, fields]) =>
    fields.map((f) => `${id} ${entry(f)}`)
  );
  const members = Object.values(layout.types as Record<string, any>).flatMap((t) =>
    (t.members ?? []).map((m: any) => `${t.label} ${typeof m === "string" ? m : entry(m)}`)
  );
  return [...linear, ...namespaced, ...members].sort();
}

describe("Storage layout of the UUPS contracts", function () {
  const current: Record<string, StorageLayout> = {};

  before(async function () {
    await hre.run("compile", { quiet: true });
    const validations = await readValidations(hre);
    for (const name of CONTRACTS) {
      const artifact = await hre.artifacts.readArtifact(name);
      current[name] = getStorageLayout(validations, getVersion(artifact.bytecode, artifact.deployedBytecode));
      if (process.env.UPDATE_LAYOUT_SNAPSHOT) {
        fs.mkdirSync(path.dirname(snapshotPath(name)), { recursive: true });
        fs.writeFileSync(snapshotPath(name), JSON.stringify(current[name], null, 2) + "\n");
      }
    }
  });

  it("every ERC-7201 slot constant matches its annotated namespace", function () {
    let checked = 0;
    for (const file of solidityFiles(CONTRACTS_DIR)) {
      const source = fs.readFileSync(file, "utf8");
      const ids = [...source.matchAll(/@custom:storage-location erc7201:([\w.]+)/g)].map((m) => m[1]);
      const constants = [...source.matchAll(/_STORAGE_LOCATION\s*=\s*(0x[0-9a-fA-F]{64})/g)].map((m) => BigInt(m[1]));
      expect(constants.length, `${path.basename(file)}: one slot constant per namespace`).to.equal(ids.length);
      ids.forEach((id, i) => expect(constants[i], `${path.basename(file)}: ${id}`).to.equal(erc7201Slot(id)));
      checked += ids.length;
    }
    expect(checked).to.be.greaterThan(0);
  });

  for (const name of CONTRACTS) {
    describe(name, function () {
      it("passes the upgrades plugin validation", async function () {
        const factory = await hre.ethers.getContractFactory(name);
        // The plugin reads constructorArgs at runtime (it encodes them to hash the bytecode) although its
        // ValidateImplementationOptions type leaves them out; without them the pool's constructor fails to encode.
        const opts = { kind: "uups" as const, constructorArgs: CONSTRUCTOR_ARGS[name] };
        await hre.upgrades.validateImplementation(factory, opts);
      });

      it("matches the committed snapshot", function () {
        const snapshot: StorageLayout = JSON.parse(fs.readFileSync(snapshotPath(name), "utf8"));
        const report = getStorageUpgradeReport(snapshot, current[name], withValidationDefaults({}));
        expect(report.ok, `Storage layout is not upgrade-safe against the snapshot:\n${report.explain()}`).to.equal(true);
        expect(
          fieldList(current[name]),
          "Storage layout changed. If the change is a deliberate append, run UPDATE_LAYOUT_SNAPSHOT=1 npm run test:layout"
        ).to.deep.equal(fieldList(snapshot));
        expect(Object.keys(current[name].namespaces ?? {}), "no ERC-7201 namespace seen by the plugin").to.not.be.empty;
      });
    });
  }

  describe("comparator controls", function () {
    const opts = withValidationDefaults({});
    // The wrapper's widest namespace, so every control has at least two fields to work with.
    const target = () => {
      const layout = current.ConfidentialERC20Wrapper;
      const [ns] = Object.entries(layout.namespaces ?? {}).sort((a, b) => b[1].length - a[1].length)[0];
      return { layout, ns };
    };
    const clone = (layout: StorageLayout): any => JSON.parse(JSON.stringify(layout));
    const ok = (base: StorageLayout, updated: StorageLayout) => getStorageUpgradeReport(base, updated, opts).ok;

    it("accepts an appended field", function () {
      const { layout, ns } = target();
      const updated = clone(layout);
      const fields = updated.namespaces[ns];
      const last = fields[fields.length - 1];
      fields.push({ ...last, label: "appendedField", slot: String(Number(last.slot) + 1), offset: 0, type: "t_uint256" });
      updated.types["t_uint256"] ??= { label: "uint256", numberOfBytes: "32" };
      expect(ok(layout, updated)).to.equal(true);
    });

    it("rejects reordered fields", function () {
      const { layout, ns } = target();
      const updated = clone(layout);
      const [first, second] = updated.namespaces[ns];
      [first.label, second.label] = [second.label, first.label];
      expect(ok(layout, updated)).to.equal(false);
    });

    it("rejects a retyped field", function () {
      const { layout, ns } = target();
      const updated = clone(layout);
      const field = updated.namespaces[ns][0];
      field.type = updated.types[field.type]?.label === "address" ? "t_bool" : "t_address";
      updated.types["t_address"] ??= { label: "address", numberOfBytes: "20" };
      updated.types["t_bool"] ??= { label: "bool", numberOfBytes: "1" };
      expect(ok(layout, updated)).to.equal(false);
    });

    it("an appended mapping-value struct member changes the field list", function () {
      const layout = current.ConfidentialERC20Wrapper;
      const updated = clone(layout);
      const [, struct] = Object.entries(updated.types).find(([, t]: [string, any]) =>
        t.label.endsWith(".ParkedUnwrap")
      ) as [string, any];
      const last = struct.members[struct.members.length - 1];
      struct.members.push({ label: "appended", type: "t_uint256", offset: 0, slot: String(Number(last.slot) + 1) });
      updated.types["t_uint256"] ??= { label: "uint256", numberOfBytes: "32" };
      expect(ok(layout, updated), "the plugin accepts the append").to.equal(true);
      expect(fieldList(updated)).to.not.deep.equal(fieldList(layout));
    });

    it("rejects a removed field", function () {
      const { layout, ns } = target();
      const updated = clone(layout);
      updated.namespaces[ns] = updated.namespaces[ns].slice(1);
      expect(ok(layout, updated)).to.equal(false);
    });
  });
});
