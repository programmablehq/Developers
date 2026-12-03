import { createReadStream } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const publicRoot = join(root, "public");
const apiRoot = join(root, "api");
const config = JSON.parse(await readFile(join(root, "vercel.json"), "utf8"));
const websiteAliases = new Set((process.env.PROGRAMMABLE_WEBSITE_ALIASES ?? "")
  .split(",").map((host) => host.trim().toLowerCase()).filter(Boolean));
const developerHosts = new Set(["developers.programmable.market", "developers.programmable.family"]);
const mime = new Map(Object.entries({
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
}));

// Only files found in the built public directory can be served.
const assets = new Map();
for (const name of await readdir(publicRoot, { recursive: true })) {
  const path = join(publicRoot, name);
  const info = await stat(path);
  if (!info.isFile()) continue;
  const asset = { path, size: info.size, etag: 'W/"' + info.size + "-" + Math.trunc(info.mtimeMs) + '"' };
  assets.set("/" + name, asset);
  if (config.cleanUrls && name.endsWith(".html")) assets.set("/" + name.slice(0, -5), asset);
}
if (!assets.has("/schemas/v2/index.json")) throw new Error("Run npm run build before starting the server.");

function pattern(template) {
  const parts = template.split("/").map((part) => {
    if (part.startsWith(":")) return "(?<" + part.slice(1) + ">[^/]+)";
    return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  });
  return new RegExp("^" + parts.join("/") + "$");
}
const rewrites = config.rewrites.map(({ source, destination }) => ({ match: pattern(source), destination }));
const functions = [];
for (const file of await readdir(apiRoot, { recursive: true })) {
  if (!file.endsWith(".js")) continue;
  const route = "/api/" + file.slice(0, -3).replace(/\[(\w+)\]/g, ":$1");
  const { default: handler } = await import(pathToFileURL(join(apiRoot, file)).href);
  functions.push({ match: pattern(route), handler });
}
const headers = config.headers.map(({ source, headers }) => {
  if (!source.endsWith("(.*)")) throw new Error("Unsupported header rule: " + source);
  return { prefix: source.slice(0, -4), headers };
});

async function serve(request, response) {
  const url = new URL(request.url, "http://localhost");
  for (const rule of headers) {
    if (url.pathname.startsWith(rule.prefix)) {
      for (const { key, value } of rule.headers) response.setHeader(key, value);
    }
  }
  const hostname = (request.headers.host ?? "").split(":")[0].toLowerCase();
  if (websiteAliases.has(hostname)) {
    response.writeHead(307, { Location: "https://programmable.market" + url.pathname + url.search }).end();
    return;
  }
  if (request.headers["x-forwarded-proto"] === "http" && developerHosts.has(hostname)) {
    response.writeHead(308, { Location: "https://" + hostname + url.pathname + url.search }).end();
    return;
  }
  const redirect = config.redirects.find(({ source }) => source === url.pathname);
  if (redirect) {
    const destination = redirect.source === "/" ? process.env.PROGRAMMABLE_DOCS_HOME_URL ?? redirect.destination : redirect.destination;
    response.writeHead(redirect.permanent ? 308 : 307, { Location: destination + url.search }).end();
    return;
  }
  if (!config.trailingSlash && url.pathname.endsWith("/") && url.pathname !== "/") {
    response.writeHead(308, { Location: "/" + url.pathname.replace(/^\/+|\/+$/g, "") + url.search }).end();
    return;
  }

  let target = url;
  for (const { match, destination } of rewrites) {
    const route = match.exec(url.pathname);
    if (!route) continue;
    target = new URL(destination.replace(/:(\w+)/g, (_, name) => route.groups[name]), "http://localhost");
    break;
  }
  for (const { match, handler } of functions) {
    const route = match.exec(target.pathname);
    if (!route) continue;
    // Keep the original query string for the handlers' duplicate/unknown-field validation.
    request.query = Object.create(null);
    if (target !== url) Object.assign(request.query, Object.fromEntries(target.searchParams));
    for (const [name, value] of Object.entries(route.groups ?? {})) {
      try {
        request.query[name] = decodeURIComponent(value);
      } catch {
        response.writeHead(400).end();
        return;
      }
    }
    response.status = (code) => { response.statusCode = code; return response; };
    response.send = (body) => response.end(body);
    await handler(request, response);
    return;
  }

  const asset = assets.get(target.pathname);
  if (!asset) { response.writeHead(404).end(); return; }
  if (request.method === "OPTIONS") { response.writeHead(204, { Allow: "GET, HEAD, OPTIONS" }).end(); return; }
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD, OPTIONS" }).end();
    return;
  }
  response.setHeader("ETag", asset.etag);
  response.setHeader("Content-Type", mime.get(extname(asset.path)) ?? "application/octet-stream");
  if (request.headers["if-none-match"] === asset.etag) { response.writeHead(304).end(); return; }
  response.setHeader("Content-Length", asset.size);
  if (request.method === "HEAD") { response.end(); return; }
  const stream = createReadStream(asset.path);
  stream.on("error", () => response.destroy());
  response.once("close", () => stream.destroy());
  stream.pipe(response);
}

const server = createServer((request, response) => {
  serve(request, response).catch((error) => {
    console.error("Developer HTTP request failed", error.name);
    if (response.headersSent) response.destroy();
    else response.writeHead(500, { "Cache-Control": "no-store" }).end();
  });
});
const port = Number(process.env.PORT ?? 4141);
server.listen(port, "127.0.0.1", () => console.log("Developer origin listening on loopback port", port));
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => server.close());
