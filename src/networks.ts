import { defineChain, type Chain } from "viem";

export type NetworkId = "l1" | "l2-testnet";

export interface BloxbergNetwork {
  id: NetworkId;
  label: string;
  chain: Chain;
  rpcUrl: string;
  /** Blockscout instance base URL (v1 API served at `${explorerUrl}/api`). */
  explorerUrl: string;
}

export const bloxbergL1 = defineChain({
  id: 8995,
  name: "bloxberg",
  nativeCurrency: { name: "bergs", symbol: "BERG", decimals: 18 },
  rpcUrls: { default: { http: ["https://core.bloxberg.org"] } },
  blockExplorers: {
    default: { name: "bloxberg Blockscout", url: "https://blockexplorer.bloxberg.org" },
  },
});

export const bloxbergL2Testnet = defineChain({
  id: 77888,
  name: "bloxberg 2.0 Testnet",
  nativeCurrency: { name: "bergs", symbol: "BERG", decimals: 18 },
  rpcUrls: { default: { http: ["https://explorer.l2.bloxberg.org/rpc"] } },
  blockExplorers: {
    default: { name: "bloxberg L2 Blockscout", url: "https://explorer.l2.bloxberg.org" },
  },
  testnet: true,
});

export const NETWORKS: Record<NetworkId, BloxbergNetwork> = {
  l1: {
    id: "l1",
    label: "bloxberg mainnet (Proof-of-Authority L1, chainId 8995)",
    chain: bloxbergL1,
    rpcUrl: "https://core.bloxberg.org",
    explorerUrl: "https://blockexplorer.bloxberg.org",
  },
  "l2-testnet": {
    id: "l2-testnet",
    label: "bloxberg 2.0 testnet (Arbitrum AnyTrust L2, chainId 77888)",
    chain: bloxbergL2Testnet,
    rpcUrl: "https://explorer.l2.bloxberg.org/rpc",
    explorerUrl: "https://explorer.l2.bloxberg.org",
  },
};

export function getNetwork(id: NetworkId): BloxbergNetwork {
  const network = NETWORKS[id];
  if (!network) {
    throw new Error(
      `Unknown network "${id}". Valid networks: ${Object.keys(NETWORKS).join(", ")}`,
    );
  }
  return network;
}
