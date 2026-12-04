import prisma from "@ws-model-proxy/db";
import {
  canonicalModelResource,
  DEVICE_GRANT_TYPE,
  MODEL_CLIENT_ID,
  MODEL_CLIENT_NAME,
  MODEL_REDIRECT_URIS,
  MODEL_SCOPES,
} from "./model-login-config";

/** Configuration is authoritative; no other client's registration can widen this client. */
export async function seedModelClient(baseUrl: string) {
  const resourceId = canonicalModelResource(baseUrl);
  await prisma.$transaction(async (tx) => {
    const config = {
      name: MODEL_CLIENT_NAME,
      disabled: false,
      clientSecret: null,
      userId: null,
      tokenEndpointAuthMethod: "none",
      applicationType: "native",
      requirePKCE: true,
      skipConsent: false,
      scopes: [...MODEL_SCOPES],
      redirectUris: MODEL_REDIRECT_URIS,
      grantTypes: ["authorization_code", "refresh_token", DEVICE_GRANT_TYPE],
      responseTypes: ["code"],
      dpopBoundAccessTokens: false,
    };
    await tx.oauthClient.upsert({
      where: { clientId: MODEL_CLIENT_ID },
      create: { clientId: MODEL_CLIENT_ID, ...config, contacts: [], postLogoutRedirectUris: [] },
      update: config,
    });
    // The resource seed runs during provider initialization. Refuse startup if it failed.
    const resource = await tx.oauthResource.findUnique({
      where: { identifier: resourceId },
      select: { id: true },
    });
    if (!resource) throw new Error("Model OAuth resource unavailable");
    await tx.oauthClientResource.deleteMany({
      where: { clientId: MODEL_CLIENT_ID, resourceId: { not: resourceId } },
    });
    await tx.oauthClientResource.upsert({
      where: { clientId_resourceId: { clientId: MODEL_CLIENT_ID, resourceId } },
      create: { clientId: MODEL_CLIENT_ID, resourceId },
      update: {},
    });
  });
}
