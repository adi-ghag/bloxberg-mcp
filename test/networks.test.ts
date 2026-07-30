import { describe, expect, it } from "vitest";
import { getNetwork, NETWORKS } from "../src/networks.js";

describe("networks", () => {
  it("knows bloxberg L1 with chainId 8995", () => {
    const network = getNetwork("l1");
    expect(network.chain.id).toBe(8995);
    expect(network.rpcUrl).toBe("https://core.bloxberg.org");
  });

  it("knows the bloxberg 2.0 L2 testnet with chainId 77888", () => {
    const network = getNetwork("l2-testnet");
    expect(network.chain.id).toBe(77888);
    expect(network.chain.testnet).toBe(true);
  });

  it("rejects unknown networks", () => {
    expect(() => getNetwork("mainnet" as never)).toThrow(/Unknown network/);
  });

  it("exposes exactly the documented networks", () => {
    expect(Object.keys(NETWORKS).sort()).toEqual(["l1", "l2-testnet"]);
  });
});
