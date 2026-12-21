import { describe, expect, test } from "bun:test";
import { workerHostProblem } from "../src/services/worker-host.ts";

describe("one worker per chain, on its server only", () => {
  test("a public chain's worker refuses on a machine with no CLUBORA_WORKER_HOST (the Mac)", () => {
    expect(workerHostProblem({ ELYSIUM_CHAIN_ID: "46630" }, "macbook")).toContain("runs only on its server");
    expect(workerHostProblem({ ELYSIUM_CHAIN_ID: "99901", CLUBORA_WORKER_HOST: "" }, "macbook")).toContain("nothing was started");
  });
  test("it refuses on any other machine than the one named", () => {
    expect(workerHostProblem({ ELYSIUM_CHAIN_ID: "46630", CLUBORA_WORKER_HOST: "together-mule" }, "macbook")).toContain("runs only on together-mule");
  });
  test("it starts on the named server, and a local test chain needs nothing", () => {
    expect(workerHostProblem({ ELYSIUM_CHAIN_ID: "46630", CLUBORA_WORKER_HOST: "together-mule" }, "together-mule")).toBeUndefined();
    expect(workerHostProblem({ ELYSIUM_CHAIN_ID: "31337" }, "macbook")).toBeUndefined();
  });
});
