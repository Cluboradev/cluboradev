import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { addressTable, withTable } from "../scripts/address-table.ts";

// docs/TESTNET.md is private (publish-exclude.txt): the public copy skips its check
const PRIVATE = existsSync("docs/TESTNET.md");
const record = JSON.parse(readFileSync("contracts/deployments/46630.json", "utf8"));

describe.skipIf(!PRIVATE)("docs/TESTNET.md contract table (N-114)", () => {
  test("lists every contract in the 46630 record, with explorer links, and is in step with it", () => {
    const doc = readFileSync("docs/TESTNET.md", "utf8");
    expect(withTable(doc, 46630, addressTable(46630, record))).toBe(doc);
    for (const a of Object.values(record.contracts) as string[]) expect(doc).toContain(`/address/${a})`);
  });
});

describe("the public README's contract table", () => {
  // README.public.md in the private repo is exported as README.md (scripts/publish.ts)
  const readme = readFileSync(existsSync("README.public.md") ? "README.public.md" : "README.md", "utf8");
  test("links every contract in the 46630 record to Sourcify", () => {
    for (const a of Object.values(record.contracts) as string[]) expect(readme).toContain(`https://repo.sourcify.dev/46630/${a})`);
  });
  test("never names the test chain", () => {
    expect(readme.toLowerCase()).not.toContain("robinhood");
  });
});
