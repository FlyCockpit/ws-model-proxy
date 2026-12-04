import {
  canonicalModelResource,
  MODEL_CLIENT_ID,
  MODEL_SCOPE,
} from "@ws-model-proxy/auth/model-login-config";
import { env } from "@ws-model-proxy/env/server";
import { verifyJwsAccessToken } from "better-auth/oauth2";

const jwksCacheKey = {};
/** Verify locally against the provider's public JWKS; never make an introspection request. */
export async function modelOAuthClaims(token: string, now = new Date()) {
  if (!env.WMP_MCP_ENABLED || token.split(".").length !== 3) return null;
  try {
    const claims = await verifyJwsAccessToken(token, {
      jwksCacheKey,
      jwksFetch: async () => {
        // Invoke the provider locally: its key rotation/grace policy defines the JWKS.
        // The lazy import leaves secret-key-only consumers independent of auth startup.
        const { auth } = await import("@ws-model-proxy/auth");
        return auth.api.getJwks();
      },
      verifyOptions: {
        issuer: new URL("/api/auth", env.BETTER_AUTH_URL).toString(),
        audience: canonicalModelResource(env.BETTER_AUTH_URL),
        requiredClaims: ["exp", "sub", "aud", "client_id"],
        currentDate: now,
      },
    });
    const scopes =
      typeof claims.scope === "string" && claims.scope === claims.scope.trim()
        ? claims.scope.split(" ").filter(Boolean)
        : [];
    if (
      claims.aud !== canonicalModelResource(env.BETTER_AUTH_URL) ||
      claims.client_id !== MODEL_CLIENT_ID ||
      !scopes.includes(MODEL_SCOPE) ||
      scopes.some((scope) => scope !== MODEL_SCOPE && scope !== "offline_access") ||
      typeof claims.wsmp_model_grant !== "string" ||
      !claims.wsmp_model_grant ||
      typeof claims.sub !== "string" ||
      !claims.sub ||
      claims.cnf !== undefined
    )
      return null;
    return { userId: claims.sub, grantId: claims.wsmp_model_grant };
  } catch {
    return null;
  }
}
