import { randomInt } from "node:crypto";
import {
  type OAuthExtensionGrantHandler,
  oauthDeviceAuthorization,
} from "@better-auth/oauth-provider";
import prisma from "@ws-model-proxy/db";
import { deviceLoginEnabled, invalidModelGrant } from "./model-grant";
import {
  DEVICE_GRANT_TYPE,
  DEVICE_USER_ALPHABET,
  MODEL_CLIENT_ID,
  machineNameOf,
} from "./model-login-config";
import { oauthPolicyError } from "./model-oauth-policy";

/** Preserve upstream RFC 8628 validation and consumption, adding the durable grant reference. */
export function modelDeviceAuthorization(verificationUri: string) {
  const plugin = oauthDeviceAuthorization({
    expiresIn: "10m",
    interval: "5s",
    deviceCodeLength: 48,
    userCodeLength: 8,
    generateUserCode: () =>
      Array.from(
        { length: 8 },
        () => DEVICE_USER_ALPHABET[randomInt(DEVICE_USER_ALPHABET.length)],
      ).join(""),
    validateClient: (id: string) => id === MODEL_CLIENT_ID,
    verificationUri,
  });
  // oauthDeviceAuthorization's declared options erase its OAuth contribution; the
  // returned runtime grant is the public OAuth extension used by its init hook.
  const grant = plugin.options.grant as NonNullable<typeof plugin.options.grant> & {
    grants: Record<string, OAuthExtensionGrantHandler>;
  };
  if (!grant) throw new Error("OAuth device grant unavailable");
  // Public companion-plugin seam; mutate the shared grant before init registers it.
  const authorize = grant.authorizeRequest;
  grant.authorizeRequest = async (input) => {
    const result = await authorize(input);
    let machineName: unknown;
    const request = input.ctx.request;
    if (
      request?.headers
        .get("content-type")
        ?.toLowerCase()
        .includes("application/x-www-form-urlencoded")
    )
      machineName = new URLSearchParams(await request.clone().text()).get("machine_name");
    else if (request?.headers.get("content-type")?.toLowerCase().includes("application/json")) {
      const raw: unknown = await request.clone().json();
      if (raw && typeof raw === "object" && "machine_name" in raw) machineName = raw.machine_name;
    }
    return (
      result && {
        ...result,
        deviceCodeFields: { ...result.deviceCodeFields, machineName: machineNameOf(machineName) },
      }
    );
  };

  const exchange = grant.grants[DEVICE_GRANT_TYPE];
  grant.grants[DEVICE_GRANT_TYPE] = async (input) => {
    if (!(await deviceLoginEnabled()))
      throw oauthPolicyError("unauthorized_client", "Device login is unavailable for this client.");
    const code: unknown = input.ctx.body?.device_code;
    const row =
      typeof code === "string"
        ? await prisma.deviceCode.findUnique({ where: { deviceCode: code }, select: { id: true } })
        : null;
    if (!exchange) throw new Error("OAuth device exchange unavailable");
    return exchange({
      ...input,
      provider: {
        ...input.provider,
        issueTokens: (params) => {
          if (!row) throw invalidModelGrant();
          return input.provider.issueTokens({ ...params, referenceId: `device:${row.id}` });
        },
      },
    });
  };
  return {
    ...plugin,
    schema: {
      ...plugin.schema,
      deviceCode: {
        ...plugin.schema.deviceCode,
        fields: {
          ...plugin.schema.deviceCode.fields,
          machineName: { type: "string" as const, required: false },
        },
      },
    },
  };
}
