import "./lib/error-capture";

import { consumeLastCapturedError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";
import { handleSerametApiRequest } from "./lib/seramet-api";
import type { SerametEnv } from "./lib/seramet-auth";
import type { DurableQueueBatch } from "./server/environment";
import { isPublicDevelopmentRequest, resolveRuntimeConfiguration } from "./server/environment";
import { cloudflareBindings } from "./server/cloudflare-bindings";
import {
  resolveWindowsRuntimeDownloadUrl,
  windowsRuntimeDownloadPath,
} from "./lib/windows-runtime-download";
import { applyDefaultCachePolicy } from "./server/cache-policy";
import { resolveEnvironmentFromBindings } from "./server/runtime-env-resolver";
import {
  handleWorkerQueue,
  scheduleDurableWork,
  type SerametWorkerMessage,
} from "./server/workers";

type ServerEntry = {
  fetch: (request: Request) => Promise<Response> | Response;
};

let serverEntryPromise: Promise<ServerEntry> | undefined;
let lastAssetMissLogAt: number | undefined;

async function getServerEntry(): Promise<ServerEntry> {
  if (!serverEntryPromise) {
    serverEntryPromise = import("@tanstack/react-start/server-entry").then(
      (m) => (m.default ?? m) as ServerEntry,
    );
  }

  return serverEntryPromise;
}

// h3 swallows in-handler throws into a normal 500 Response with body
// {"unhandled":true,"message":"HTTPError"} - try/catch alone never fires for those.
async function normalizeCatastrophicSsrResponse(response: Response): Promise<Response> {
  if (response.status < 500) return response;

  const contentType = response.headers.get("content-type") ?? "";

  if (!contentType.includes("application/json")) {
    return response;
  }

  const body = await response.clone().text();

  if (!isH3SwallowedErrorBody(body)) {
    return response;
  }

  console.error(consumeLastCapturedError() ?? new Error(`h3 swallowed SSR error: ${body}`));

  return new Response(renderErrorPage(), {
    status: 500,
    headers: {
      "content-type": "text/html; charset=utf-8",
    },
  });
}

function isH3SwallowedErrorBody(body: string): boolean {
  try {
    const payload = JSON.parse(body) as {
      unhandled?: unknown;
      message?: unknown;
    };

    return payload.unhandled === true && payload.message === "HTTPError";
  } catch {
    return false;
  }
}

export default {
  async fetch(request: Request, fallbackBindings?: unknown) {
    try {
      const resolvedEnvironment = await resolveServerEnvironment(request, fallbackBindings);

      const pathname = new URL(request.url).pathname;
      if (pathname === "/__seramet/build" && request.method === "GET") {
        const buildId = resolvedEnvironment.SERAMET_BUILD_ID ?? "";
        return secureResponse(
          Response.json(
            { buildId: /^[a-f0-9]{40}$/.test(buildId) ? buildId : null },
            { headers: { "cache-control": "private, no-store" } },
          ),
          resolvedEnvironment,
          false,
        );
      }

      if (pathname === windowsRuntimeDownloadPath && ["GET", "HEAD"].includes(request.method)) {
        return secureResponse(
          new Response(null, {
            status: 302,
            headers: {
              location: await resolveWindowsRuntimeDownloadUrl(),
              "cache-control": "private, no-store",
            },
          }),
          resolvedEnvironment,
          false,
        );
      }

      // Static assets are served before the Worker. A production asset miss must not
      // fall through to SSR and return HTML for a JavaScript or CSS request.
      if (
        resolveRuntimeConfiguration(resolvedEnvironment).productionLike &&
        pathname.startsWith("/assets/") &&
        ["GET", "HEAD"].includes(request.method)
      ) {
        // Bound diagnostics per Worker isolate. Never include URL, query, user or order data.
        const now = Date.now();
        if (lastAssetMissLogAt === undefined || now - lastAssetMissLogAt >= 30_000) {
          lastAssetMissLogAt = now;
          const buildId = resolvedEnvironment.SERAMET_BUILD_ID ?? "";
          console.warn("seramet.frontend.asset_miss", {
            buildId: /^[a-f0-9]{40}$/.test(buildId) ? buildId : null,
          });
        }
        return new Response(null, {
          status: 404,
          headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
        });
      }

      if (pathname.startsWith("/api/seramet")) {
        if (
          !isPublicDevelopmentRequest(request, resolvedEnvironment) &&
          !isAllowedBrowserOrigin(request, resolvedEnvironment)
        ) {
          return secureResponse(
            Response.json(
              {
                ok: false,
                code: "PERMISSION_DENIED",
                message: "Cross-origin mutation denied",
              },
              {
                status: 403,
              },
            ),
            resolvedEnvironment,
            true,
          );
        }

        return secureResponse(
          await handleSerametApiRequest(request, resolvedEnvironment),
          resolvedEnvironment,
          true,
        );
      }

      const handler = await getServerEntry();

      const response = await handler.fetch(request);

      return secureResponse(
        await normalizeCatastrophicSsrResponse(response),
        resolvedEnvironment,
        false,
      );
    } catch (error) {
      console.error(error);

      return new Response(renderErrorPage(), {
        status: 500,
        headers: {
          "content-type": "text/html; charset=utf-8",
          // Error pages skip secureResponse, so they carry the no-store policy themselves.
          "cache-control": "private, no-store",
        },
      });
    }
  },

  async queue(batch: DurableQueueBatch<SerametWorkerMessage>, env: unknown) {
    await handleWorkerQueue(batch, await resolveEnvironmentFromBindings(env));
  },

  async scheduled(_controller: unknown, env: unknown) {
    await scheduleDurableWork(await resolveEnvironmentFromBindings(env));
  },
};

function isAllowedBrowserOrigin(request: Request, env: SerametEnv) {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) {
    return true;
  }

  const origin = request.headers.get("origin");

  if (!origin) return true;

  const requestOrigin = new URL(request.url).origin;

  const allowed = new Set(
    [requestOrigin, env.SERAMET_PUBLIC_ORIGIN, ...(env.SERAMET_ALLOWED_ORIGINS ?? "").split(",")]
      .map((value) => value?.trim().replace(/\/$/, ""))
      .filter((value): value is string => Boolean(value)),
  );

  return allowed.has(origin.replace(/\/$/, ""));
}

async function secureResponse(response: Response, env: SerametEnv, api: boolean) {
  // An accepted WebSocket upgrade carries the socket on the response; rebuilding it would
  // drop the socket, and 101 responses have no body or page headers to secure.
  if (response.status === 101) return response;

  const headers = new Headers(response.headers);

  const productionLike = resolveRuntimeConfiguration(env).productionLike;

  headers.set("x-content-type-options", "nosniff");

  headers.set("referrer-policy", "strict-origin-when-cross-origin");

  headers.set("x-frame-options", "SAMEORIGIN");

  // SPA navigation retains the entry document's policy. Attendance needs same-origin,
  // user-consented foreground location even when entry was through another page.
  headers.set("permissions-policy", "camera=(), microphone=(), geolocation=(self), payment=()");

  // Authenticated and financial reads are never cached unless a handler explicitly opts in.
  applyDefaultCachePolicy(headers, api);

  // connect-src allows only the Seramet Print Bridge port (48777), so pages can reach the
  // bridge but not other local services. Other manual ports work only in development.
  if (productionLike) {
    headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");

    if (!api) {
      const contentType = headers.get("content-type")?.toLowerCase() ?? "";

      if (contentType.includes("text/html")) {
        const nonce = crypto.randomUUID().replace(/-/g, "");

        const buildId = env.SERAMET_BUILD_ID ?? "";
        const html = (await response.text()).replace(/<head(?:\s[^>]*)?>/i, (head) =>
          /^[a-f0-9]{40}$/.test(buildId)
            ? `${head}<meta name="seramet-build-id" content="${buildId}">`
            : head,
        );

        const securedHtml = html.replace(
          /<script(?![^>]*\bnonce=)([^>]*)>/gi,
          `<script nonce="${nonce}"$1>`,
        );

        headers.delete("content-length");

        // connect-src: the till's print bridge (48777) and the Seramet branch service (47821,
        // hub or terminal relay, docs/hybrid/phase-6/POS_HUB_ROUTING.md). Loopback only.

        headers.set(
          "content-security-policy",
          `default-src 'self'; base-uri 'self'; frame-ancestors 'self'; object-src 'none'; form-action 'self'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob: https:; connect-src 'self' http://127.0.0.1:48777 http://localhost:48777 http://127.0.0.1:47821 http://localhost:47821`,
        );

        return new Response(securedHtml, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }

      headers.set(
        "content-security-policy",
        "default-src 'self'; base-uri 'self'; frame-ancestors 'self'; object-src 'none'; form-action 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob: https:; connect-src 'self' http://127.0.0.1:48777 http://localhost:48777 http://127.0.0.1:47821 http://localhost:47821",
      );
    }
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
async function resolveServerEnvironment(
  request: Request,
  fallbackBindings?: unknown,
): Promise<SerametEnv> {
  return resolveEnvironmentFromBindings(cloudflareBindings(request, fallbackBindings));
}
