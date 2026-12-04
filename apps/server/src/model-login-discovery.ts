import {
  canonicalModelResource,
  MODEL_CLIENT_ID,
  MODEL_SCOPES,
} from "@ws-model-proxy/auth/model-login-config";
import type { MiddlewareHandler } from "hono";
export const MODEL_LOGIN_DISCOVERY_PATH = "/.well-known/wsmp-model-api";
export function modelLoginDocument(origin: string, oauthEnabled: boolean, deviceEnabled: boolean) {
  return {
    service: "wsmp-model-api",
    version: 1,
    origin,
    modelApiBaseUrl: canonicalModelResource(origin),
    oauth: oauthEnabled
      ? {
          issuer: new URL("/api/auth", origin).toString(),
          authorizationServerMetadataUrl: new URL(
            "/.well-known/oauth-authorization-server/api/auth",
            origin,
          ).toString(),
          clientId: MODEL_CLIENT_ID,
          resource: canonicalModelResource(origin),
          scopes: [...MODEL_SCOPES],
          loopbackRedirectPath: "/callback",
          deviceAuthorization: deviceEnabled,
          verificationUri: new URL("/device", origin).toString(),
        }
      : null,
  };
}

export function createModelLoginDiscoveryHandler(options: {
  origin: string;
  oauthEnabled: boolean;
  deviceEnabled: () => Promise<boolean>;
}): MiddlewareHandler {
  return async (c) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD")
      return new Response(null, {
        status: 405,
        headers: { allow: "GET, HEAD", "cache-control": "no-store" },
      });
    const document = modelLoginDocument(
      options.origin,
      options.oauthEnabled,
      options.oauthEnabled && (await options.deviceEnabled()),
    );
    return new Response(c.req.method === "HEAD" ? null : JSON.stringify(document), {
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  };
}
