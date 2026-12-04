import {
  MCP_MISSING_SCOPE_DESCRIPTION,
  MCP_REMOVED_WRITE_DESCRIPTION,
  requestsRemovedMcpWrite,
} from "@ws-model-proxy/auth/agent-scopes";
import { canonicalMcpResource } from "@ws-model-proxy/auth/mcp-config";
import {
  ambiguousAuthorizeParameters,
  modelResourceError,
} from "@ws-model-proxy/auth/model-resource-policy";
import { env } from "@ws-model-proxy/env/server";
import type { MiddlewareHandler } from "hono";

/** Raw HTTP authorization boundary. Every request names exactly one known resource.
 * Model requests belong only to cockpit-code and never mix MCP scopes. Form scopes
 * must be unambiguous before better-call's last-value form parsing.
 * Unsupported methods/media types retain downstream handling. The auth plugin repeats
 * this policy for signed continuations and internal dispatches.
 */

export const MCP_AUTHORIZE_PATH = "/api/auth/oauth2/authorize";

/** Boundary verdict for one authorize request. */
export type AuthorizeBoundaryDecision =
  | "forward"
  | "not-applicable"
  | "invalid-scope"
  | "removed-scope"
  | "invalid-target"
  | "invalid-request";

const FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";
/** better-call getBody allowlist compares the exact base media type. */
function isFormAdmissible(contentType: string | null): boolean {
  return (contentType ?? "").toLowerCase().split(";")[0]?.trim() === FORM_CONTENT_TYPE;
}

function isBlankScope(scope: string | null | undefined): boolean {
  return scope == null || scope.trim().length === 0;
}

/**
 * Whether a requested resource set contains the canonical MCP resource
 * (membership — used for the schema-legitimate list shapes: repeated GET
 * query occurrences).
 */
export function requestedResourcesIncludeCanonical(
  resources: readonly string[],
  baseUrl: string,
): boolean {
  return resources.includes(canonicalMcpResource(baseUrl));
}

function inspectQuery(params: URLSearchParams, baseUrl: string): AuthorizeBoundaryDecision {
  if (ambiguousAuthorizeParameters(params)) return "invalid-request";
  const scopes = params.getAll("scope");
  if (scopes.length === 0 || isBlankScope(scopes[0])) return "invalid-scope";
  if (requestsRemovedMcpWrite(scopes[0])) return "removed-scope";
  if (params.getAll("resource").length !== 1) return "invalid-target";
  const error = modelResourceError(params, baseUrl);
  return error === "invalid_target"
    ? "invalid-target"
    : error === "invalid_scope"
      ? "invalid-scope"
      : "forward";
}

async function inspectFormPost(
  request: Request,
  baseUrl: string,
): Promise<AuthorizeBoundaryDecision> {
  let form: FormData;
  try {
    form = await request.clone().formData();
  } catch {
    return "invalid-request";
  }
  const params = new URLSearchParams();
  for (const [key, value] of form.entries()) {
    params.append(key, value.toString());
  }
  return inspectQuery(params, baseUrl);
}

/**
 * Judge an authorize request's parameter ambiguity, scope and resource without
 * consuming its body. Ambiguity is refused before downstream parsing.
 * `"not-applicable"` means the method/content-type combination is not one
 * the boundary governs — forwarded for Better Auth to answer (415).
 */
export async function inspectAuthorizeRequest(
  request: Request,
  baseUrl: string,
): Promise<AuthorizeBoundaryDecision> {
  // GET only: the provider registers GET/POST handlers, so better-call's
  // findRoute 404s a HEAD authorize request. Judging HEAD here would fire
  // the boundary on a request downstream never serves (L18 applicability:
  // the guard must never be broader than the route it fronts) — HEAD is
  // not-applicable → forwarded → downstream 404.
  if (request.method === "GET") {
    return inspectQuery(new URL(request.url).searchParams, baseUrl);
  }
  if (request.method === "POST") {
    const contentType = request.headers.get("content-type");
    if (!isFormAdmissible(contentType)) return "not-applicable";
    return inspectFormPost(request, baseUrl);
  }
  return "not-applicable";
}

function authorizationErrorBody(error: string, errorDescription: string): Response {
  return new Response(JSON.stringify({ error, error_description: errorDescription }), {
    status: 400,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

/**
 * RFC 6749 §5.2-style error response for the invalid scope: 400,
 * `application/json; charset=utf-8`, no-store (§5.1). Delivered directly to
 * the caller — the caller's redirect_uri is NEVER used (it is unvalidated at
 * this point).
 */
export function invalidAuthorizeScopeResponse(): Response {
  return authorizationErrorBody("invalid_scope", MCP_MISSING_SCOPE_DESCRIPTION);
}

/**
 * RFC 9207/RFC 8707-style error response when the requested resource set is
 * missing or does not include this server's canonical MCP resource. Same
 * local, non-redirecting shape as the scope rejection.
 */
export function invalidAuthorizeTargetResponse(): Response {
  return authorizationErrorBody(
    "invalid_target",
    "The authorization request must name exactly one known resource.",
  );
}

/**
 * RFC 6749 §5.2-style error response for ambiguous parameters or an unparseable body.
 * Same local, non-redirecting shape as the other rejections.
 */
export function invalidAuthorizeRequestResponse(): Response {
  return authorizationErrorBody(
    "invalid_request",
    "The authorization request must contain unambiguous parameters and a valid body.",
  );
}

/** Mounted on `/api/auth/oauth2/authorize` before the Better Auth handler. */
export const mcpAuthorizeScopeGuard: MiddlewareHandler = async (c, next) => {
  if (!env.WMP_MCP_ENABLED) return next();
  // RAW pathname (still percent-encoded): better-call routes on the raw
  // pathname, so an encoded form like `%61uthorize` is NOT this route
  // downstream (404 there) and must not be judged here either. Hono's
  // c.req.path would decode it and wrongly trigger the guard.
  if (new URL(c.req.raw.url).pathname !== MCP_AUTHORIZE_PATH) return next();
  const decision = await inspectAuthorizeRequest(c.req.raw, env.BETTER_AUTH_URL);
  if (decision === "removed-scope")
    return authorizationErrorBody("invalid_scope", MCP_REMOVED_WRITE_DESCRIPTION);
  if (decision === "invalid-scope") return invalidAuthorizeScopeResponse();
  if (decision === "invalid-target") return invalidAuthorizeTargetResponse();
  if (decision === "invalid-request") return invalidAuthorizeRequestResponse();
  return next();
};
