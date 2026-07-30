#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerChainTools } from "./tools/chain.js";
import { registerExplorerTools } from "./tools/explorer.js";
import { registerCertificateTools } from "./tools/certificate.js";

export function createServer(): McpServer {
  const server = new McpServer({
    name: "bloxberg-mcp",
    version: "0.1.0",
  });
  registerChainTools(server);
  registerExplorerTools(server);
  registerCertificateTools(server);
  return server;
}

async function main(): Promise<void> {
  const server = createServer();
  await server.connect(new StdioServerTransport());
  // stdio transport: the process stays alive until the client closes the pipe.
  console.error("bloxberg-mcp server running on stdio");
}

// Only start the transport when executed directly (not when imported by tests).
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error("Fatal:", error);
    process.exit(1);
  });
}
