import { createPublicClient, http, type PublicClient } from "viem";
import { getNetwork, type NetworkId } from "./networks.js";

const clients = new Map<NetworkId, PublicClient>();

export function getClient(networkId: NetworkId): PublicClient {
  let client = clients.get(networkId);
  if (!client) {
    const network = getNetwork(networkId);
    client = createPublicClient({
      chain: network.chain,
      transport: http(network.rpcUrl, { timeout: 15_000 }),
    });
    clients.set(networkId, client);
  }
  return client;
}

/** JSON.stringify that survives viem's bigint values. */
export function toJson(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, v) => (typeof v === "bigint" ? v.toString() : v),
    2,
  );
}

export function textResult(value: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: typeof value === "string" ? value : toJson(value),
      },
    ],
  };
}

export function errorResult(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: "text" as const, text: `Error: ${message}` }],
    isError: true,
  };
}
