export const DEFAULT_APP_NAME = "WS Model Proxy";
export const APP_NAME_MAX_LENGTH = 80;

/**
 * Trims outer whitespace and treats blank values as unset so Zod schemas
 * enforce `APP_NAME_MAX_LENGTH` on the trimmed display name everywhere.
 */
export function normalizeAppNameInput(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Resolves the deployment display name, falling back to `DEFAULT_APP_NAME`. */
export function resolveAppName(value?: string | null): string {
  if (typeof value !== "string") return DEFAULT_APP_NAME;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_APP_NAME;
}
