/** Self-reported display text, limited by Unicode code points on every surface. */
export function machineNameOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim();
  return Array.from(clean).slice(0, 64).join("") || null;
}
