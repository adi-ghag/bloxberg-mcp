import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/index.js";

async function connectedClient() {
  const server = createServer();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return client;
}

function jsonRpcResponse(result: unknown) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

describe("bloxberg-mcp server", () => {
  let client: Client;

  beforeEach(async () => {
    client = await connectedClient();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("registers the full v1 toolset", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        "get_address_transactions",
        "get_balance",
        "get_block",
        "get_contract_source",
        "get_network_info",
        "get_token_info",
        "get_transaction",
        "inspect_certificate",
        "read_contract",
        "verify_certificate",
      ].sort(),
    );
  });

  it("get_balance formats wei into BERG", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        expect(body.method).toBe("eth_getBalance");
        return jsonRpcResponse("0xde0b6b3a7640000"); // 1 ether in wei
      }),
    );
    const result = await client.callTool({
      name: "get_balance",
      arguments: { address: "0x995b5A82500bc2558Fd37937e795f6468F14642c" },
    });
    const text = (result.content as { text: string }[])[0].text;
    const parsed = JSON.parse(text);
    expect(parsed.wei).toBe("1000000000000000000");
    expect(parsed.berg).toBe("1");
  });

  it("get_balance rejects an invalid address without touching the network", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const result = await client.callTool({
      name: "get_balance",
      arguments: { address: "not-an-address" },
    });
    expect(result.isError).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("get_address_transactions queries the Blockscout v1 API", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        expect(url.origin).toBe("https://blockexplorer.bloxberg.org");
        expect(url.searchParams.get("module")).toBe("account");
        expect(url.searchParams.get("action")).toBe("txlist");
        return new Response(
          JSON.stringify({
            status: "1",
            message: "OK",
            result: [{ hash: "0xabc", blockNumber: "123" }],
          }),
          { status: 200 },
        );
      }),
    );
    const result = await client.callTool({
      name: "get_address_transactions",
      arguments: { address: "0x995b5A82500bc2558Fd37937e795f6468F14642c" },
    });
    const parsed = JSON.parse((result.content as { text: string }[])[0].text);
    expect(parsed.transactions).toHaveLength(1);
    expect(parsed.transactions[0].hash).toBe("0xabc");
  });

  it("treats Blockscout 'No transactions found' as an empty result, not an error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({ status: "0", message: "No transactions found", result: [] }),
          { status: 200 },
        ),
      ),
    );
    const result = await client.callTool({
      name: "get_address_transactions",
      arguments: { address: "0x995b5A82500bc2558Fd37937e795f6468F14642c" },
    });
    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse((result.content as { text: string }[])[0].text);
    expect(parsed.transactions).toEqual([]);
  });

  it("inspect_certificate summarizes a credential without network access", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const credential = {
      "@context": ["https://www.w3.org/2018/credentials/v1"],
      id: "urn:uuid:1234",
      type: ["VerifiableCredential", "BloxbergCredential"],
      issuer: { id: "https://raw.example/issuer.json", name: "bloxberg" },
      issuanceDate: "2026-07-01T12:00:00Z",
      credentialSubject: { id: "did:example:researcher", crid: "0xdeadbeef" },
      proof: {
        type: "MerkleProof2019",
        created: "2026-07-01T12:01:00Z",
        proofPurpose: "assertionMethod",
        verificationMethod: "did:example:issuer#key-1",
      },
    };
    const result = await client.callTool({
      name: "inspect_certificate",
      arguments: { certificate: JSON.stringify(credential) },
    });
    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse((result.content as { text: string }[])[0].text);
    expect(parsed.id).toBe("urn:uuid:1234");
    expect(parsed.issuer.name).toBe("bloxberg");
    expect(parsed.proof.type).toBe("MerkleProof2019");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("inspect_certificate errors cleanly on malformed JSON", async () => {
    const result = await client.callTool({
      name: "inspect_certificate",
      arguments: { certificate: "{not json" },
    });
    expect(result.isError).toBe(true);
  });

  it("read_contract rejects a non-function signature", async () => {
    const result = await client.callTool({
      name: "read_contract",
      arguments: {
        address: "0x787BE38692557E4ff033bd8bE0464cE7fc8F4C41",
        signature: "event Transfer(address,address,uint256)",
      },
    });
    expect(result.isError).toBe(true);
  });
});
