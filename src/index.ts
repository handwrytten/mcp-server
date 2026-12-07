/**
 * Handwrytten MCP Server
 *
 * Exposes the full Handwrytten API as MCP tools so AI assistants
 * like Claude can send real handwritten notes, manage addresses,
 * browse cards/fonts, and more.
 *
 * Supports two transport modes:
 *   - **stdio** (legacy): Uses HANDWRYTTEN_API_KEY for local Claude Desktop / CLI.
 *   - **http**  (new):    Uses OAuth2 Bearer tokens for remote deployment
 *                          and Claude Marketplace integration. Also accepts
 *                          Handwrytten API keys (X-API-Key header or raw
 *                          Authorization header) for third-party clients and
 *                          MCP gateways such as Runlayer.
 *
 * HTTP mode is **sessionless** — each request creates its own MCP server
 * and transport, with no server-side session tracking. This makes the
 * server fully stateless and horizontally scalable.
 */

import fs from "node:fs";
import { parseMcpServerUrl, safeErrorInfo } from "./runtime-config.js";
import path from "node:path";
import express, { urlencoded } from "express";
import type { Request, Response } from "express";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest, isInitializedNotification } from "@modelcontextprotocol/sdk/types.js";
import type { Handwrytten } from "handwrytten";
import { createHandwryttenClient } from "./handwrytten-client.js";

import { registerTools } from "./tools.js";
import { registerAppTools, previewCache } from "./app-tools.js";
import { registerPrompts } from "./prompts.js";
import { setupAuthRoutes, extractBearerToken, extractApiKey, type OAuthConfig } from "./auth.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const SERVER_NAME = "handwrytten";
const SERVER_VERSION = "1.4.0";
const MCP_INSTRUCTIONS =
  "Browse Handwrytten cards, preview handwriting, manage saved addresses and prepare physical card orders. " +
  "Use returned card, font and address IDs; ask for missing choices. Browsing and previews do not authorize ordering. " +
  "Sending requires explicit confirmation of the affected orders and payment. Test submissions require a verified test-mode account. " +
  "Report tool errors and empty results accurately; do not claim a preview rendered or an order was sent when the tool failed.";

// ---------------------------------------------------------------------------
// Helper: create a McpServer with tools registered for a given client
// ---------------------------------------------------------------------------

function createMcpServer(client: Handwrytten, serverUrl?: string, oauthServerUrl?: string): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: { tools: {}, prompts: {} },
      instructions: MCP_INSTRUCTIONS,
    }
  );
  registerTools(server, client, oauthServerUrl);
  registerAppTools(server, client, serverUrl, oauthServerUrl);
  registerPrompts(server);
  return server;
}

// ═══════════════════════════════════════════════════════════════════════════
// STDIO MODE (legacy — API key auth)
// ═══════════════════════════════════════════════════════════════════════════

async function runStdio(): Promise<void> {
  const API_KEY = process.env.HANDWRYTTEN_API_KEY;
  if (!API_KEY) {
    console.error(
      "Error: HANDWRYTTEN_API_KEY environment variable is required for stdio mode.\n" +
        "Get your API key at https://www.handwrytten.com/api/"
    );
    process.exit(1);
  }

  const client = createHandwryttenClient(API_KEY);
  const server = createMcpServer(client);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Handwrytten MCP server running on stdio");
}

// ═══════════════════════════════════════════════════════════════════════════
// HTTP MODE (sessionless, OAuth2 Bearer token auth)
// ═══════════════════════════════════════════════════════════════════════════

async function runHttp(): Promise<void> {
  if (process.env.MCP_WIDGET_DOMAIN) parseMcpServerUrl(process.env.MCP_WIDGET_DOMAIN);
  const PORT = parseInt(process.env.PORT || "3000", 10);
  const MCP_SERVER_URL = process.env.MCP_SERVER_URL ? parseMcpServerUrl(process.env.MCP_SERVER_URL) : undefined;
  const HANDWRYTTEN_API_URL = (process.env.HANDWRYTTEN_API_URL || "https://api2.handwrytten.com").replace(/\/+$/, "");
  // Only explicitly enabled private deployments may use a shared fallback.
  // Caller-supplied API keys remain supported on public HTTP deployments.
  const DEV_API_KEY = process.env.MCP_ALLOW_API_KEY_FALLBACK === "true"
    ? process.env.HANDWRYTTEN_API_KEY
    : undefined;

  if (!MCP_SERVER_URL) {
    console.error("Error: MCP_SERVER_URL environment variable is required for HTTP mode.");
    process.exit(1);
  }
  const oauthConfig: OAuthConfig = {
    mcpServerUrl: MCP_SERVER_URL.replace(/\/+$/, ""),
    handwryttenApiUrl: HANDWRYTTEN_API_URL,
    oauthClientId: process.env.HANDWRYTTEN_OAUTH_CLIENT_ID,
    oauthClientSecret: process.env.HANDWRYTTEN_OAUTH_CLIENT_SECRET,
  };

  // -----------------------------------------------------------------------
  // Express app
  // -----------------------------------------------------------------------

  const app = express();
  // Image files from the upload panel arrive base64-encoded in MCP tool calls (10 MB file ≈ 13.4 MB).
  app.use(["/mcp", "/chatgpt/mcp"], express.json({ limit: "15mb" }));
  app.use(express.json());

  // Trace connection setup without logging query strings, headers, bodies,
  // redirect URLs, client credentials, or authorization codes.
  const connectionPaths = new Set(["", "/chatgpt"].flatMap(prefix => [
    ...["mcp", "authorize", "token", "revoke", "register"].map(route => `${prefix}/${route}`),
    `${prefix}/.well-known/oauth-protected-resource`,
    `${prefix}/.well-known/oauth-authorization-server`,
    `/.well-known/oauth-protected-resource${prefix}/mcp`,
    `/.well-known/oauth-authorization-server${prefix}`,
  ]));
  app.use((req, res, next) => {
    if (connectionPaths.has(req.path)) {
      const started = Date.now();
      const route = req.path;
      res.on("finish", () => console.error("MCP connection", JSON.stringify({
        method: req.method, route, status: res.statusCode, durationMs: Date.now() - started,
      })));
    }
    next();
  });

  // Public domain verification for the ChatGPT app submission.
  app.get("/.well-known/openai-apps-challenge", (_req: Request, res: Response) => {
    res.type("text/plain").send("iEJ5enJjvhO5Q2vLOjgY5BNuMHcEhtbuinVI3oCSEuU");
  });

  // Parse URL-encoded bodies (OAuth token requests use application/x-www-form-urlencoded)
  app.use(urlencoded({ extended: true }));

  // CORS — needed for browser-based MCP clients (e.g. MCP Inspector)
  app.use((_req, res, next) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, HEAD, POST, DELETE, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-API-Key, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID");
    res.set("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
    if (_req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  // Each OAuth client supplies its own backend-issued credentials.
  setupAuthRoutes(app, oauthConfig);
  setupAuthRoutes(app, {
    ...oauthConfig,
    routePrefix: "/chatgpt",
    oauthClientId: process.env.HANDWRYTTEN_CHATGPT_OAUTH_CLIENT_ID,
    oauthClientSecret: process.env.HANDWRYTTEN_CHATGPT_OAUTH_CLIENT_SECRET,
  });
  const mcpPaths = ["/mcp", "/chatgpt/mcp"];

  // -----------------------------------------------------------------------
  // HEAD /mcp — allow clients to probe the endpoint without a token
  // Required by the MCP Directory submission guide.
  // -----------------------------------------------------------------------

  app.head(mcpPaths, (_req: Request, res: Response) => {
    res.set("Content-Type", "application/json");
    res.status(200).end();
  });

  // -----------------------------------------------------------------------
  // POST /mcp — handle MCP requests (stateless: new server per request)
  // -----------------------------------------------------------------------

  app.post(mcpPaths, async (req: Request, res: Response) => {
    const oauthServerUrl = oauthConfig.mcpServerUrl + (req.path.toLowerCase().startsWith("/chatgpt/") ? "/chatgpt" : "");
    console.error("POST /mcp", {
      hasAuth: !!req.headers.authorization,
      hasApiKey: !!req.headers["x-api-key"],
      bodyMethod: req.body?.method,
      bodyId: req.body?.id,
    });

    // Extract credentials: OAuth Bearer token, or a Handwrytten API key
    // (X-API-Key header / raw Authorization header) for third-party clients
    // and MCP gateways such as Runlayer. Dev API key is the last fallback.
    const token = extractBearerToken(req.headers.authorization);
    const apiKey = token ? null : extractApiKey(req.headers["x-api-key"], req.headers.authorization);
    const isInit = isInitializeRequest(req.body);

    // Complete both halves of the public handshake. Challenging the initialized
    // notification aborts Client.connect() before protected discovery can start.
    // Tool, resource and prompt requests still require credentials.
    const isHandshake = isInit || isInitializedNotification(req.body);
    if (!token && !apiKey && !DEV_API_KEY && !isHandshake) {
      const mcpServerUrl = oauthServerUrl;
      res
        .status(401)
        .set(
          "WWW-Authenticate",
          `Bearer resource_metadata="${mcpServerUrl}/.well-known/oauth-protected-resource"`
        )
        .json({
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: "Bearer token required. Authenticate via OAuth first.",
          },
          id: (req.body as Record<string, unknown>)?.id ?? null,
        });
      return;
    }

    // Create a fresh client, server, and transport for this request.
    // OAuth tokens are sent to the backend as `Bearer <token>`; API keys are
    // sent as a raw Authorization header (the SDK picks the format based on
    // which credential the constructor receives).
    // For unauthenticated initialize, use a dummy client — the initialize
    // response only contains server name/version/capabilities, no API calls.
    const client = token
      ? createHandwryttenClient({ accessToken: token })
      : apiKey
        ? createHandwryttenClient(apiKey)
        : createHandwryttenClient(DEV_API_KEY || "unauthenticated");
    const server = createMcpServer(client, MCP_SERVER_URL, token ? oauthServerUrl : undefined);

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on("close", () => {
      void server.close().catch(error => console.error("MCP request cleanup failed", safeErrorInfo(error)));
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error("MCP request failed", safeErrorInfo(error));
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: req.body?.id ?? null,
        });
      } else {
        res.end();
      }
    }
  });

  // -----------------------------------------------------------------------
  // GET /mcp — return 405 (SSE streams not supported in sessionless mode)
  // -----------------------------------------------------------------------

  app.get(mcpPaths, (_req: Request, res: Response) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "SSE streams not supported. Use POST for all requests." },
      id: null,
    });
  });

  // -----------------------------------------------------------------------
  // DELETE /mcp — return 405 (no sessions to close)
  // -----------------------------------------------------------------------

  app.delete(mcpPaths, (_req: Request, res: Response) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Sessions not supported. Nothing to delete." },
      id: null,
    });
  });

  // -----------------------------------------------------------------------
  // Writing preview images — serves server-rendered PNG previews
  // -----------------------------------------------------------------------

  app.get("/preview/:id", (req: Request, res: Response) => {
    const id = req.params.id as string;
    const entry = previewCache.get(id);
    if (!entry || entry.expiresAt < Date.now()) {
      previewCache.delete(id);
      res.status(404).send("Preview expired or not found");
      return;
    }
    res.set("Content-Type", "image/png");
    res.set("Cache-Control", "public, max-age=600");
    res.set("Access-Control-Allow-Origin", "*");
    res.send(entry.png);
  });

  // -----------------------------------------------------------------------
  // Image proxy — serves CDN images through this server so MCP App
  // sandbox can load them (avoids CSP cross-origin issues)
  // -----------------------------------------------------------------------

  app.get("/img", async (req: Request, res: Response) => {
    const url = req.query.url as string;
    if (!url || (!url.startsWith("https://cdn.handwrytten.com") && !url.startsWith("https://d3e924qpzqov0g.cloudfront.net"))) {
      res.status(400).send("Invalid URL");
      return;
    }
    try {
      const upstream = await fetch(url);
      if (!upstream.ok) {
        res.status(upstream.status).send("Upstream error");
        return;
      }
      const contentType = upstream.headers.get("content-type");
      if (contentType) res.set("Content-Type", contentType);
      res.set("Cache-Control", "public, max-age=86400");
      res.set("Access-Control-Allow-Origin", "*");
      const buffer = Buffer.from(await upstream.arrayBuffer());
      res.send(buffer);
    } catch (e: any) {
      console.error("Image proxy error:", e.message);
      res.status(502).send("Proxy error");
    }
  });

  // -----------------------------------------------------------------------
  // Documentation page (GET /)
  // -----------------------------------------------------------------------

  const docsHtmlPath = import.meta.filename.endsWith(".ts")
    ? path.join(import.meta.dirname, "ui", "docs.html")
    : path.join(import.meta.dirname, "src", "ui", "docs.html");
  const docsHtml = fs.readFileSync(docsHtmlPath, "utf-8");

  app.get("/", (_req: Request, res: Response) => {
    res.set("Content-Type", "text/html");
    res.send(docsHtml);
  });

  // -----------------------------------------------------------------------
  // Health check
  // -----------------------------------------------------------------------

  app.get("/health", (_req: Request, res: Response) => {
    res.json({ status: "ok", server: SERVER_NAME, version: SERVER_VERSION });
  });

  // -----------------------------------------------------------------------
  // Start listening
  // -----------------------------------------------------------------------

  app.listen(PORT, "0.0.0.0", () => {
    console.error(`Handwrytten MCP server listening on http://0.0.0.0:${PORT}`);
    console.error(`OAuth metadata: ${oauthConfig.mcpServerUrl}/.well-known/oauth-authorization-server`);
    console.error(`MCP endpoint:   ${oauthConfig.mcpServerUrl}/mcp`);
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// Entry point — auto-detect transport mode
// ═══════════════════════════════════════════════════════════════════════════

async function main(): Promise<void> {
  const explicitMode = process.env.MCP_TRANSPORT?.toLowerCase();

  if (explicitMode === "stdio") {
    await runStdio();
  } else if (explicitMode === "http") {
    await runHttp();
  } else {
    // Auto-detect: if stdin is piped (not a TTY), use stdio; otherwise HTTP.
    // When launched by Claude Desktop / Claude Code, stdin is always piped.
    if (process.stdin.isTTY === undefined || process.stdin.isTTY === false) {
      await runStdio();
    } else {
      await runHttp();
    }
  }
}

main().catch((e) => {
  console.error("Fatal error:", e);
  process.exit(1);
});
