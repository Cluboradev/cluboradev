#!/usr/bin/env bun
/**
 * Production web server (docs/HOSTING.md): serves the built app (apps/web/dist) and passes /v1, /trpc
 * and /health to the API on the same origin (N-116), with every request header kept, so Cloudflare's
 * CF-IPCountry reaches the API's geo-block (N-130). Listens on 127.0.0.1 only: the Cloudflare Tunnel
 * is the only way in.
 *
 *   WEB_PORT=8791 API_URL=http://127.0.0.1:8790 bun scripts/serve-web.ts
 */
import { existsSync } from "node:fs";
import { join, normalize } from "node:path";

export const API_PATHS = /^\/(v1|trpc|health)(\/|$|\?)/;

/** a request handler for the app: API paths go to `api`, everything else is a file or index.html */
export function webHandler(dist: string, api: string, fetchApi: typeof fetch = fetch) {
  const index = join(dist, "index.html");
  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (API_PATHS.test(url.pathname)) {
      const headers = new Headers(req.headers);
      headers.delete("host");
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
      const r = await fetchApi(`${api}${url.pathname}${url.search}`, { method: req.method, headers, body, redirect: "manual" });
      return new Response(r.body, { status: r.status, headers: r.headers });
    }
    // a file under dist, never outside it; any other path is the app (client-side routes)
    const rel = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "");
    const file = join(dist, rel);
    if (file.startsWith(dist) && rel !== "/" && existsSync(file) && Bun.file(file).size > 0) {
      const long = rel.startsWith("/assets/");
      return new Response(Bun.file(file), { headers: { "cache-control": long ? "public, max-age=31536000, immutable" : "public, max-age=300", "x-content-type-options": "nosniff" } });
    }
    return new Response(Bun.file(index), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "strict-origin-when-cross-origin" } });
  };
}

if (import.meta.main) {
  const dist = join(import.meta.dir, "..", "apps", "web", "dist");
  if (!existsSync(join(dist, "index.html"))) {
    console.error("no apps/web/dist/index.html: build the app first (cd apps/web && bun run build)");
    process.exit(2);
  }
  const port = Number(process.env.WEB_PORT ?? 8791);
  const api = process.env.API_URL ?? `http://127.0.0.1:${process.env.API_PORT ?? 8790}`;
  Bun.serve({ hostname: "127.0.0.1", port, fetch: webHandler(dist, api) });
  console.log(`clubora web on 127.0.0.1:${port}, API at ${api}`);
}
