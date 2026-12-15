import { createServer } from "node:http";
import { Readable } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import { loadEnv } from "../core/env.js";
import { createV3App } from "./api.js";

loadEnv();

const port = Number.parseInt(process.env.PORT ?? "3000", 10) || 3000;
const { app, startupMs } = createV3App();

const MAX_BODY_BYTES = 1024 * 1024;

const server = createServer((req, res) => {
  void (async () => {
    try {
      const method = req.method ?? "GET";
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      if (method !== "GET" && method !== "HEAD") {
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
          totalBytes += buf.byteLength;
          if (totalBytes > MAX_BODY_BYTES) {
            res.writeHead(413, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Request body too large" }));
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
      const url = `http://${req.headers.host ?? `localhost:${port}`}${req.url ?? "/"}`;
      const webReq = new Request(url, {
        method,
        headers,
        body: method === "GET" || method === "HEAD" ? undefined : Buffer.concat(chunks),
      });
      const webRes = await app.fetch(webReq);
      const resHeaders: Record<string, string> = {};
      webRes.headers.forEach((v, k) => {
        resHeaders[k] = v;
      });
      res.writeHead(webRes.status, resHeaders);
      if (method === "HEAD" || !webRes.body) {
        res.end();
        return;
      }
      const nodeStream = Readable.fromWeb(webRes.body as unknown as NodeWebReadableStream);
      nodeStream.on("error", () => {
        if (!res.writableEnded) res.end();
      });
      nodeStream.pipe(res);
    } catch (err) {
      console.error("[v3/server] request error:", err);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
      }
      if (!res.writableEnded) {
        res.end(JSON.stringify({ error: "Internal server error" }));
      }
    }
  })();
});

server.listen(port, () => {
  console.log(
    `Skillplexity API listening on http://localhost:${port} (cold start: ${startupMs}ms)`,
  );
});
