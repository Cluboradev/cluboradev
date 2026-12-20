import { describe, expect, test } from "bun:test";
import { clientNet, createApp, defaultClientKey, RateLimiter, proxiedClientKey } from "../src/api/app.ts";
import { MemoryKV } from "../src/infra/kv.ts";
import { ScaleSchedule } from "../src/price/price-map.ts";

/** audit 2026-12-11 L-11 (N-111): order building calls the RPC, so it is rate limited per client */
describe("order rate limit", () => {
  const make = (perMinute: number) =>
    createApp({
      data: {} as never,
      kv: new MemoryKV(),
      scales: new ScaleSchedule(() => []),
      geoBlocked: [],
      orderEnv: { isMainnet: false, hcAssetIndex: () => undefined, elysium: { chainId: 99801 } },
      orderLimit: { perMinute, clientKey: (req) => req.headers.get("x-test-client") ?? "?" },
    }).app;
  const order = (app: ReturnType<typeof make>, who: string) =>
    app.request("/v1/orders", { method: "POST", headers: { "x-test-client": who }, body: JSON.stringify({ tier: 2, action: "close", user: "0x0000000000000000000000000000000000000abc", posId: "1" }) });

  test("N per minute per client, then 429 with Retry-After; other clients unaffected", async () => {
    const app = make(3);
    for (let i = 0; i < 3; i++) expect((await order(app, "a")).status).toBe(400); // allowed (refused for other reasons)
    const r = await order(app, "a");
    expect(r.status).toBe(429);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(((await r.json()) as { error: string; notAffiliated: string }).notAffiliated).toBeTruthy();
    expect((await order(app, "b")).status).toBe(400);
  });

  test("the tRPC orders.build procedure counts against the same limit", async () => {
    const app = make(1);
    expect((await order(app, "c")).status).toBe(400);
    const t = await app.request("/trpc/orders.build", { method: "POST", headers: { "x-test-client": "c", "content-type": "application/json" }, body: "{}" });
    expect(t.status).toBe(429);
  });

  test("behind a proxy the key is the address the proxy appended, not one the client sent", () => {
    const r = (xff?: string) => new Request("http://x/v1/orders", { headers: xff ? { "x-forwarded-for": xff } : {} });
    expect(proxiedClientKey(r("1.2.3.4"), undefined)).toBe("1.2.3.4");
    expect(proxiedClientKey(r("9.9.9.9, 1.2.3.4"), undefined)).toBe("1.2.3.4"); // a forged first entry is ignored
    expect(proxiedClientKey(r("8.8.8.8, 1.2.3.4"), undefined)).toBe(proxiedClientKey(r("7.7.7.7, 1.2.3.4"), undefined));
    expect(proxiedClientKey(r(), undefined)).toBe("local");
  });
  test("a tRPC batch of orders.build calls takes one token per call (independent check of 4fb55ad)", async () => {
    const app = make(3);
    const batch = (k: number) => app.request(`/trpc/${Array(k).fill("orders.build").join(",")}?batch=1`, { method: "POST", headers: { "x-test-client": "d", "content-type": "application/json" }, body: JSON.stringify(Object.fromEntries(Array.from({ length: k }, (_, i) => [i, {}]))) });
    expect((await batch(25)).status).toBe(429); // more than the limit in one request: refused whole
    expect((await batch(2)).status).not.toBe(429);
    expect((await batch(2)).status).toBe(429); // 2 + 2 > 3
    expect((await order(app, "d")).status).toBe(400); // the third token is still there
  });
  test("the window slides: allowed again a minute later", () => {
    const l = new RateLimiter(2, 60_000);
    expect([l.take("x", 0), l.take("x", 1), l.take("x", 2)]).toEqual([0, 0, 60_000 - 2]);
    expect(l.take("x", 60_001)).toBe(0);
  });

  test("IPv6 clients are limited by their /64; IPv4 and IPv4-mapped by the address (N-114)", () => {
    expect(clientNet("1.2.3.4")).toBe("1.2.3.4");
    expect(clientNet("::ffff:1.2.3.4")).toBe("1.2.3.4");
    expect(clientNet("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2::/64");
    expect(clientNet("2001:0DB8:0001:0002::9")).toBe("2001:db8:1:2::/64");
    expect(clientNet("[2001:db8:1:2::1]")).toBe("2001:db8:1:2::/64");
    expect(clientNet("2001:db8:1:2:3:4:1.2.3.4")).toBe("2001:db8:1:2::/64");
    expect(clientNet("2001:db8:1:3::1")).not.toBe(clientNet("2001:db8:1:2::1"));
    const req = (xff: string) => new Request("http://x/", { headers: { "x-forwarded-for": xff } });
    expect(proxiedClientKey(req("9.9.9.9, 2001:db8:1:2::aaaa"), undefined)).toBe(proxiedClientKey(req("2001:db8:1:2::bbbb"), undefined));
    const bun = (address: string) => ({ requestIP: () => ({ address }) });
    expect(defaultClientKey(new Request("http://x/"), bun("2001:db8:1:2::1"))).toBe(defaultClientKey(new Request("http://x/"), bun("2001:db8:1:2:ffff::7")));
  });
});

describe("API errors (N-114)", () => {
  const make = (data: unknown) =>
    createApp({
      data: data as never,
      kv: new MemoryKV(),
      scales: new ScaleSchedule(() => []),
      geoBlocked: [],
      orderEnv: { isMainnet: false, hcAssetIndex: () => undefined, elysium: { chainId: 99801 } },
    }).app;
  test("no stack trace or internal message in a response; bad JSON is a 400", async () => {
    const quiet = console.error;
    console.error = () => {};
    try {
      const app = make({ listClubs: async () => { throw new Error("db down at /srv/secret/path.ts:1"); } });
      for (const [u, init] of [["/trpc/clubs.list", {}], ["/trpc/orders.build?input=%7B%7D", {}]] as const) {
        const t = await (await app.request(u, init)).text();
        expect(t).not.toContain('"stack"');
        expect(t).not.toContain("secret");
        expect(t).not.toMatch(/\.ts:\d+/);
      }
      expect(await (await app.request("/trpc/clubs.list")).json()).toMatchObject({ error: { message: "internal error" } });
      const bad = await app.request("/v1/orders", { method: "POST", body: "{bad" });
      expect(bad.status).toBe(400);
      expect(await bad.text()).toContain("body is not JSON");
    } finally {
      console.error = quiet;
    }
  });
});
