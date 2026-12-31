import { createServer, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import { loadEnv } from "../core/env.js";
import { createV3App } from "./api.js";
import { isAllowedMcpOrigin } from "./mcp.js";

loadEnv();

const port = Number.parseInt(process.env.PORT ?? "3000", 10) || 3000;
const { app, startupMs, preWarmSearch } = createV3App();

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_MCP_BODY_BYTES = 256 * 1024;
const MAX_EVENT_BODY_BYTES = 4096;

function normalizePathname(rawUrl: string | undefined): string {
  try {
    const parsed = new URL(rawUrl || "/", "http://localhost");
    return parsed.pathname.replace(/\/+/g, "/").replace(/\/+$/, "") || "/";
  } catch {
    return "/";
  }
}

function resolveBodyLimitBytes(pathname: string): number {
  if (pathname === "/api/events") return MAX_EVENT_BODY_BYTES;
  if (pathname === "/mcp") return MAX_MCP_BODY_BYTES;
  return MAX_BODY_BYTES;
}

function writePayloadTooLarge(
  res: ServerResponse,
  pathname: string,
  originHeader: string | string[] | undefined,
): void {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  };
  if (pathname === "/mcp") {
    const rawOrigin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
    if (rawOrigin && isAllowedMcpOrigin(rawOrigin)) {
      headers["Access-Control-Allow-Origin"] = new URL(rawOrigin).origin;
      headers["Access-Control-Expose-Headers"] = "Mcp-Session-Id, Mcp-Protocol-Version";
      headers.Vary = "Origin";
    }
    res.writeHead(413, headers);
    res.end(
      JSON.stringify({
        error: { code: "payload_too_large", message: "MCP request body too large." },
      }),
    );
    return;
  }
  res.writeHead(413, headers);
  res.end(
    JSON.stringify({
      error: { code: "payload_too_large", message: "Request body too large." },
    }),
  );
}

function resolveRequestProto(rawProto: string | string[] | undefined): "http" | "https" {
  const first = (Array.isArray(rawProto) ? rawProto[0] : rawProto)?.split(",")[0]?.trim().toLowerCase();
  return first === "https" ? "https" : "http";
}

function toNodeResponseHeaders(headers: Headers): Record<string, string | string[]> {
  const map = new Map<string, string | string[]>();
  headers.forEach((value, key) => {
    const existing = map.get(key);
    if (existing === undefined) {
      map.set(key, value);
    } else if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      map.set(key, [existing, value]);
    }
  });
  return Object.fromEntries(map);
}

const server = createServer((req, res) => {
  void (async () => {
    const abortCtrl = new AbortController();
    const onDisconnect = (): void => {
      if (!res.writableEnded) {
        abortCtrl.abort(new Error("client_disconnected"));
      }
    };
    req.once("aborted", onDisconnect);
    res.once("close", onDisconnect);

    try {
      const method = req.method ?? "GET";
      const normalizedPath = normalizePathname(req.url);
      const maxBodyBytes = resolveBodyLimitBytes(normalizedPath);
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
        const rawLen = req.headers["content-length"];
        const lenStr = typeof rawLen === "string" ? rawLen : "";
        const declaredLen = Number.parseInt(lenStr, 10);
        if (Number.isFinite(declaredLen) && declaredLen > maxBodyBytes) {
          writePayloadTooLarge(res, normalizedPath, req.headers.origin);
          return;
        }
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
          totalBytes += buf.byteLength;
          if (totalBytes > maxBodyBytes) {
            writePayloadTooLarge(res, normalizedPath, req.headers.origin);
            return;
          }
          chunks.push(buf);
        }
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(", "));
      }
      const proto = resolveRequestProto(req.headers["x-forwarded-proto"]);
      const url = `${proto}://${req.headers.host ?? `localhost:${port}`}${req.url ?? "/"}`;
      const hasBody = method !== "GET" && method !== "HEAD" && method !== "OPTIONS" && chunks.length > 0;
      const webReq = new Request(url, {
        method,
        headers,
        body: hasBody ? Buffer.concat(chunks) : undefined,
        signal: abortCtrl.signal,
      });
      const webRes = await app.fetch(webReq);
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(webRes.status, toNodeResponseHeaders(webRes.headers));
      if (method === "HEAD" || !webRes.body) {
        res.end();
        return;
      }
      const nodeStream = Readable.fromWeb(webRes.body as unknown as NodeWebReadableStream);
      const onStreamClose = (): void => {
        nodeStream.destroy();
      };
      res.once("close", onStreamClose);
      nodeStream.on("error", () => {
        if (!res.writableEnded) res.end();
      });
      nodeStream.pipe(res);
    } catch (err) {
      if (abortCtrl.signal.aborted) return;
      console.error("[v3/server] request error:", err);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
      }
      if (!res.writableEnded) {
        res.end(JSON.stringify({ error: "Internal server error" }));
      }
    } finally {
      req.off("aborted", onDisconnect);
      res.off("close", onDisconnect);
    }
  })();
});

server.listen(port, () => {
  console.log(
    `Skillplexity API listening on http://localhost:${port} (cold start: ${startupMs}ms)`,
  );
  setImmediate(() => {
    void preWarmSearch().then((res) => {
      if (!res.skipped) {
        const mb = (res.totalBytes / (1024 * 1024)).toFixed(1);
        console.log(
          `[warmup] pre-touched objects_fts (${res.touchedPages} pages, ${mb} MB in ${res.elapsedMs}ms)`,
        );
      }
    });
  });
});
