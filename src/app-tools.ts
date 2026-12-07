/**
 * MCP App tool and resource registrations.
 *
 * Registers two MCP Apps:
 *   1. Card Preview — interactive 3D card browser
 *   2. Writing Preview — handwriting preview on card
 */

import {
  registerAppResource,
  registerAppTool as registerRawAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  CallToolResult,
  ReadResourceResult,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { Handwrytten } from "handwrytten";
import { outputSchemaFor, withStructuredResult } from "./tool-results.js";
import { imageMimeType, previewMetadata, validateImageUrl } from "./preview-security.js";
import { estimateBasket } from "./basket-safety.js";
import { writingDimensions } from "./writing-dimensions.js";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import opentype from "opentype.js";
import { Resvg } from "@resvg/resvg-js";
import UPNG from "upng-js";
import { renderCardToSvgServer } from "./server-postcard-renderer.js";
import { registerAuthenticatedTool, toolError } from "./tool-auth.js";

function registerAppTool(server: McpServer, name: string, config: any, callback: (...args: any[]) => any) {
  const ui = config._meta?.ui;
  const meta = { ...config._meta,
    ...(ui?.resourceUri ? { "openai/outputTemplate": ui.resourceUri } : {}),
    "openai/widgetAccessible": true,
    ...(ui?.visibility?.length === 1 && ui.visibility[0] === "app" ? { "openai/visibility": "private" } : {}),
  };
  return registerRawAppTool(server, name, { ...config, inputSchema: z.object(config.inputSchema).strict(), _meta: meta, outputSchema: outputSchemaFor(name) }, withStructuredResult(name, callback));
}

/**
 * Convert an SVG string to a PNG Buffer.
 *
 * The preview is ink-colored line art on a flat background, so it only needs
 * a small palette. We render at full resolution, then quantize to a 32-color
 * indexed PNG via upng-js. This is visually lossless for this content but
 * cuts the encoded size ~60% (≈100KB → ≈37KB base64), which keeps the
 * data-URI small enough for Claude Desktop to render the preview inline.
 * (JPEG is a poor fit here — DCT artifacts on the sharp text edges make it
 * larger than PNG, not smaller.)
 */
const PREVIEW_COLORS = 32;

function svgToPng(svg: string): Buffer {
  const rendered = new Resvg(svg, {
    fitTo: { mode: "width" as const, value: 800 },
    // Opaque white like the card, so a downloaded PNG matches the panel.
    background: "#ffffff",
  }).render();
  const { width, height, pixels } = rendered;
  // upng-js expects an ArrayBuffer of RGBA pixels; cnum > 0 quantizes.
  const rgba = new Uint8Array(pixels);
  const png = UPNG.encode([rgba.buffer], width, height, PREVIEW_COLORS);
  return Buffer.from(png);
}

// ---------------------------------------------------------------------------
// In-memory preview image cache — served via /preview/:id in index.ts
// ---------------------------------------------------------------------------

export const previewCache = new Map<string, { png: Buffer; expiresAt: number }>();
const PREVIEW_TTL_MS = 10 * 60 * 1_000; // 10 minutes

/** Store a PNG in the cache and return its ID. */
function cachePreview(png: Buffer): string {
  const id = crypto.randomUUID();
  previewCache.set(id, { png, expiresAt: Date.now() + PREVIEW_TTL_MS });
  // Lazy cleanup of expired entries
  for (const [key, entry] of previewCache) {
    if (entry.expiresAt < Date.now()) previewCache.delete(key);
  }
  return id;
}

// Works both from source (.ts) and compiled (dist/.js)
// Vite outputs HTML to dist/src/ui/, tsup outputs JS to dist/
const DIST_DIR = import.meta.filename.endsWith(".ts")
  ? path.join(import.meta.dirname, "..", "dist", "src", "ui")
  : path.join(import.meta.dirname, "src", "ui");

// Rewrite CloudFront URLs to cdn.handwrytten.com (CSP-friendly)
function cdnUrl(url: string | undefined): string {
  if (!url) return "";
  return url.replace("https://d3e924qpzqov0g.cloudfront.net", "https://cdn.handwrytten.com");
}

function cdnImages(images: any): any {
  if (!images) return images;
  const result = { ...images };
  for (const key of Object.keys(result)) {
    if (result[key]?.image) {
      result[key] = { ...result[key], image: cdnUrl(result[key].image) };
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export function registerAppTools(
  server: McpServer,
  client: Handwrytten,
  serverUrl?: string,
  oauthServerUrl?: string,
): void {
  const err = (error: unknown) => toolError(error, oauthServerUrl);
  const { resourceMeta, legacyCsp } = previewMetadata(serverUrl);
  const cardPreviewUri = "ui://handwrytten/card-preview-v2.html";

  // ═══════════════════════════════════════════════════════════════════════════
  // CARD PREVIEW APP
  // ═══════════════════════════════════════════════════════════════════════════

  registerAppTool(
    server,
    "preview_cards",
    {
      title: "Preview Cards",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description:
        "Open an interactive card browser with 3D flip animation. Browse card templates showing front, inside, and back views with card name and price. Click 'Select' to choose a card for ordering. No data is modified.",
      inputSchema: {
        categoryId: z
          .number()
          .optional()
          .describe("Optional category ID to filter cards"),
        query: z
          .string()
          .optional()
          .describe("Optional search query to filter card names"),
      },
      _meta: {
        ui: {
          resourceUri: cardPreviewUri,
          csp: legacyCsp,
        },
      },
    },
    async ({ categoryId, query }): Promise<CallToolResult> => {
      try {
        // Fetch categories and first page of cards in parallel
        const [categoriesRaw, cardsRaw] = await Promise.all([
          (client as any)._http.get("categories/list") as Promise<any>,
          (client as any)._http.get(
            `cards/list?with_detailed_images=true&with_images=true&pagination=1&page=1&limit=10` +
              (categoryId ? `&where[category_id]=${categoryId}` : "") +
              (query
                ? `&like[name]=${encodeURIComponent(query)}`
                : "")
          ) as Promise<any>,
        ]);

        const categories = (categoriesRaw?.categories ?? []).map((c: any) => ({
          id: c.id,
          name: c.name,
        }));

        const cards = (cardsRaw?.cards ?? []).map((c: any) => ({
          id: c.id,
          name: c.name,
          cover: cdnUrl(c.cover),
          price: c.price,
          discount_price: c.discount_price,
          orientation: c.orientation,
          category_id: c.category_id,
          detailed_images: cdnImages(c.detailed_images),
        }));

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ categories, cards, page: 1, categoryId, query, serverUrl: serverUrl || "" }, null, 2),
            },
          ],
        };
      } catch (e: any) {
        return err(e);
      }
    }
  );

  // Tool for the card preview app to fetch more cards
  registerAuthenticatedTool(server,
    "get_cards_detailed",
    "Fetch a page of card templates with front, inside and back image URLs when the card browser loads or filters results. Returns {cards, page, perPage}; defaults to 10 cards, maximum 50. Does not change account data.",
    {
      categoryId: z.number().optional().describe("Filter to a single category ID (from list_card_categories)"),
      page: z.number().int().positive().optional().describe("Page number, starting from 1 (default: 1)"),
      perPage: z.number().int().min(1).max(50).optional().describe("Cards per page, 1-50 (default: 10)"),
      query: z.string().optional().describe("Search cards by name (case-insensitive partial match)"),
    },
    { title: "Fetch Card Data", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ categoryId, page, perPage, query }) => {
      try {
        const pg = Math.max(1, page ?? 1);
        const pp = Math.min(50, Math.max(1, perPage ?? 10));

        const data = (await (client as any)._http.get(
          `cards/list?with_detailed_images=true&with_images=true&pagination=1` +
            `&page=${pg}&limit=${pp}` +
            (categoryId ? `&where[category_id]=${categoryId}` : "") +
            (query
              ? `&like[name]=${encodeURIComponent(query)}`
              : "")
        )) as any;

        const cards = (data?.cards ?? []).map((c: any) => ({
          id: c.id,
          name: c.name,
          cover: cdnUrl(c.cover),
          price: c.price,
          discount_price: c.discount_price,
          orientation: c.orientation,
          category_id: c.category_id,
          detailed_images: cdnImages(c.detailed_images),
        }));

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ cards, page: pg, perPage: pp, serverUrl: serverUrl || "" }),
            },
          ],
        };
      } catch (e: any) {
        return err(e);
      }
    }
  );

  // Tool for the card preview app to fetch images (bypasses sandbox CSP)
  registerAuthenticatedTool(server,
    "get_card_image",
    "Fetch an image from the Handwrytten CDN and return it as a base64 MCP image block. Used internally by UI apps to bypass iframe CSP restrictions — not intended for direct use. Only allows URLs from cdn.handwrytten.com or d3e924qpzqov0g.cloudfront.net.",
    {
      url: z.string().describe("Full HTTPS URL of the image on cdn.handwrytten.com or d3e924qpzqov0g.cloudfront.net"),
    },
    { title: "Fetch Card Image", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ url }) => {
      try {
        const imageUrl = validateImageUrl(url);
        const res = await fetch(imageUrl, { redirect: "error", signal: AbortSignal.timeout(15000) });
        if (!res.ok) {
          return {
            content: [{ type: "text" as const, text: `HTTP ${res.status}` }],
            isError: true,
          };
        }

        const buffer = Buffer.from(await res.arrayBuffer());
        const contentType = imageMimeType(buffer);
        if (!contentType) throw new Error("Unsupported image type");

        return {
          content: [{
            type: "image" as const,
            data: buffer.toString("base64"),
            mimeType: contentType,
          }],
        };
      } catch (e: any) {
        return {
          content: [{ type: "text" as const, text: e.message }],
          isError: true,
        };
      }
    }
  );


  // Card preview resource
  registerAppResource(
    server,
    cardPreviewUri,
    cardPreviewUri,
    { mimeType: RESOURCE_MIME_TYPE, _meta: resourceMeta },
    async (): Promise<ReadResourceResult> => {
      const html = await fs.readFile(
        path.join(DIST_DIR, "card-preview.html"),
        "utf-8"
      );
      return {
        contents: [
          { uri: cardPreviewUri, mimeType: RESOURCE_MIME_TYPE, text: html, _meta: resourceMeta },
        ],
      };
    }
  );

  // ═══════════════════════════════════════════════════════════════════════════
  // WRITING PREVIEW APP (server-rendered PNG displayed in MCP App iframe)
  // ═══════════════════════════════════════════════════════════════════════════

  const writingPreviewUri = "ui://handwrytten/writing-preview-v3.html";

  registerAppTool(
    server,
    "preview_writing",
    {
      title: "Preview Writing",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description:
        "Render a live preview of how a handwritten message will look on a card. Shows the message in the selected handwriting font as a PNG image. Supports changing fonts interactively. No data is modified.",
      inputSchema: {
        message: z.string().describe("The message text to preview"),
        fontId: z
          .string()
          .optional()
          .describe("Font ID or label (from list_fonts). Defaults to first available font."),
        cardId: z
          .string()
          .optional()
          .describe("Card ID to use for dimensions. Uses default card size if omitted."),
        wishes: z
          .string()
          .optional()
          .describe("Optional closing text (e.g. 'Best,\\nThe Team')"),
        inkColor: z
          .string()
          .optional()
          .describe("Ink color as hex (default: #0040ac)"),
      },
      _meta: {
        ui: {
          resourceUri: writingPreviewUri,
          csp: legacyCsp,
        },
      },
    },
    async ({ message, fontId, cardId, wishes, inkColor }): Promise<CallToolResult> => {
      try {
        const [fontsRaw, cardData] = await Promise.all([
          client.fonts.list(),
          cardId
            ? client.cards.get(cardId)
            : Promise.resolve(null),
        ]);

        const fonts = fontsRaw.map((f: any) => ({
          id: f.id,
          name: f.raw?.name || f.name,
          label: f.label || f.name,
          mainFontUrl: f.raw?.path || f.raw?.font_file,
          line_spacing: f.raw?.line_spacing,
        }));

        let selectedFont = fonts[0];
        if (fontId) {
          const match = fonts.find(
            (f: any) =>
              String(f.id) === String(fontId) ||
              f.label?.toLowerCase() === fontId.toLowerCase() ||
              f.name?.toLowerCase() === fontId.toLowerCase()
          );
          if (!match) throw new Error("Requested handwriting font was not found. Use list_fonts to select an available font.");
          selectedFont = match;
        }
        if (!selectedFont) throw new Error("No handwriting fonts are available for this account.");

        const card = writingDimensions(cardData);

        let renderError = "";
        let pngBase64 = "";
        const fontsMinimal = fonts.map((f: any) => ({ id: f.id, label: f.label }));

        if (selectedFont.mainFontUrl) {
          try {
            const fontRes = await fetch(selectedFont.mainFontUrl, { signal: AbortSignal.timeout(15000) });
            if (fontRes.ok) {
              const fontBuffer = Buffer.from(await fontRes.arrayBuffer());
              const font = opentype.parse(fontBuffer.buffer.slice(
                fontBuffer.byteOffset,
                fontBuffer.byteOffset + fontBuffer.byteLength
              ));
              const svg = renderCardToSvgServer(
                {
                  card: {
                    width: card.width,
                    height: card.height,
                    padding: card.padding as [number, number, number, number],
                  },
                  message: {
                    text: message,
                    lineHeight: selectedFont.line_spacing ?? undefined,
                  },
                  wishes: wishes ? { text: wishes } : undefined,
                  inkColor: inkColor || "#0040ac",
                },
                font
              );
              pngBase64 = svgToPng(svg).toString("base64");
            } else {
              renderError = `Font fetch failed: HTTP ${fontRes.status}`;
            }
          } catch (fontErr: any) {
            renderError = fontErr.message;
            console.error("[render_writing_preview] Error:", fontErr.message);
          }
        } else {
          renderError = "No font URL found for selected font";
        }

        if (renderError || !pngBase64) throw new Error(renderError || "Writing preview could not be rendered.");

        // Pass the PNG to the app iframe via _meta (a UI-only channel that the
        // host forwards to the app but does NOT put into the model's context).
        // The model-facing content stays tiny (metadata only, no image), so it
        // never tries to decode an image and there's no "too big" payload. The
        // image is self-contained in the result — no second HTTP request, so it
        // doesn't depend on the in-memory previewCache surviving across App
        // Runner instances.
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                renderError,
                cardId,
                selectedFont: { id: selectedFont.id, label: selectedFont.label },
                fonts: fontsMinimal,
                message,
                wishes: wishes || "",
                inkColor: inkColor || "#0040ac",
              }),
            },
          ],
          _meta: pngBase64 ? { "handwrytten/previewPng": pngBase64 } : undefined,
        };
      } catch (e: any) {
        return err(e);
      }
    }
  );

  // Tool for the writing preview app to re-render with a different font.
  // visibility: ["app"] hides it from the model (so the model can only pick
  // the preview_writing app tool, which spawns the iframe) while keeping it
  // callable by the iframe via app.callServerTool.
  registerAppTool(
    server,
    "render_writing_preview",
    {
      description:
        "Re-render the writing preview when a user changes its font or message in the preview interface. Returns selected-font metadata and a PNG in UI-only metadata. Does not save a design or place an order.",
      inputSchema: {
        fontId: z.string().describe("Font ID or label (from list_fonts)"),
        message: z.string().describe("The message text to render in handwriting"),
        wishes: z.string().optional().describe("Optional closing text below the message (e.g. 'Best,\\nThe Team')"),
        inkColor: z.string().optional().describe("Ink color as hex string (e.g. '#0040ac' for blue, '#000000' for black)"),
        cardId: z.string().optional().describe("Card template ID for accurate dimensions. Omit to use default card size."),
      },
      annotations: { title: "Render Writing Preview", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ fontId, message, wishes, inkColor, cardId }) => {
      try {
        const [fontsRaw, cardData] = await Promise.all([
          client.fonts.list(),
          cardId
            ? client.cards.get(cardId)
            : Promise.resolve(null),
        ]);

        const fonts = fontsRaw.map((f: any) => ({
          id: f.id,
          name: f.raw?.name || f.name,
          label: f.label || f.name,
          mainFontUrl: f.raw?.path || f.raw?.font_file,
          line_spacing: f.raw?.line_spacing,
        }));

        let selectedFont = fonts[0];
        const match = fonts.find(
          (f: any) =>
            String(f.id) === String(fontId) ||
            f.label?.toLowerCase() === fontId.toLowerCase() ||
            f.name?.toLowerCase() === fontId.toLowerCase()
        );
        if (!match) throw new Error("Requested handwriting font was not found. Use list_fonts to select an available font.");
        selectedFont = match;

        const card = writingDimensions(cardData);

        let pngBase64 = "";
        let renderError = "";

        if (selectedFont.mainFontUrl) {
          try {
            const fontRes = await fetch(selectedFont.mainFontUrl, { signal: AbortSignal.timeout(15000) });
            if (fontRes.ok) {
              const fontBuffer = Buffer.from(await fontRes.arrayBuffer());
              const font = opentype.parse(fontBuffer.buffer.slice(
                fontBuffer.byteOffset,
                fontBuffer.byteOffset + fontBuffer.byteLength
              ));
              const svg = renderCardToSvgServer(
                {
                  card: {
                    width: card.width,
                    height: card.height,
                    padding: card.padding as [number, number, number, number],
                  },
                  message: { text: message, lineHeight: selectedFont.line_spacing ?? undefined },
                  wishes: wishes ? { text: wishes } : undefined,
                  inkColor: inkColor || "#0040ac",
                },
                font
              );
              pngBase64 = svgToPng(svg).toString("base64");
            } else {
              renderError = `Font fetch failed: HTTP ${fontRes.status}`;
            }
          } catch (fontErr: any) {
            renderError = fontErr.message;
          }
        } else {
          renderError = "No font URL found for selected font";
        }
        if (renderError || !pngBase64) throw new Error(renderError || "Writing preview could not be rendered.");

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                renderError,
                cardId,
                selectedFont: { id: selectedFont.id, label: selectedFont.label },
              }),
            },
          ],
          _meta: pngBase64 ? { "handwrytten/previewPng": pngBase64 } : undefined,
        };
      } catch (e: any) {
        return err(e);
      }
    }
  );

  // Writing preview resource — serves the Vite-built HTML
  registerAppResource(
    server,
    writingPreviewUri,
    writingPreviewUri,
    { mimeType: RESOURCE_MIME_TYPE, _meta: resourceMeta },
    async (): Promise<ReadResourceResult> => {
      const html = await fs.readFile(
        path.join(DIST_DIR, "writing-preview.html"),
        "utf-8"
      );
      return {
        contents: [
          { uri: writingPreviewUri, mimeType: RESOURCE_MIME_TYPE, text: html, _meta: resourceMeta },
        ],
      };
    }
  );

  // ═══════════════════════════════════════════════════════════════════════════
  // BASKET SUMMARY APP
  // ═══════════════════════════════════════════════════════════════════════════

  const basketSummaryUri = "ui://handwrytten/basket-summary-v2.html";

  registerAppTool(
    server,
    "view_basket",
    {
      title: "View Basket",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description:
        "Open a visual summary of up to 50 current basket groups. Large or grouped baskets may not display every individual order. Shows each order with card preview image, recipient/sender addresses, message preview, per-order pricing breakdown, and an estimated subtotal. Supports removing individual items or clearing the basket from within the UI.",
      inputSchema: {},
      _meta: {
        ui: {
          resourceUri: basketSummaryUri,
          csp: legacyCsp,
        },
      },
    },
    async (): Promise<CallToolResult> => {
      try {
        // Fetch basket items and count in parallel
        const [itemsRaw, countRaw] = await Promise.all([
          (client as any)._http.get("basket/allGrouped?page=1&limit=50") as Promise<any>,
          (client as any)._http.get("basket/count") as Promise<any>,
        ]);

        const items = (itemsRaw?.items ?? []).map((item: any) => ({
          id: item.id,
          card_cover: cdnUrl(item.card_cover || item.card?.cover),
          card: item.card ? {
            id: item.card.id,
            name: item.card.name,
            cover: cdnUrl(item.card.cover),
            orientation: item.card.orientation,
          } : undefined,
          message: item.message,
          wishes: item.wishes,
          address_from: item.address_from,
          address_to: item.address_to,
          date_send: item.date_send,
          fontInfo: item.fontInfo,
          price_structure: item.price_structure,
          sub_total: item.sub_total,
          is_bulk: item.is_bulk,
          children_total: item.children_total,
          test_mode: item.test_mode,
          denomination: item.denomination,
          gift_card: item.gift_card,
          insert: item.insert,
          shipping_details: item.shipping_details,
          status: item.status,
        }));

        const count = Number(countRaw?.count ?? items.length);

        // Do not fabricate tax or credits when the API supplies only item subtotals.
        const checkout = estimateBasket(items, Number(count));

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ items, count, checkout }),
            },
          ],
        };
      } catch (e: any) {
        return err(e);
      }
    }
  );

  // Tool for the basket app to refresh data
  registerAuthenticatedTool(server,
    "get_basket_summary",
    "Refresh up to 50 basket groups with card details, addresses, pricing, and an estimated subtotal when the basket interface refreshes. The count may exceed the displayed groups. Returns {items, count, checkout}.",
    {},
    { title: "Fetch Basket Summary", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async () => {
      try {
        const [itemsRaw, countRaw] = await Promise.all([
          (client as any)._http.get("basket/allGrouped?page=1&limit=50") as Promise<any>,
          (client as any)._http.get("basket/count") as Promise<any>,
        ]);

        const items = (itemsRaw?.items ?? []).map((item: any) => ({
          id: item.id,
          card_cover: cdnUrl(item.card_cover || item.card?.cover),
          card: item.card ? {
            id: item.card.id,
            name: item.card.name,
            cover: cdnUrl(item.card.cover),
            orientation: item.card.orientation,
          } : undefined,
          message: item.message,
          wishes: item.wishes,
          address_from: item.address_from,
          address_to: item.address_to,
          date_send: item.date_send,
          fontInfo: item.fontInfo,
          price_structure: item.price_structure,
          sub_total: item.sub_total,
          is_bulk: item.is_bulk,
          children_total: item.children_total,
          test_mode: item.test_mode,
          denomination: item.denomination,
          gift_card: item.gift_card,
          insert: item.insert,
          shipping_details: item.shipping_details,
          status: item.status,
        }));

        const count = Number(countRaw?.count ?? items.length);

        const checkout = estimateBasket(items, Number(count));

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ items, count, checkout }),
            },
          ],
        };
      } catch (e: any) {
        return err(e);
      }
    }
  );

  // Tool for the basket app to remove a single item
  registerAuthenticatedTool(server,
    "basket_remove_item",
    "Remove a single order from the basket. The order is discarded permanently. Used by the basket summary app.",
    {
      basketId: z.number().describe("Basket item ID to remove (from get_basket_summary results)"),
    },
    { title: "Remove Basket Item", destructiveHint: true, readOnlyHint: false, openWorldHint: false },
    async ({ basketId }) => {
      try {
        const result = await client.basket.remove(basketId);
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ success: true, result }) }],
        };
      } catch (e: any) {
        return err(e);
      }
    }
  );

  // Tool for the basket app to clear all items
  registerAuthenticatedTool(server,
    "basket_clear_all",
    "Always confirm with the user before calling. Permanently removes every order from the basket. None will be sent. Used by the basket summary app.",
    {},
    { title: "Clear All Basket Items", destructiveHint: true, readOnlyHint: false, openWorldHint: false },
    async () => {
      try {
        const result = await client.basket.clear();
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ success: true, result }) }],
        };
      } catch (e: any) {
        return err(e);
      }
    }
  );

  // Basket summary resource
  registerAppResource(
    server,
    basketSummaryUri,
    basketSummaryUri,
    { mimeType: RESOURCE_MIME_TYPE, _meta: resourceMeta },
    async (): Promise<ReadResourceResult> => {
      const html = await fs.readFile(
        path.join(DIST_DIR, "basket-summary.html"),
        "utf-8"
      );
      return {
        contents: [
          { uri: basketSummaryUri, mimeType: RESOURCE_MIME_TYPE, text: html, _meta: resourceMeta },
        ],
      };
    }
  );

  // ═══════════════════════════════════════════════════════════════════════════
  // IMAGE UPLOAD APP (user picks a file on their device inside the panel)
  // ═══════════════════════════════════════════════════════════════════════════

  const imageUploadUri = "ui://handwrytten/image-upload-v2.html";
  const imageType = z.enum(["cover", "logo"]).describe("'cover' for full-bleed front/back, 'logo' for writing-side logo");

  registerAppTool(
    server,
    "choose_custom_image_file",
    {
      title: "Choose Image File",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description:
        "Open a panel where the user picks a PNG or JPEG file from their own device and uploads it for a custom card design. Use this when the image is a local file rather than a public URL. This tool's result never contains the image ID; follow the nextSteps in the result to get it from the panel after the user confirms the upload. Opening the panel uploads nothing.",
      inputSchema: { imageType },
      _meta: { ui: { resourceUri: imageUploadUri, csp: legacyCsp } },
    },
    async ({ imageType }): Promise<CallToolResult> => ({
      content: [{ type: "text", text: JSON.stringify({ imageType, nextSteps: [
        "Tell the user: \"Choose your image in the panel above and click Upload. Once it says Uploaded, just let me know here.\"",
        "Then stop and wait for the user's reply. This result will never contain the image ID.",
        "When the user says the upload is done, read the upload panel's state or context (use your host's widget or app context tool if it has one). The panel reports a line like \"cover image ID 962421\".",
        "Use that ID as coverId (cover) or as a logo ID (logo) in create_custom_card.",
        "If the panel's state has no image ID, the upload did not finish: ask the user to upload again. Never take an ID from list_custom_images or guess one.",
      ] }) }],
    })
  );

  registerAppTool(
    server,
    "upload_custom_image_file",
    {
      description:
        "Upload an image file the user picked in the image upload panel for use in custom card designs. Accepts base64 PNG or JPEG data up to 10 MB. Returns {id, imageUrl, imageType, raw}.",
      inputSchema: {
        data: z.string().describe("Base64-encoded PNG or JPEG file contents"),
        imageType,
      },
      annotations: { title: "Upload Image File", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ data, imageType }) => {
      try {
        const buffer = Buffer.from(data, "base64");
        if (!buffer.length) throw new Error("The image file is empty.");
        // Same cap the backend applies to URL uploads.
        if (buffer.length > MAX_UPLOAD_BYTES) throw new Error("The image file is larger than 10 MB.");
        const mimeType = imageMimeType(buffer);
        if (mimeType !== "image/png" && mimeType !== "image/jpeg") throw new Error("Only PNG and JPEG images can be uploaded.");

        const form = new FormData();
        form.append("file", new Blob([buffer], { type: mimeType }), mimeType === "image/png" ? "image.png" : "image.jpg");
        form.append("type", imageType);
        const img = await client.customCards.uploadImage({ file: form, imageType });
        return { content: [{ type: "text" as const, text: JSON.stringify(img) }] };
      } catch (e: any) {
        return err(e);
      }
    }
  );

  registerAppResource(
    server,
    imageUploadUri,
    imageUploadUri,
    { mimeType: RESOURCE_MIME_TYPE, _meta: resourceMeta },
    async (): Promise<ReadResourceResult> => {
      const html = await fs.readFile(path.join(DIST_DIR, "image-upload.html"), "utf-8");
      return {
        contents: [
          { uri: imageUploadUri, mimeType: RESOURCE_MIME_TYPE, text: html, _meta: resourceMeta },
        ],
      };
    }
  );
}

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
