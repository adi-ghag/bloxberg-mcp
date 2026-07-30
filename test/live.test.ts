import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/index.js";

// Live integration tests against the real bloxberg endpoints.
// Off by default; run with `npm run test:live`.
const live = process.env.BLOXBERG_MCP_LIVE === "1";

describe.skipIf(!live)("live bloxberg endpoints", () => {
  async function connectedClient() {
    const server = createServer();
    const client = new Client({ name: "live-test", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    return client;
  }

  it("get_network_info reaches bloxberg L1", async () => {
    const client = await connectedClient();
    const result = await client.callTool({
      name: "get_network_info",
      arguments: { network: "l1" },
    });
    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse((result.content as { text: string }[])[0].text);
    expect(parsed.chainId).toBe(8995);
    expect(Number(parsed.latestBlock)).toBeGreaterThan(0);
  }, 30_000);

  it("get_block fetches the latest L1 block", async () => {
    const client = await connectedClient();
    const result = await client.callTool({
      name: "get_block",
      arguments: { network: "l1", block: "latest" },
    });
    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse((result.content as { text: string }[])[0].text);
    expect(parsed.hash).toMatch(/^0x/);
  }, 30_000);

  it("get_network_info reaches the L2 testnet", async () => {
    const client = await connectedClient();
    const result = await client.callTool({
      name: "get_network_info",
      arguments: { network: "l2-testnet" },
    });
    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse((result.content as { text: string }[])[0].text);
    expect(parsed.chainId).toBe(77888);
  }, 30_000);
});
