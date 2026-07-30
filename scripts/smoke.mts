// Manual smoke test against live bloxberg endpoints: npx tsx scripts/smoke.mts
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/index.js";

const server = createServer();
const client = new Client({ name: "smoke", version: "0" });
const [ct, st] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(st), client.connect(ct)]);

const read = await client.callTool({
  name: "read_contract",
  arguments: {
    network: "l2-testnet",
    address: "0x787BE38692557E4ff033bd8bE0464cE7fc8F4C41",
    signature: "name() view returns (string)",
  },
});
console.log("read_contract:", (read.content as { text: string }[])[0].text);

const txs = await client.callTool({
  name: "get_address_transactions",
  arguments: {
    network: "l1",
    address: "0x995b5A82500bc2558Fd37937e795f6468F14642c",
    pageSize: 2,
  },
});
console.log("explorer:", (txs.content as { text: string }[])[0].text.slice(0, 350));
process.exit(0);
