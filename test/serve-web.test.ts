import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { webHandler } from "../scripts/serve-web.ts";

describe("production web server (docs/HOSTING.md)", () => {
  const dist = mkdtempSync(join(tmpdir(), "clubora-dist-"));
  writeFileSync(join(dist, "index.html"), "<html>app</html>");
  mkdirSync(join(dist, "assets"));
  writeFileSync(join(dist, "assets", "a.js"), "x");
  const seen: { url: string; country: string | null; method: string }[] = [];
  const fakeApi = (async (url: string, init: RequestInit) => {
    seen.push({ url, country: new Headers(init.headers).get("cf-ipcountry"), method: init.method! });
    return new Response("{}", { status: 451 });
  }) as unknown as typeof fetch;
  const h = webHandler(dist, "http://api", fakeApi);

  test("API paths go to the API with Cloudflare's country header kept", async () => {
    const r = await h(new Request("https://clubora.test/v1/orders?x=1", { method: "POST", headers: { "cf-ipcountry": "US" }, body: "{}" }));
    expect(r.status).toBe(451);
    expect(seen.at(-1)).toEqual({ url: "http://api/v1/orders?x=1", country: "US", method: "POST" });
    await h(new Request("https://clubora.test/trpc/app.geo"));
    await h(new Request("https://clubora.test/health"));
    expect(seen.map((s) => s.url).slice(-2)).toEqual(["http://api/trpc/app.geo", "http://api/health"]);
  });

  test("files are served from dist, other paths get the app, nothing outside dist", async () => {
    expect(await (await h(new Request("https://clubora.test/assets/a.js"))).text()).toBe("x");
    expect(await (await h(new Request("https://clubora.test/markets/fb:arsenal"))).text()).toBe("<html>app</html>");
    expect(await (await h(new Request("https://clubora.test/../../etc/passwd"))).text()).toBe("<html>app</html>");
    expect(await (await h(new Request("https://clubora.test/%2e%2e/%2e%2e/etc/hosts"))).text()).toBe("<html>app</html>");
    expect((await h(new Request("https://clubora.test/"))).headers.get("x-frame-options")).toBe("DENY");
  });
});
