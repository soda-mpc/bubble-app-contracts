/** Test USDC (EIP-2612, EIP-3009) under the test confidential token, written by `deploy-tusdc.ts` with `RECORD_AS=gaslessTestToken`. */
export interface GaslessTestTokenDeployment {
  address: string;
  name: string;
  symbol: string;
  decimals: number;
  blockNumber: number;
  eip2612: boolean;
  eip3009: boolean;
  mintWithAuthorization: boolean;
}

/** ERC-7984 stack written by deploy-confidential-factory.ts. */
export interface ConfidentialFactoryDeployment {
  tokenImplementation: string;
  poolImplementation: string;
  /** The pool implementation's minimum confirmation count. */
  minNoteConfirmations: number;
  factory: string;
  blockNumber: number;
  deployedAt: string;
}

/** A token, its note pool and their forwarders, written by create-confidential-token.ts. */
export interface ConfidentialTokenDeployment {
  token: string;
  tokenForwarder: string;
  pool: string;
  poolForwarder: string;
  underlying: string;
  name: string;
  symbol: string;
  owner: string;
  pauser: string;
  /** The pool's confirmation count at creation. The owner can change it; `pool.noteConfirmations()` is the live value. */
  noteConfirmations: number;
  /** The underlying's `(address) -> bool` blacklist getter, or 0x00000000 for none. */
  underlyingDenyListSelector: string;
  contractURI: string;
  factory: string;
  blockNumber: number;
  transactionHash: string;
  /** Written by upgrade-confidential-token.ts. Without it, the token runs the factory's `tokenImplementation`. */
  implementation?: string;
  upgradeBlockNumber?: number;
  upgradeTransactionHash?: string;
}

/**
 * Everything recorded in `scripts/deployments/<network>.json`. Several scripts write sections of the same file and
 * keep the others, so any section may be missing.
 */
export type DeploymentRecord = {
  network: string;
  chainId: number;
  gaslessTestToken?: GaslessTestTokenDeployment;
  confidentialFactory?: ConfidentialFactoryDeployment;
  /** By symbol. */
  confidentialTokens?: Record<string, ConfidentialTokenDeployment>;
};
