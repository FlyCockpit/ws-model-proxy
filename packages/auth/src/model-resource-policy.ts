import { canonicalMcpResource, parseMcpScopes } from "./mcp-config";
import { canonicalModelResource, MODEL_CLIENT_ID, MODEL_SCOPE } from "./model-login-config";

/** Reject first/last-value ambiguity before either HTTP parser can discard it.
 * Resource multiplicity is handled separately as invalid_target. Scope whitespace
 * and machine labels retain their existing parsing/sanitization semantics.
 */
export function ambiguousAuthorizeParameters(params: URLSearchParams): boolean {
  return (
    [
      "client_id",
      "scope",
      "prompt",
      "redirect_uri",
      "machine_name",
      "code_challenge",
      "code_challenge_method",
      "response_type",
      "state",
    ].some((key) => params.getAll(key).length > 1) ||
    params.getAll("client_id").some((value) => value !== value.trim())
  );
}

/** The same policy guards HTTP authorize, signed continuations and device requests. */
export function modelResourceError(
  params: URLSearchParams,
  baseUrl: string,
): "invalid_scope" | "invalid_target" | null {
  const scope = params.get("scope");
  if (!scope?.trim()) return "invalid_scope";
  const scopes = parseMcpScopes(scope);
  const resources = params.getAll("resource");
  if (
    resources.length !== 1 ||
    ![canonicalMcpResource(baseUrl), canonicalModelResource(baseUrl)].includes(resources[0]!)
  )
    return "invalid_target";
  if (resources[0] === canonicalModelResource(baseUrl)) {
    if (params.get("client_id") !== MODEL_CLIENT_ID) return "invalid_target";
    if (
      !scopes.includes(MODEL_SCOPE) ||
      !scopes.includes("offline_access") ||
      scopes.some((value) => value !== MODEL_SCOPE && value !== "offline_access")
    )
      return "invalid_scope";
  } else if (scopes.includes(MODEL_SCOPE) || params.get("client_id") === MODEL_CLIENT_ID)
    return "invalid_scope";
  return null;
}
