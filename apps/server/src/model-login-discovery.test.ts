import { describe, expect, it, vi } from "vitest";

vi.mock("@ws-model-proxy/env/server", () => ({
  env: { BETTER_AUTH_URL: "https://proxy.example.test" },
}));

import { Hono } from "hono";
import { createMcpOauthFlagGate, deviceLoginBoundary } from "./mcp-oauth-route-match.js";
import {
  createModelLoginDiscoveryHandler,
  MODEL_LOGIN_DISCOVERY_PATH,
  modelLoginDocument,
} from "./model-login-discovery.js";

describe("model-login discovery", () => {
  it("matches the external document and leaves the node enrollment document separate", () => {
    expect(modelLoginDocument("https://proxy.example.test", true, true)).toEqual({
      service: "wsmp-model-api",
      version: 1,
      origin: "https://proxy.example.test",
      modelApiBaseUrl: "https://proxy.example.test/v1",
      oauth: {
        issuer: "https://proxy.example.test/api/auth",
        authorizationServerMetadataUrl:
          "https://proxy.example.test/.well-known/oauth-authorization-server/api/auth",
        clientId: "cockpit-code",
        resource: "https://proxy.example.test/v1",
        scopes: ["models:invoke", "offline_access"],
        loopbackRedirectPath: "/callback",
        deviceAuthorization: true,
        verificationUri: "https://proxy.example.test/device",
      },
    });
  });
  it("advertises the kill switch and admin device toggle", () => {
    expect(modelLoginDocument("https://proxy.example.test", false, true).oauth).toBeNull();
    expect(
      modelLoginDocument("https://proxy.example.test", true, false).oauth?.deviceAuthorization,
    ).toBe(false);
  });
});

describe("reserved HTTP login boundaries", () => {
  it("serves the marker without cookies and without caching, including when OAuth is off", async () => {
    const app = new Hono();
    app.all(
      MODEL_LOGIN_DISCOVERY_PATH,
      createModelLoginDiscoveryHandler({
        origin: "https://proxy.example.test",
        oauthEnabled: false,
        deviceEnabled: async () => {
          throw new Error("must not read a disabled provider");
        },
      }),
    );
    const response = await app.request(MODEL_LOGIN_DISCOVERY_PATH, {
      headers: { cookie: "session=ignored" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(await response.json()).toMatchObject({ oauth: null });
    expect(await (await app.request(MODEL_LOGIN_DISCOVERY_PATH, { method: "HEAD" })).text()).toBe(
      "",
    );
    const post = await app.request(MODEL_LOGIN_DISCOVERY_PATH, { method: "POST" });
    expect(post.status).toBe(405);
  });
  it("closes every upstream session device endpoint before a downstream handler", async () => {
    const app = new Hono();
    app.use("*", deviceLoginBoundary);
    app.all("*", (c) => c.text("provider"));
    for (const path of [
      "/api/auth/device",
      "/api/auth/device/approve",
      "/api/auth/device/deny",
      "/api/auth/device/token",
    ])
      for (const method of ["GET", "POST", "OPTIONS"])
        expect((await app.request(path, { method })).status).toBe(404);
    expect((await app.request("/api/auth/device/code", { method: "POST" })).status).toBe(200);
  });
  it("keeps device OAuth closed while the provider is disabled", async () => {
    const app = new Hono();
    app.use("*", createMcpOauthFlagGate({ enabled: () => false }));
    app.all("*", (c) => c.text("provider"));
    for (const method of ["GET", "POST", "OPTIONS"])
      expect((await app.request("/api/auth/device/code", { method })).status).toBe(404);
  });
});
