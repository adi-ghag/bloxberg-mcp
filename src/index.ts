#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerChainTools } from "./tools/chain.js";
import { registerExplorerTools } from "./tools/explorer.js";
import { registerCertificateTools } from "./tools/certificate.js";

export function createServer(): McpServer {
  const server = new McpServer({
    name: "bloxberg-mcp",
    version: "0.1.3",
  });
  registerChainTools(server);
  registerExplorerTools(server);
  registerCertificateTools(server);
  return server;
}

async function main(): Promise<void> {
  // stdout carries the JSON-RPC stream. Route console output from dependencies
  // (the cert verifier logs every verification step) to stderr so it can never
  // corrupt a protocol message.
  console.log = console.info = console.debug = console.error;
  const server = createServer();
  await server.connect(new StdioServerTransport());
  // stdio transport: the process stays alive until the client closes the pipe.
  console.error("bloxberg-mcp server running on stdio");
}

// Only start the transport when executed directly (not when imported by tests).
// npm bin stubs are symlinks and paths may contain spaces, so compare the
// resolved real path as a proper file URL rather than raw argv[1].
function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().catch((error) => {
    console.error("Fatal:", error);
    process.exit(1);
  });
}
