<p align="center">
  <a href="https://www.sodalabs.xyz/erc-7984">
    <img src=".github/assets/banner-erc-7984.png" alt="Soda Labs confidential tokens: our implementation of the ERC-7984 standard" width="100%">
  </a>
</p>

<h1 align="center">Soda Labs Confidential Tokens</h1>

<p align="center">
  <strong>Smart privacy for smart contracts.</strong><br>
  ERC-7984 confidential token contracts powered by Soda Labs Bubble MPC.
</p>

<p align="center">
  <a href="https://eips.ethereum.org/EIPS/eip-7984"><img alt="ERC-7984" src="https://img.shields.io/badge/ERC--7984-confidential%20tokens-b6f542?labelColor=0b0f0c"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-b6f542?labelColor=0b0f0c"></a>
  <a href="https://docs.sodalabs.xyz/developer-guides/erc-7984-confidential-tokens"><img alt="Developer docs" src="https://img.shields.io/badge/docs-ERC--7984%20guide-b6f542?labelColor=0b0f0c"></a>
  <a href="https://www.sodalabs.xyz/api/content-asset/assets/reports/Soda-Labs-ERC-7984-Audit-Report-Public.pdf"><img alt="Security review" src="https://img.shields.io/badge/security%20review-0%20blocking%20issues-b6f542?labelColor=0b0f0c"></a>
  <a href="https://www.sodalabs.xyz"><img alt="Soda Labs website" src="https://img.shields.io/badge/sodalabs.xyz-website-b6f542?labelColor=0b0f0c"></a>
</p>

## Overview

This repository contains Soda Labs' implementation of [ERC-7984](https://eips.ethereum.org/EIPS/eip-7984), the confidential token standard. Balances and transfer amounts stay encrypted on-chain, and computation on those encrypted values is carried out by the Soda Labs Bubble MPC network, which is built on garbled circuits using standard AES.

Holders can wrap a standard ERC-20 into its confidential twin, transfer confidentially, and unwrap back to the underlying token. Privacy stays on your terms: holders can authorize disclosure of their own balances when they choose to.

The standard ERC-7984 calls with `(amount, data)` also accept an amount Bubble validated off-chain: `amount` is the returned handle and `data` is `abi.encode(bytes[])`, the evaluators' signatures, bound to the calling account and the token. A smart account such as a Safe can therefore spend confidential tokens without a Bubble key of its own, and relayed calls need no insert grant. The earlier on-chain `itUint256` input still works. The deployed tokens were upgraded to accept the off-chain form, and Ethereum cUSDT and cWBTC run the new implementation. A token newly created from a factory still needs that upgrade before it accepts off-chain inputs.

## What's in this repository

Contract development, compilation, tests and deployments live in [`wallet/`](wallet/). See [`wallet/README.md`](wallet/README.md) for setup, scripts and the dependency pinning policy.

| Path | Contents |
| --- | --- |
| [`wallet/contracts/token/ERC7984/`](wallet/contracts/token/ERC7984/) | The ERC-7984 core token (`ERC7984.sol`) and its extensions: ERC-20 wrapper, gasless transfers, encrypted inputs, observers, total-supply observer, disclosure, denylist, pause and recovery. The observers, total-supply observer and disclosure extensions exist in the library but are not enabled on Soda's deployed tokens; holders grant view access through the on-chain ACL |
| [`wallet/contracts/ConfidentialERC20Wrapper.sol`](wallet/contracts/ConfidentialERC20Wrapper.sol) | The production confidential token: an ERC-7984 wrapper around an underlying ERC-20 |
| [`wallet/contracts/ConfidentialERC20WrapperFactory.sol`](wallet/contracts/ConfidentialERC20WrapperFactory.sol) | Factory that deploys a confidential token, its note pool and their gasless forwarders |
| [`wallet/contracts/notes/ERC7984NotePool.sol`](wallet/contracts/notes/ERC7984NotePool.sol) | Note pool for confidential notes, with a gasless extension |
| [`wallet/contracts/ConfidentialNotePool.sol`](wallet/contracts/ConfidentialNotePool.sol) | The production note pool deployed alongside each confidential token |
| [`wallet/contracts/interfaces/`](wallet/contracts/interfaces/) | ERC-7984 interfaces: token, receiver, forwarder and note pool |
| [`wallet/contracts/utils/`](wallet/contracts/utils/) | Gasless forwarder (ERC-2771) and MPC decryption request handling |
| [`wallet/scripts/deployments/`](wallet/scripts/deployments/) | Recorded deployments per network |

## Live on 7 mainnets

| Network | Chain ID | Factory | Confidential tokens |
| --- | --- | --- | --- |
| Ethereum | 1 | [`0x3f5DA9d8B00CfeA0724606c55e6F664BBDE94b8E`](https://etherscan.io/address/0x3f5DA9d8B00CfeA0724606c55e6F664BBDE94b8E) | USDC, USDT, WETH, WBTC |
| Arbitrum One | 42161 | [`0x535FeF7BB95a1B8fA1a88c8813799E5c63d8605b`](https://arbiscan.io/address/0x535FeF7BB95a1B8fA1a88c8813799E5c63d8605b) | USDC, USDT, WETH, WBTC |
| Polygon PoS | 137 | [`0x8E162a7Eb0d10947dc464eF7D31a3416Df4bD361`](https://polygonscan.com/address/0x8E162a7Eb0d10947dc464eF7D31a3416Df4bD361) | USDC, USDT, WETH, WBTC |
| Avalanche C-Chain | 43114 | [`0x282340315eEbd60EeB49afa09b46b4CD81989E44`](https://snowtrace.io/address/0x282340315eEbd60EeB49afa09b46b4CD81989E44) | USDC, USDT, WETH, WBTC |
| Celo | 42220 | [`0x0eFaE04db86854eEd788A68c3e2c699a5d5F4fC7`](https://celoscan.io/address/0x0eFaE04db86854eEd788A68c3e2c699a5d5F4fC7) | USDC, USDT, WETH, WBTC, G$ |
| Robinhood Chain | 4663 | [`0x282340315eEbd60EeB49afa09b46b4CD81989E44`](https://robin.etherscan.io/address/0x282340315eEbd60EeB49afa09b46b4CD81989E44) | USDG, WETH, cbBTC |
| XDC Network | 50 | [0x282340315eEbd60EeB49afa09b46b4CD81989E44](https://xdcscan.com/address/0x282340315eEbd60EeB49afa09b46b4CD81989E44) | USDC, USDT, WETH, WXDC |

Testnets: Ethereum Sepolia (11155111) and Arbitrum Sepolia (421614).

Token and note pool addresses for every network are listed in the [developer guide](https://docs.sodalabs.xyz/developer-guides/erc-7984-confidential-tokens) and recorded in [`wallet/scripts/deployments/`](wallet/scripts/deployments/).

## Security review

The ERC-7984 token contracts went through a security review with **no blocking issues**. The review was cross-checked across four AI model reviews: Astra 6.2, Claude Fable 5.2, Claude Mythos 5.2 and Grok. The 1 Critical, 2 High and 1 Low issues found in the reviewed scope are fixed, and the fixes are live on the six mainnets checked on December 27, 2026 (Ethereum, Arbitrum One, Polygon PoS, Avalanche C-Chain, Celo and Robinhood Chain). XDC Network, deployed on December 28, 2026, uses the same token, note pool and Soda MPC network contract implementations as Avalanche C-Chain and Robinhood Chain, apart from chain-specific settings. 1 Medium, 4 Low and 6 informational items remain open; see the audit report.

[Read the security review (PDF)](https://www.sodalabs.xyz/api/content-asset/assets/reports/Soda-Labs-ERC-7984-Audit-Report-Public.pdf)

## Quick start

```bash
git clone https://github.com/soda-mpc/confidential-tokens.git
cd confidential-tokens/wallet
npm install
npm run compile
npm test
```

Requires Node 20.19 or newer. See [`wallet/README.md`](wallet/README.md) for integration tests, deployments and verification.

## Links

- [ERC-7984 on Soda Labs](https://www.sodalabs.xyz/erc-7984)
- [Developer guide: ERC-7984 confidential tokens](https://docs.sodalabs.xyz/developer-guides/erc-7984-confidential-tokens)
- [Blog: ERC-7984 on Soda](https://www.sodalabs.xyz/blog/erc-7984-on-soda)
- [Soda Labs](https://www.sodalabs.xyz)

## License

[MIT](LICENSE) © 2026 Soda Labs
