import { z } from "zod";
import { isAddress } from "viem";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { textResult, errorResult } from "../client.js";
import { getNetwork, type NetworkId } from "../networks.js";

const networkParam = z
  .enum(["l1", "l2-testnet"])
  .default("l1")
  .describe('Target network: "l1" (default) or "l2-testnet"');

/**
 * Query a Blockscout v1 API endpoint (`{explorer}/api?module=…&action=…`).
 * bloxberg's Blockscout instances have the v2 REST API disabled, so v1 it is.
 */
async function blockscout(
  networkId: NetworkId,
  params: Record<string, string>,
): Promise<unknown> {
  const network = getNetwork(networkId);
  const url = new URL(`${network.explorerUrl}/api`);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) {
    throw new Error(`Blockscout API returned HTTP ${response.status}`);
  }
  const body = (await response.json()) as {
    status?: string;
    message?: string;
    result?: unknown;
  };
  // Blockscout v1 signals errors via status "0"; "No transactions found" is a
  // legitimate empty result, not an error.
  if (body.status === "0" && body.message && !/no .* found/i.test(body.message)) {
    throw new Error(`Blockscout API error: ${body.message}`);
  }
  return body.result;
}

export function registerExplorerTools(server: McpServer): void {
  server.registerTool(
    "get_address_transactions",
    {
      title: "Get address transactions",
      description:
        "Transaction history of an address from the Blockscout explorer, newest first. Paginated.",
      inputSchema: {
        network: networkParam,
        address: z.string().describe("0x-prefixed address"),
        page: z.number().int().min(1).default(1).describe("Page number (1-based)"),
        pageSize: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(10)
          .describe("Transactions per page (max 100)"),
      },
    },
    async ({ network, address, page, pageSize }) => {
      try {
        if (!isAddress(address)) {
          throw new Error(`Invalid address "${address}"`);
        }
        const result = await blockscout(network, {
          module: "account",
          action: "txlist",
          address,
          sort: "desc",
          page: String(page),
          offset: String(pageSize),
        });
        return textResult({ address, page, pageSize, transactions: result ?? [] });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "get_token_info",
    {
      title: "Get token info",
      description:
        "Metadata for an ERC-20/721/1155 token contract (name, symbol, decimals, supply, type) from the Blockscout explorer.",
      inputSchema: {
        network: networkParam,
        address: z.string().describe("Token contract address"),
      },
    },
    async ({ network, address }) => {
      try {
        if (!isAddress(address)) {
          throw new Error(`Invalid address "${address}"`);
        }
        const result = await blockscout(network, {
          module: "token",
          action: "getToken",
          contractaddress: address,
        });
        return textResult(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "get_contract_source",
    {
      title: "Get verified contract source",
      description:
        "Verified source code, compiler settings, and ABI of a contract from the Blockscout explorer (empty result if the contract is not verified).",
      inputSchema: {
        network: networkParam,
        address: z.string().describe("Contract address"),
      },
    },
    async ({ network, address }) => {
      try {
        if (!isAddress(address)) {
          throw new Error(`Invalid address "${address}"`);
        }
        const result = await blockscout(network, {
          module: "contract",
          action: "getsourcecode",
          address,
        });
        return textResult(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
