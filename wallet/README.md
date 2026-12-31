# Bubble wallet contracts

Hardhat project for the ERC-7984 confidential tokens on Bubble (MPC): the confidential ERC-20 wrapper
(`ConfidentialERC20Wrapper`), its note pool (`ConfidentialNotePool`), their gasless forwarders and the factory that
deploys them (`ConfidentialERC20WrapperFactory`). Both contracts are UUPS proxies.

## Package manager

This project uses **npm** only (`package-lock.json`). Do not add `yarn.lock`; use `npm install` / `npm ci` in CI.

## Requirements

**Node 20.19 or newer.** Two things set that floor: `@nomicfoundation/edr`, a direct dependency of
Hardhat, declares `>= 20`; and `node-fetch` v3 is ESM-only while this project compiles to CommonJS,
so it is loaded through `require(ESM)`, which landed in 20.19.

`engine-strict=true` in `.npmrc` makes `npm install` refuse a lower version rather than warn. Note
that `npm run` does not check `engines` at all, so a script started on an unsupported Node will
still run — the check happens at install time.

## Setup

```bash
cd wallet
npm install
npm run compile
npm test
```

`npm test` runs the unit tests against the local Hardhat network. The integration suites are
skipped there, because they need Bubble host contracts on the connected chain and a funded
account — the local network has no Bubble deployment.

## Running the integration tests

They need two things:

- `MNEMONIC` — a funded account on the target chain, in `.env`
- a chain with a Bubble deployment: Ethereum (`1`), Polygon (`137`), Arbitrum (`42161`),
  Sepolia (`11155111`), Arbitrum Sepolia (`421614`), Celo (`42220`), Avalanche (`43114`),
  Robinhood Chain (`4663`), XDC Network (`50`)

```bash
MNEMONIC="..." npm run test:erc7984:arbitrum-sepolia
```

The note-pool suites also need off-chain note burns, which the Arbitrum Sepolia testnet runs.

The Bubble addresses come from the installed `BubbleAddresses.sol`. On the local network the integration suites skip;
on a public network they need `MNEMONIC` and fail without it.

## RPC endpoints

Public networks default to Alchemy and need `ALCHEMY_API_KEY`. To use a different endpoint, set
`<NETWORK>_RPC_URL`, where `<NETWORK>` is the Hardhat network name uppercased with hyphens as
underscores — `SEPOLIA_RPC_URL`, `SEPOLIA_ARBITRUM_RPC_URL`, `ARBITRUM_RPC_URL`,
`POLYGON_RPC_URL`, `ETHEREUM_RPC_URL`, `CELO_RPC_URL`, `AVALANCHE_RPC_URL`,
`ROBINHOOD_RPC_URL`, `XDC_RPC_URL`. That takes precedence, so no Alchemy account is needed. For XDC Network, its
public endpoint `https://rpc.xinfin.network` works.

## Dependency pinning

Packages that affect **compiled bytecode**, **storage layout**, **compiler output**, or the **upgrade toolchain** are **exact-pinned** (no `^` in `package.json`). Everything else uses caret ranges so dev/test tooling can receive patch updates.

| Package | Version | Why pinned |
| --- | --- | --- |
| `@openzeppelin/contracts` | 5.4.0 | Imported Solidity libraries; bytecode and proxy helpers |
| `@openzeppelin/contracts-upgradeable` | 5.4.0 | Upgradeable bases (`UUPSUpgradeable`, `Ownable2Step`, …) |
| `@openzeppelin/hardhat-upgrades` | 3.9.1 | Upgrade-safety validation in `npm run test:layout` |
| `@openzeppelin/upgrades-core` | 1.44.2 | Storage-layout extraction and comparison in `npm run test:layout` |
| `solc` | 0.8.26 | Must match `hardhat.config.ts` `solidity.version` and contract `pragma solidity ^0.8.26` |
| `hardhat` | 2.27.1 | Compile/deploy/test runner |
| `soda-bubble-sdk` | 0.0.11 | MPC/crypto integration used in tests (needs `ethereumjs-util` at runtime, which it does not declare) |
| `@sodalabs/bubble-core-contracts` | 0.2.0 | Shared on-chain primitives, including inputs validated off-chain (`verifyInputForAccount`), the transient insert grant and the note API (`verifyNote`, `oprfMint`, `releaseBlock`, `permit` with confirmations), with the addresses of every supported Bubble chain |

The Bubble addresses are compiled into the bytecode, so upgrade a proxy only to an implementation built with the same addresses.

When bumping any pinned package, re-run `npm install`, `npm run compile`, and the full test suite. `npm run test:layout` checks the ERC-7201 namespace constants, runs OpenZeppelin's upgrade-safety validation on `ConfidentialERC20Wrapper` and `ConfidentialNotePool`, and compares their storage layout, including the members of every struct, with the snapshots in `test/fixtures/`. Any layout change fails it. Regenerate the snapshots with `UPDATE_LAYOUT_SNAPSHOT=1 npm run test:layout` in two cases only: after an append, once a run without the variable fails on the "Storage layout changed" assertion alone, or for a change that no live proxy will be upgraded across. A run with the variable set overwrites the snapshots before comparing, so it passes for any change.

`@openzeppelin/hardhat-upgrades` 3.x is the OpenZeppelin Contracts **v5** upgrades plugin line; it validates upgrades against the pinned `@openzeppelin/contracts*` versions in this project, not a separate OZ peer dependency.

## Inputs validated off-chain

The ERC-7984 overloads that take `(bytes32 amount, bytes data)` accept two input forms. The token tells them apart with `keccak256(data) == amount`. Both are handled by `_validateEncryptedInput` in [`contracts/token/ERC7984/ERC7984.sol`](contracts/token/ERC7984/ERC7984.sol), whose NatSpec describes them.

| Form | `amount` | `data` | Check |
| --- | --- | --- | --- |
| On-chain | `keccak256(data)` | `abi.encode(itUint256)` | By default, the `itUint256` owner must be the calling account (`_msgSender()`) |
| Validated off-chain | The handle Bubble returned | `abi.encode(bytes[])`, the evaluators' signatures | The handle must be a 256-bit value, and the signatures must bind it to the calling account (`_msgSender()`) and to this token |

To prepare an off-chain input, a user encrypts the amount under their own AES key and signs a `ValidateCiphertext` request that names the `account` that will call the token and the `app`, which is the token. Bubble returns the handle and the signatures. The caller needs no Bubble key of its own, so it can be a smart account such as a Safe: an owner prepares the input for the Safe address, and the Safe spends it through its normal approved transaction, whoever submits it. A call relayed through the token's forwarder verifies the input for the signer the forwarder authenticated, with no insert grant.

A contract that takes inputs from its own callers must not pass on the handle and signatures it received. Its user validates the input with that contract as `app`. The contract verifies the input itself with `MpcCore.verifyInput`, permits the handle to the token, and calls the overload without `data`. Nothing records a verified input, so the same handle and signatures verify again in a later call by the same account.

The deployed tokens were upgraded to accept the off-chain form, and Ethereum cUSDT and cWBTC run the new implementation. The factories still deploy their original token implementation, so a token newly created from a factory needs the upgrade before it accepts off-chain inputs.

## Common scripts

| Script | Purpose |
| --- | --- |
| `npm run compile` | Compile contracts |
| `npm test` | Run Hardhat tests |
| `npm run test:layout` | Storage-layout and upgrade-safety check of the deployable ERC-7984 contracts |
| `npm run test:upgrade` | Upgrades the deployed Sepolia cTUSDC to this source on a local fork, then spends on it from a 2-of-2 Safe and a gasless holder. Sends nothing to the live chain |
| `npm run test:offchain-input:arbitrum-sepolia` | A real 2-of-2 Safe and gasless holders spending amounts validated off-chain, on Arbitrum Sepolia |
| `npm run test:erc7984:arbitrum-sepolia` | ERC-7984 core, observers, MPC decryption requests, ERC-20 wrapper, wrapper denylist, wrapper recovery, disclosure, wrapper pause, note pool, gasless note pool, gasless token, gasless extensions, wrap-with-permit and deployable token factory suites on Arbitrum Sepolia |
| `MIN_NOTE_CONFIRMATIONS=<n> npm run deploy:confidential-factory:arbitrum-sepolia` | Deploy the `ConfidentialERC20Wrapper` and `ConfidentialNotePool` implementations and `ConfidentialERC20WrapperFactory` |
| `npm run create:confidential-token:arbitrum-sepolia` | Create a token, its note pool and their forwarders through the factory (settings in the script's header) |
| `MIN_NOTE_CONFIRMATIONS=5 npm run deploy:confidential-factory:sepolia` | The same deployment on Ethereum Sepolia |
| `NOTE_CONFIRMATIONS=10 npm run create:confidential-token:sepolia` | Create a token on Ethereum Sepolia (settings in the script's header) |
| `MIN_NOTE_CONFIRMATIONS=20 npm run deploy:confidential-factory:arbitrum` | The same deployment on Arbitrum One (confirmations count L2 blocks, about 0.25 s each) |
| `NOTE_CONFIRMATIONS=20 npm run create:confidential-token:arbitrum` | Create a token on Arbitrum One (settings in the script's header) |
| `MIN_NOTE_CONFIRMATIONS=5 npm run deploy:confidential-factory:celo` | The same deployment on Celo mainnet (1 s blocks) |
| `NOTE_CONFIRMATIONS=10 npm run create:confidential-token:celo` | Create a token on Celo mainnet (settings in the script's header) |
| `MIN_NOTE_CONFIRMATIONS=3 npm run deploy:confidential-factory:avalanche` | The same deployment on Avalanche C-Chain (single-slot finality) |
| `NOTE_CONFIRMATIONS=5 npm run create:confidential-token:avalanche` | Create a token on Avalanche C-Chain (settings in the script's header) |
| `MIN_NOTE_CONFIRMATIONS=10 npm run deploy:confidential-factory:polygon` | The same deployment on Polygon PoS (1.5 s blocks, milestone finality) |
| `NOTE_CONFIRMATIONS=16 npm run create:confidential-token:polygon` | Create a token on Polygon PoS (settings in the script's header) |
| `MIN_NOTE_CONFIRMATIONS=4 npm run deploy:confidential-factory:ethereum` | The same deployment on Ethereum mainnet (12 s slots) |
| `NOTE_CONFIRMATIONS=4 npm run create:confidential-token:ethereum` | Create a token on Ethereum mainnet (settings in the script's header) |
| `MIN_NOTE_CONFIRMATIONS=50 npm run deploy:confidential-factory:robinhood` | The same deployment on Robinhood Chain (an Arbitrum Orbit chain; confirmations count L2 blocks, about 0.1 s each) |
| `NOTE_CONFIRMATIONS=50 npm run create:confidential-token:robinhood` | Create a token on Robinhood Chain (settings in the script's header) |
| `MIN_NOTE_CONFIRMATIONS=3 npm run deploy:confidential-factory:xdc` | The same deployment on XDC Network (about 3 s blocks; finality usually 2 blocks behind, 3 at times) |
| `NOTE_CONFIRMATIONS=5 npm run create:confidential-token:xdc` | Create a token on XDC Network (settings in the script's header) |

A note is released to its owner `NOTE_CONFIRMATIONS` blocks after its mint. The pool owner can change the count
for new notes with `setNoteConfirmations`; `MIN_NOTE_CONFIRMATIONS` is fixed in the pool implementation.

The underlying of a confidential token must be an ERC-20 whose transfers move exactly the requested amount and whose
balances do not rebase.

`scripts/deploy-tusdc.ts` deploys the test USDC (`RECORD_AS=gaslessTestToken` records it). Deployments are recorded in
`scripts/deployments/<network>.json`.

The deploy scripts do not verify source. Verify on the explorer by hand with
`npx hardhat verify --network <network> <address> [constructor args]`: the implementations and the factory first, then
the ERC-1967 proxies. On Robinhood Chain, verify the proxies as described in `hardhat.config.ts`.
