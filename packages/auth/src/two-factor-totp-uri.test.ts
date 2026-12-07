import { createHmac } from "node:crypto";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createAuthMiddleware } from "better-auth/api";
import { twoFactor } from "better-auth/plugins";
import { describe, expect, it } from "vitest";
import {
  enforceTwoFactorIssuerOnBeforeHook,
  formatTwoFactorTotpUri,
  resolveTwoFactorIssuer,
  resolveTwoFactorLogoUrl,
  rewriteTwoFactorTotpUriResponse,
  TWO_FACTOR_LOGO_PATH,
} from "./two-factor-totp-uri";

const TEST_SECRET = "two-factor-totp-uri-unit-test-secret-0123456789";

function decodeBase32(encoded: string): Uint8Array {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const cleaned = encoded.toUpperCase().replace(/=+$/u, "").replace(/\s+/gu, "");
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of cleaned) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) throw new Error(`invalid base32 char: ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(bytes);
}

function totpCode(secretBytes: Uint8Array, atMs = Date.now()): string {
  const counter = BigInt(Math.floor(atMs / 1000 / 30));
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(counter, 0);
  const digest = createHmac("sha1", secretBytes).update(msg).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff);
  return String(binary % 1_000_000).padStart(6, "0");
}

function createRealTwoFactorAuth(options: {
  displayName?: string;
  baseUrl?: string;
  appOrigin?: string;
  db?: Record<string, Record<string, unknown>[]>;
}) {
  const db: Record<string, Record<string, unknown>[]> = options.db ?? {
    user: [],
    account: [],
    session: [],
    verification: [],
    twoFactor: [],
  };
  const baseUrl = options.baseUrl ?? "https://proxy.example.com";
  const issuer = resolveTwoFactorIssuer(options.displayName);
  const imageUrl = resolveTwoFactorLogoUrl({
    appOrigin: options.appOrigin,
    baseUrl,
  });

  const auth = betterAuth({
    appName: issuer,
    baseURL: baseUrl,
    secret: TEST_SECRET,
    database: memoryAdapter(db),
    rateLimit: { enabled: false },
    logger: { disabled: true },
    emailAndPassword: {
      enabled: true,
      password: {
        hash: async (password) => `fast:${password}`,
        verify: async ({ hash, password }) => hash === `fast:${password}`,
      },
    },
    plugins: [
      twoFactor({
        issuer,
      }),
    ],
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        enforceTwoFactorIssuerOnBeforeHook(ctx, issuer);
      }),
      after: createAuthMiddleware(async (ctx) => {
        return rewriteTwoFactorTotpUriResponse(ctx, { issuer, imageUrl });
      }),
    },
  });

  return { auth, db, issuer, imageUrl };
}

async function signUpAndSignIn(
  auth: ReturnType<typeof createRealTwoFactorAuth>["auth"],
  email: string,
  password: string,
): Promise<string> {
  await auth.api.signUpEmail({ body: { email, password, name: "Alice" } });
  const signIn = await auth.api.signInEmail({ body: { email, password }, asResponse: true });
  expect(signIn.status).toBe(200);
  return signIn.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
}

describe("resolveTwoFactorIssuer", () => {
  it("defaults to the product name when unset or blank", () => {
    expect(resolveTwoFactorIssuer()).toBe("WS Model Proxy");
    expect(resolveTwoFactorIssuer(null)).toBe("WS Model Proxy");
    expect(resolveTwoFactorIssuer("")).toBe("WS Model Proxy");
    expect(resolveTwoFactorIssuer("   ")).toBe("WS Model Proxy");
  });

  it("preserves custom display names while stripping colons and control characters", () => {
    expect(resolveTwoFactorIssuer("Acme Model Hub")).toBe("Acme Model Hub");
    expect(resolveTwoFactorIssuer("  Acme & Co / Models  ")).toBe("Acme & Co / Models");
    expect(resolveTwoFactorIssuer("Acme: Model Proxy")).toBe("Acme Model Proxy");
    expect(resolveTwoFactorIssuer("Foo:Bar:Baz")).toBe("Foo Bar Baz");
    expect(resolveTwoFactorIssuer("Acme\r\n\tProxy\u0000")).toBe("Acme Proxy");
    expect(resolveTwoFactorIssuer(":::")).toBe("WS Model Proxy");
  });
});

describe("resolveTwoFactorLogoUrl", () => {
  it("builds the 512px PNG URL from BETTER_AUTH_URL and prefers CORS_ORIGIN", () => {
    expect(resolveTwoFactorLogoUrl({ baseUrl: "https://proxy.example.com" })).toBe(
      `https://proxy.example.com${TWO_FACTOR_LOGO_PATH}`,
    );
    expect(
      resolveTwoFactorLogoUrl({
        appOrigin: "https://app.example.com",
        baseUrl: "https://api.example.com",
      }),
    ).toBe("https://app.example.com/pwa-512x512.png");
    expect(resolveTwoFactorLogoUrl({ baseUrl: "http://localhost:3000/some/path?x=1" })).toBe(
      "http://localhost:3000/pwa-512x512.png",
    );
  });

  it("ignores missing, credentialed, or non-http origins", () => {
    expect(resolveTwoFactorLogoUrl({})).toBeUndefined();
    expect(resolveTwoFactorLogoUrl({ baseUrl: "javascript:alert(1)" })).toBeUndefined();
    expect(
      resolveTwoFactorLogoUrl({
        appOrigin: "https://user:pass@evil.example.com",
        baseUrl: "https://proxy.example.com",
      }),
    ).toBe("https://proxy.example.com/pwa-512x512.png");
  });
});

describe("formatTwoFactorTotpUri", () => {
  it("formats default issuer, label, and URL-encoded image without plus spaces", () => {
    const uri = formatTwoFactorTotpUri(
      "otpauth://totp/Better%20Auth:alice%40example.com?secret=JBSWY3DPEHPK3PXP&digits=6&period=30&issuer=Better%20Auth",
      {
        issuer: "WS Model Proxy",
        imageUrl: "https://proxy.example.com/pwa-512x512.png",
      },
    );

    expect(uri).toBe(
      "otpauth://totp/WS%20Model%20Proxy:alice%40example.com" +
        "?secret=JBSWY3DPEHPK3PXP&digits=6&period=30" +
        "&issuer=WS%20Model%20Proxy" +
        "&image=https%3A%2F%2Fproxy.example.com%2Fpwa-512x512.png",
    );
    expect(uri).not.toContain("+");

    const parsed = new URL(uri);
    expect(parsed.searchParams.get("secret")).toBe("JBSWY3DPEHPK3PXP");
    expect(parsed.searchParams.get("issuer")).toBe("WS Model Proxy");
    expect(parsed.searchParams.get("image")).toBe("https://proxy.example.com/pwa-512x512.png");
  });

  it("handles custom names with special chars/colons and replaces existing params", () => {
    const uri = formatTwoFactorTotpUri(
      "otpauth://totp/slug%3Aalice%2Bops%40example.com?secret=ABCDEF234567&ISSUER=slug&image=https%3A%2F%2Fold.example%2Ficon.png&algorithm=SHA1",
      {
        issuer: "Acme: Models & AI (Prod)",
        imageUrl: "https://models.acme.test:8443/pwa-512x512.png",
      },
    );

    expect(uri).toBe(
      "otpauth://totp/Acme%20Models%20%26%20AI%20(Prod):alice%2Bops%40example.com" +
        "?secret=ABCDEF234567&algorithm=SHA1" +
        "&issuer=Acme%20Models%20%26%20AI%20(Prod)" +
        "&image=https%3A%2F%2Fmodels.acme.test%3A8443%2Fpwa-512x512.png",
    );
    const parsed = new URL(uri);
    expect(parsed.searchParams.getAll("issuer")).toEqual(["Acme Models & AI (Prod)"]);
    expect(parsed.searchParams.getAll("image")).toEqual([
      "https://models.acme.test:8443/pwa-512x512.png",
    ]);
  });

  it("handles bare accounts, issuer-only labels, omitted images, and non-totp URIs safely", () => {
    expect(
      formatTwoFactorTotpUri("otpauth://totp/alice%40example.com?secret=ABC", {
        issuer: "WS Model Proxy",
      }),
    ).toBe(
      "otpauth://totp/WS%20Model%20Proxy:alice%40example.com?secret=ABC&issuer=WS%20Model%20Proxy",
    );

    expect(
      formatTwoFactorTotpUri(
        "otpauth://totp/WS%20Model%20Proxy?secret=ABC&issuer=WS%20Model%20Proxy",
        {
          issuer: "WS Model Proxy",
          imageUrl: "https://proxy.example.com/pwa-512x512.png",
        },
      ),
    ).toBe(
      "otpauth://totp/WS%20Model%20Proxy?secret=ABC&issuer=WS%20Model%20Proxy&image=https%3A%2F%2Fproxy.example.com%2Fpwa-512x512.png",
    );

    expect(
      formatTwoFactorTotpUri("otpauth://hotp/foo:bar?secret=ABC", {
        issuer: "WS Model Proxy",
      }),
    ).toBe("otpauth://hotp/foo:bar?secret=ABC");

    expect(formatTwoFactorTotpUri("not-a-uri", { issuer: "WS Model Proxy" })).toBe("not-a-uri");
  });
});

describe("Better Auth twoFactor integration", { timeout: 20_000 }, () => {
  it("applies default name and image param on enable and get-totp-uri (API + HTTP)", async () => {
    const { auth } = createRealTwoFactorAuth({ baseUrl: "https://proxy.example.com" });
    const password = "correct-horse-battery-staple";
    const cookie = await signUpAndSignIn(auth, "alice@example.com", password);

    const enabled = await auth.api.enableTwoFactor({
      body: { password, method: "totp" },
      headers: { cookie },
    });
    if (enabled.method !== "totp") throw new Error("expected totp response");

    expect(enabled.totpURI).toContain("otpauth://totp/WS%20Model%20Proxy:alice%40example.com?");
    expect(enabled.totpURI).toContain("issuer=WS%20Model%20Proxy");
    expect(enabled.totpURI).toContain("image=https%3A%2F%2Fproxy.example.com%2Fpwa-512x512.png");
    expect(enabled.totpURI).not.toContain("+");

    const fromApi = await auth.api.getTOTPURI({
      body: { password },
      headers: { cookie },
    });
    expect(fromApi.totpURI).toBe(enabled.totpURI);

    const fromHttp = await auth.handler(
      new Request("https://proxy.example.com/api/auth/two-factor/get-totp-uri", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://proxy.example.com",
          cookie,
        },
        body: JSON.stringify({ password }),
      }),
    );
    expect(fromHttp.status).toBe(200);
    const httpJson = (await fromHttp.json()) as { totpURI: string };
    expect(httpJson.totpURI).toBe(enabled.totpURI);
  });

  it("uses custom sanitized name, uses CORS_ORIGIN for image, and rejects overrides", async () => {
    const { auth } = createRealTwoFactorAuth({
      displayName: "  Acme: Models & Proxy  ",
      baseUrl: "https://api.acme.example",
      appOrigin: "https://app.acme.example",
    });
    const password = "custom-issuer-password-123";
    const cookie = await signUpAndSignIn(auth, "ops@acme.example", password);

    const httpEnable = await auth.handler(
      new Request("https://api.acme.example/api/auth/two-factor/enable", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://api.acme.example",
          cookie,
        },
        body: JSON.stringify({
          password,
          method: "totp",
          issuer: "spoofed-slug",
        }),
      }),
    );
    expect(httpEnable.status).toBe(200);
    const body = (await httpEnable.json()) as { method: string; totpURI: string };
    expect(body.method).toBe("totp");
    expect(body.totpURI).toContain(
      "otpauth://totp/Acme%20Models%20%26%20Proxy:ops%40acme.example?",
    );
    expect(body.totpURI).toContain("issuer=Acme%20Models%20%26%20Proxy");
    expect(body.totpURI).toContain("image=https%3A%2F%2Fapp.acme.example%2Fpwa-512x512.png");
    expect(body.totpURI).not.toContain("spoofed-slug");
    expect(body.totpURI).not.toContain("Better%20Auth");

    const parsed = new URL(body.totpURI);
    expect(parsed.searchParams.get("issuer")).toBe("Acme Models & Proxy");
    expect(parsed.searchParams.get("image")).toBe("https://app.acme.example/pwa-512x512.png");
  });

  it("keeps completed enrolments working after rename and passes errors through", async () => {
    const sharedDb: Record<string, Record<string, unknown>[]> = {
      user: [],
      account: [],
      session: [],
      verification: [],
      twoFactor: [],
    };
    const email = "legacy@example.com";
    const password = "legacy-enrolment-password-123";

    // Complete enrollment under an earlier issuer label.
    const oldInstance = createRealTwoFactorAuth({
      displayName: "Old Proxy Name",
      baseUrl: "https://proxy.example.com",
      db: sharedDb,
    });
    const initialCookie = await signUpAndSignIn(oldInstance.auth, email, password);
    const enabled = await oldInstance.auth.api.enableTwoFactor({
      body: { password, method: "totp" },
      headers: { cookie: initialCookie },
    });
    if (enabled.method !== "totp") throw new Error("expected totp response");
    const secret = new URL(enabled.totpURI).searchParams.get("secret");
    if (!secret) throw new Error("expected secret in totpURI");
    const secretBytes = decodeBase32(secret);

    const initialVerify = await oldInstance.auth.api.verifyTOTP({
      body: { code: totpCode(secretBytes) },
      headers: { cookie: initialCookie },
      asResponse: true,
    });
    expect(initialVerify.status).toBe(200);
    expect(sharedDb.user?.[0]?.twoFactorEnabled).toBe(true);

    // Sign in and complete the 2FA challenge under a newly configured display name.
    const newInstance = createRealTwoFactorAuth({
      displayName: "New Proxy Name",
      baseUrl: "https://proxy.example.com",
      db: sharedDb,
    });
    const signInChallenge = await newInstance.auth.api.signInEmail({
      body: { email, password },
      asResponse: true,
    });
    expect(signInChallenge.status).toBe(200);
    const challengeCookie = signInChallenge.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    expect(challengeCookie).toContain("two_factor=");

    const verifiedLogin = await newInstance.auth.api.verifyTOTP({
      body: { code: totpCode(secretBytes) },
      headers: { cookie: challengeCookie },
      asResponse: true,
    });
    expect(verifiedLogin.status).toBe(200);
    const liveSessionCookie = verifiedLogin.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .filter((pair): pair is string => !!pair && !pair.endsWith("="))
      .join("; ");
    expect(liveSessionCookie).toContain("session_token=");

    // Wrong password on an authenticated session returns 400 (not 401) and passes
    // cleanly through the after hook without rewriting or crashing.
    const wrongPassword = await newInstance.auth.handler(
      new Request("https://proxy.example.com/api/auth/two-factor/get-totp-uri", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://proxy.example.com",
          cookie: liveSessionCookie,
        },
        body: JSON.stringify({ password: "wrong-password" }),
      }),
    );
    expect(wrongPassword.status).toBe(400);
  });
});
