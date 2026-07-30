import { z } from "zod";
import {
  formatEther,
  isAddress,
  isHex,
  parseAbiItem,
  type AbiFunction,
} from "viem";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getClient, textResult, errorResult } from "../client.js";
import { getNetwork, NETWORKS } from "../networks.js";

const networkParam = z
  .enum(["l1", "l2-testnet"])
  .default("l1")
  .describe(
    'Target network: "l1" = bloxberg mainnet (chainId 8995), "l2-testnet" = bloxberg 2.0 testnet (chainId 77888). Defaults to "l1".',
  );

const addressParam = z
  .string()
  .describe("0x-prefixed 20-byte EVM address");

export function registerChainTools(server: McpServer): void {
  server.registerTool(
    "get_network_info",
    {
      title: "Get bloxberg network info",
      description:
        "Overview of a bloxberg network: chain id, latest block number, gas price, node client version, and public endpoints. Also lists all networks this server knows.",
      inputSchema: { network: networkParam },
    },
    async ({ network }) => {
      try {
        const client = getClient(network);
        const info = getNetwork(network);
        const [chainId, blockNumber, gasPrice, clientVersion] = await Promise.all([
          client.getChainId(),
          client.getBlockNumber(),
          client.getGasPrice().catch(() => null),
          client
            .request({ method: "web3_clientVersion" as never })
            .catch(() => null),
        ]);
        return textResult({
          network: info.id,
          label: info.label,
          chainId,
          latestBlock: blockNumber,
          gasPriceWei: gasPrice,
          nodeClientVersion: clientVersion,
          rpcUrl: info.rpcUrl,
          explorerUrl: info.explorerUrl,
          availableNetworks: Object.values(NETWORKS).map((n) => ({
            network: n.id,
            label: n.label,
          })),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "get_block",
    {
      title: "Get block",
      description:
        'Fetch a block by number, hash, or "latest". Returns header fields and transaction hashes (or full transactions if requested).',
      inputSchema: {
        network: networkParam,
        block: z
          .string()
          .default("latest")
          .describe('Block number (decimal), 0x-prefixed block hash, or "latest"'),
        includeTransactions: z
          .boolean()
          .default(false)
          .describe("Return full transaction objects instead of just hashes"),
      },
    },
    async ({ network, block, includeTransactions }) => {
      try {
        const client = getClient(network);
        let result;
        if (block === "latest") {
          result = await client.getBlock({ includeTransactions });
        } else if (isHex(block) && block.length === 66) {
          result = await client.getBlock({ blockHash: block, includeTransactions });
        } else if (/^\d+$/.test(block)) {
          result = await client.getBlock({
            blockNumber: BigInt(block),
            includeTransactions,
          });
        } else {
          throw new Error(
            `Invalid block "${block}" — pass a decimal number, a 0x block hash, or "latest"`,
          );
        }
        return textResult(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "get_transaction",
    {
      title: "Get transaction",
      description:
        "Fetch a transaction and its receipt by hash. The receipt includes status, gas used, and logs.",
      inputSchema: {
        network: networkParam,
        hash: z.string().describe("0x-prefixed transaction hash"),
      },
    },
    async ({ network, hash }) => {
      try {
        if (!isHex(hash) || hash.length !== 66) {
          throw new Error(`Invalid transaction hash "${hash}"`);
        }
        const client = getClient(network);
        const [transaction, receipt] = await Promise.all([
          client.getTransaction({ hash }),
          client.getTransactionReceipt({ hash }).catch(() => null),
        ]);
        return textResult({ transaction, receipt });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "get_balance",
    {
      title: "Get balance",
      description: "Native token (BERG) balance of an address, in wei and formatted.",
      inputSchema: { network: networkParam, address: addressParam },
    },
    async ({ network, address }) => {
      try {
        if (!isAddress(address)) {
          throw new Error(`Invalid address "${address}"`);
        }
        const client = getClient(network);
        const wei = await client.getBalance({ address });
        return textResult({ address, wei, berg: formatEther(wei) });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "read_contract",
    {
      title: "Read contract",
      description:
        'Call a read-only (view/pure) contract function. Pass the function as a human-readable ABI signature, e.g. "function balanceOf(address) view returns (uint256)" or "function name() view returns (string)". Arguments are passed as strings and coerced by type.',
      inputSchema: {
        network: networkParam,
        address: addressParam.describe("Contract address"),
        signature: z
          .string()
          .describe(
            'Human-readable ABI signature of the function to call, e.g. "function ownerOf(uint256) view returns (address)". The "function " prefix is optional.',
          ),
        args: z
          .array(z.string())
          .default([])
          .describe("Function arguments in order, each as a string"),
      },
    },
    async ({ network, address, signature, args }) => {
      try {
        if (!isAddress(address)) {
          throw new Error(`Invalid contract address "${address}"`);
        }
        const normalized = signature.trim().startsWith("function ")
          ? signature.trim()
          : `function ${signature.trim()}`;
        const abiItem = parseAbiItem(normalized) as AbiFunction;
        if (abiItem.type !== "function") {
          throw new Error(`Signature did not parse to a function: "${signature}"`);
        }
        const coercedArgs = abiItem.inputs.map((input, i) => {
          const raw = args[i];
          if (raw === undefined) {
            throw new Error(
              `Missing argument ${i} (${input.type}) for ${abiItem.name}`,
            );
          }
          if (/^u?int/.test(input.type)) return BigInt(raw);
          if (input.type === "bool") return raw === "true";
          return raw;
        });
        const client = getClient(network);
        const result = await client.readContract({
          address,
          abi: [abiItem],
          functionName: abiItem.name,
          args: coercedArgs,
        });
        return textResult({ function: abiItem.name, result });
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
