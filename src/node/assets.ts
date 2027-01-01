import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { AssetFetcher } from "../types";

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
};

function mimeForPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? "application/octet-stream";
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile();
  } catch {
    return false;
  }
}

export function createStaticAssetsFetcher(publicDir: string): AssetFetcher {
  const rootDir = path.resolve(publicDir);
  const indexHtml = path.join(rootDir, "index.html");

  return {
    async fetch(request: Request): Promise<Response> {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method Not Allowed", { status: 405 });
      }

      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(new URL(request.url).pathname);
      } catch {
        return new Response("Bad Request", { status: 400 });
      }

      const relPath = decodedPath.replace(/^\/+/u, "");
      const candidate = path.resolve(rootDir, relPath || "index.html");

      // Prevent directory traversal outside publicDir
      if (candidate !== rootDir && !candidate.startsWith(`${rootDir}${path.sep}`)) {
        return new Response("Forbidden", { status: 403 });
      }

      let target: string | null = null;
      if (await isRegularFile(candidate)) {
        target = candidate;
      } else if (await isRegularFile(indexHtml)) {
        // Match wrangler.jsonc single-page-application fallback
        target = indexHtml;
      }

      if (!target) {
        return new Response("Not Found", { status: 404 });
      }

      const contentType = mimeForPath(target);
      const cacheControl = target === indexHtml ? "no-cache" : "public, max-age=300";

      if (request.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: { "content-type": contentType, "cache-control": cacheControl },
        });
      }

      const body = await readFile(target);
      return new Response(body, {
        status: 200,
        headers: { "content-type": contentType, "cache-control": cacheControl },
      });
    },
  };
}
