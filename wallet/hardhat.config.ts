import {HardhatUserConfig} from "hardhat/config";
import "@nomicfoundation/hardhat-toolbox";
import "@openzeppelin/hardhat-upgrades";
import dotenv from "dotenv";

// Load environment variables
dotenv.config();

const ALCHEMY_API_KEY = process.env.ALCHEMY_API_KEY || "";

/**
 * RPC endpoint for a network. Set <NETWORK>_RPC_URL (e.g. SEPOLIA_RPC_URL) to use your own
 * endpoint; otherwise the Alchemy URL is used, which needs ALCHEMY_API_KEY.
 */
const rpcUrl = (network: string, alchemyUrl: string): string =>
    process.env[`${network.toUpperCase().replace(/-/g, "_")}_RPC_URL`] || alchemyUrl;
const ETHERSCAN_API_KEY = process.env.ETHERSCAN_API_KEY || "";

const config: HardhatUserConfig = {
    solidity: {
        version: "0.8.26",
        settings: {
            optimizer: {
                enabled: true,
                runs: 8
            },
            evmVersion: "cancun",
            viaIR: true
        }
    },
    networks: {
        hardhat: {
            gas: 30000000,
            blockGasLimit: 30000000
        },
        "sepolia-arbitrum": {
            chainId: 421614,
            url: rpcUrl("sepolia-arbitrum", `https://arb-sepolia.g.alchemy.com/v2/${ALCHEMY_API_KEY}`),
            accounts: {
                mnemonic: process.env.MNEMONIC || ""
            },
            gas: "auto",
            gasPrice: "auto",
            gasMultiplier: 1.2
        },
        "arbitrum": {
            chainId: 42161,
            url: rpcUrl("arbitrum", `https://arb-mainnet.g.alchemy.com/v2/${ALCHEMY_API_KEY}`),
            accounts: {
                mnemonic: process.env.MNEMONIC || ""
            },
            gas: "auto",
            gasPrice: "auto",
            gasMultiplier: 1.2
        },
        "celo": {
            chainId: 42220,
            url: rpcUrl("celo", `https://celo-mainnet.g.alchemy.com/v2/${ALCHEMY_API_KEY}`),
            accounts: {
                mnemonic: process.env.MNEMONIC || ""
            },
            gas: "auto",
            gasPrice: "auto",
            gasMultiplier: 1.2
        },
        "avalanche": {
            chainId: 43114,
            url: rpcUrl("avalanche", `https://avax-mainnet.g.alchemy.com/v2/${ALCHEMY_API_KEY}`),
            accounts: {
                mnemonic: process.env.MNEMONIC || ""
            },
            gas: "auto",
            gasPrice: "auto",
            gasMultiplier: 1.2
        },
        "polygon": {
            chainId: 137,
            url: rpcUrl("polygon", `https://polygon-mainnet.g.alchemy.com/v2/${ALCHEMY_API_KEY}`),
            accounts: {
                mnemonic: process.env.MNEMONIC || ""
            },
            gas: "auto",
            gasPrice: "auto",
            gasMultiplier: 1.2
        },
        "ethereum": {
            chainId: 1,
            url: rpcUrl("ethereum", `https://eth-mainnet.g.alchemy.com/v2/${ALCHEMY_API_KEY}`),
            accounts: {
                mnemonic: process.env.MNEMONIC || ""
            },
            gas: "auto",
            gasPrice: "auto",
            gasMultiplier: 1.2
        },
        "robinhood": {
            chainId: 4663,
            url: rpcUrl("robinhood", `https://robinhood-mainnet.g.alchemy.com/v2/${ALCHEMY_API_KEY}`),
            accounts: {
                mnemonic: process.env.MNEMONIC || ""
            },
            gas: "auto",
            gasPrice: "auto",
            gasMultiplier: 1.2
        },
        "sepolia": {
            chainId: 11155111,
            url: rpcUrl("sepolia", `https://eth-sepolia.g.alchemy.com/v2/${ALCHEMY_API_KEY}`),
            accounts: {
                mnemonic: process.env.MNEMONIC || ""
            },
            gas: "auto",
            gasPrice: "auto",
            gasMultiplier: 1.2
        },
    },
    etherscan: {
        apiKey: ETHERSCAN_API_KEY,
        // hardhat-verify has no built-in Celo entry. Because apiKey is a single string, it uses the Etherscan v2 API
        // (https://api.etherscan.io/v2/api, chainid 42220) and never calls the apiURL below. Keep apiKey a string:
        // a per-network object would fall back to Celoscan's deprecated v1 API.
        customChains: [
            // Robinhood Chain is on the Etherscan v2 API (robin.etherscan.io). The upgrades plugin's proxy
            // verification needs getLogs, which the API's free plan does not offer there: verify an ERC1967Proxy
            // through the API's verifysourcecode with the standard JSON input.
            {
                network: "robinhood",
                chainId: 4663,
                urls: {
                    apiURL: "https://api.etherscan.io/v2/api",
                    browserURL: "https://robin.etherscan.io"
                }
            },
            {
                network: "celo",
                chainId: 42220,
                urls: {
                    apiURL: "https://api.celoscan.io/api",
                    browserURL: "https://celoscan.io"
                }
            }
        ]
    }, sourcify: {
        enabled: false,
    }
};

export default config;
