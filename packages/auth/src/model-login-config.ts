/** Built-in native model client. These values never extend registration ceilings. */
export const MODEL_CLIENT_ID = "cockpit-code";
export const MODEL_CLIENT_NAME = "Cockpit Code";
export const MODEL_SCOPE = "models:invoke";
export const MODEL_SCOPES = [MODEL_SCOPE, "offline_access"] as const;
export const MODEL_REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;
export const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
export const DEVICE_LOGIN_SETTING = "deviceLoginEnabled";
export const DEVICE_USER_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
export const MODEL_REDIRECT_URIS = ["http://127.0.0.1/callback", "http://[::1]/callback"];
export function canonicalModelResource(baseUrl: string): string {
  return new URL("/v1", baseUrl).toString();
}
export { machineNameOf } from "@ws-model-proxy/config/model-machine-name";
export function normalizeUserCode(value: string): string {
  return value.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
}
export function displayUserCode(value: string): string {
  return `${value.slice(0, 4)}-${value.slice(4)}`;
}
