import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { nodeToServerControlFrameSchema, serverToNodeControlFrameSchema } from "../frames.js";
import { currentRelayProtocolVersion } from "./current-protocol.js";
import * as frozen from "./v1.js";
import {
  helloCoreSchema,
  helloOkSchema,
  updateChannelNodeSchema,
  updateChannelServerSchema,
} from "./v1.js";

const root = fileURLToPath(
  new URL("../../../../cli/tests/fixtures/update-channel-v1/", import.meta.url),
);
const hashes: Record<string, string> = {
  "node-to-server/agent.update.progress-refused.json":
    "860237ed3be8b7018ee78d128708234bc410d8dc86653d0fa98634adff658de4",
  "node-to-server/agent.update.progress-version.json":
    "b58282b646466274700d1235f4566bd9de497fc87c70175b86a969fbc3093ebe",
  "node-to-server/agent.update.progress.json":
    "ea36369ba7ef0f6de6c2bc897a3b72af9000987227f8304d93b8cf29a671642c",
  "node-to-server/heartbeat.json":
    "b4d5dd9d0e9602d618d93326478e05c76f0390e9d3d7474330c0ace2ed45fd7e",
  "node-to-server/hello-relay-only.json":
    "d69edc0ee8acb101526baa6c451d105db03d65c0665d9e6cef3b729b3a60e3e7",
  "node-to-server/hello-self-update.json":
    "a5813a13af5debd16969485cbd3262231fd800092064ae7d44e23eb828286045",
  "node-to-server/hello-windows.json":
    "d5f0c50c858a42fe8981973b670badee599e5917a2cf136564b3a363ee0aa482",
  "node-to-server/hello.json": "31e39b66833f2ede84bfb64efd797af04fe4c91eed0798c6b0840dc44f3634aa",
  "node-to-server/node.state.json":
    "a1faf0ac3f089b524443a4e45347211ea57cdae12df6b54ff66a327696351408",
  "server-to-node/agent.update.ack.json":
    "fba3b7677f961fc73388285318bfb1cd1f465464f89382ba3f9a96389fc4219b",
  "server-to-node/agent.update.json":
    "692bc9649b09b8a4fc226d474fc7707ba56c3a78ce8db2c1fee03ea0ad76b1b6",
  "server-to-node/heartbeat.pong.json":
    "d15c1e735e7ea49dee2de87bd1cc84f5253cf026261f5ef0c8e84268b6f4bb4b",
  "server-to-node/hello.challenge.json":
    "061868cf12203acc1182cef02fdb6213d5fcaf9aa1373566488d60043b030734",
  "server-to-node/hello.ok-update-only.json":
    "cf193fab6f99a084593fab1a0861170e0191c877ad8ecdb20aeb07dde8ba5f5f",
  "server-to-node/hello.ok.json":
    "c8154c8cee6dd24b569f3f6062df95ee28fa9f606bd4ffea28eab37b4846e047",
  "server-to-node/protocol.error.json":
    "b8c8921a5e7cb288784c1aebf7bd89a8616166a883bb8688f6584c4ed5e3b6c3",
  "server-to-node/trust.lower.json":
    "92e79c2f5c8c2496007c5b520ef7590fff47c0ec5942d812b48f3deab3e6ca61",
};
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}
describe("update channel v1 frozen fixtures", () => {
  it("pins the SHA-256 of every file; follow docs/update-channel.md before changing fixtures", () => {
    const actual = Object.fromEntries(
      files(root)
        .sort()
        .map((file) => [
          file.slice(root.length),
          createHash("sha256").update(readFileSync(file)).digest("hex"),
        ]),
    );
    expect(actual, "Frozen update-channel-v1 bytes changed. See docs/update-channel.md.").toEqual(
      hashes,
    );
  });
  it.each(Object.keys(hashes))("parses %s with the frozen contract", (file) => {
    const schema = file.startsWith("node-to-server/")
      ? updateChannelNodeSchema
      : updateChannelServerSchema;
    expect(schema.safeParse(JSON.parse(readFileSync(join(root, file), "utf8")))).toMatchObject({
      success: true,
    });
  });
  it("ignores unknown hello fields while retaining the authentication and update bounds", () => {
    const hello = helloCoreSchema.parse(
      JSON.parse(readFileSync(join(root, "node-to-server/hello.json"), "utf8")),
    );
    expect(
      helloCoreSchema.parse({
        ...hello,
        obsolete: true,
        node: { ...hello.node, obsolete: [], build: { ...hello.node.build, obsolete: "ignored" } },
        trust: { ...hello.trust, obsolete: true },
        features: {
          selfUpdate: { ...hello.features.selfUpdate, obsolete: [] },
          terminals: "ignored",
        },
      }),
    ).toEqual(hello);
    for (const node of [
      { ...hello.node, identitySignature: "bad" },
      { ...hello.node, terminalPublicKey: "bad" },
      { ...hello.node, build: { ...hello.node.build, target: "" } },
      { ...hello.node, hostname: "x".repeat(1025) },
    ])
      expect(helloCoreSchema.safeParse({ ...hello, node }).success).toBe(false);
    expect(helloCoreSchema.safeParse({ ...hello, features: {} }).success).toBe(false);
    expect(
      helloCoreSchema.safeParse({ ...hello, trust: { value: "relay", frozen: false } }).success,
    ).toBe(false);
  });
  it("pairs the additive hello.ok fields and forbids definition sync for update-only", () => {
    const hello = {
      type: "hello.ok",
      id: "h",
      nodeId: "node",
      protocolVersion: "4.0",
      definitionSync: "none",
    };
    expect(helloOkSchema.safeParse(hello).success).toBe(true);
    expect(helloOkSchema.safeParse({ ...hello, access: "update_only" }).success).toBe(false);
    expect(helloOkSchema.safeParse({ ...hello, serverProtocolVersion: "5.0" }).success).toBe(false);
    expect(
      helloOkSchema.safeParse({ ...hello, access: "full", serverProtocolVersion: "5.0" }).success,
    ).toBe(false);
    expect(
      helloOkSchema.safeParse({
        ...hello,
        access: "update_only",
        serverProtocolVersion: "5.0",
        definitionSync: "expect",
      }).success,
    ).toBe(false);
  });
});

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, entry]) => [key, stable(entry)]),
    );
  return value;
}

describe("frozen v1 schemas", () => {
  it("pins every JSON Schema; see docs/update-channel.md before changing the contract", () => {
    const actual = Object.fromEntries(
      Object.entries(frozen).flatMap(([name, schema]) => {
        if (!(schema instanceof z.ZodType)) return [];
        return [
          [
            name,
            createHash("sha256")
              .update(JSON.stringify(stable(z.toJSONSchema(schema))))
              .digest("hex"),
          ],
        ];
      }),
    );
    expect(actual, "Frozen v1 schema changed. See docs/update-channel.md.").toEqual(SCHEMA_HASHES);
  });
  // Every relay 4.0 frame of the channel is also a current 4.0 frame; only the update-only
  // `hello.ok` exists solely in the frozen channel (full sessions never carry `access`).
  const updateOnlyOnly = "server-to-node/hello.ok-update-only.json";
  it.each(Object.keys(hashes))("current relay 4.0 agrees on %s", (file) => {
    expect(currentRelayProtocolVersion()).toBe("4.0");
    const schema = file.startsWith("node-to-server/")
      ? nodeToServerControlFrameSchema
      : serverToNodeControlFrameSchema;
    const parsed = schema.safeParse(JSON.parse(readFileSync(join(root, file), "utf8")));
    expect(parsed.success).toBe(file !== updateOnlyOnly);
  });
  it.each([
    { version: "01.0.0" },
    { rollbackAfterSecs: 29 },
    { rollbackAfterSecs: 601 },
    { rollbackAfterSecs: 30.5 },
    { sha256: "A".repeat(64) },
    { artifactUrl: "http://artifacts.example.com/wsmp.tar.xz" },
    { force: undefined },
  ])("refuses invalid update vector %j", (change) => {
    const frame = JSON.parse(readFileSync(join(root, "server-to-node/agent.update.json"), "utf8"));
    expect(frozen.agentUpdateFrameSchema.safeParse({ ...frame, ...change }).success).toBe(false);
  });
  it("refuses unknown enums and missing required fields in either direction", () => {
    const progress = JSON.parse(
      readFileSync(join(root, "node-to-server/agent.update.progress.json"), "utf8"),
    );
    for (const change of [
      { phase: "future" },
      { updateId: undefined },
      { phase: "refused", reason: "future" },
    ])
      expect(
        frozen.agentUpdateProgressFrameSchema.safeParse({ ...progress, ...change }).success,
      ).toBe(false);
    expect(
      frozen.protocolErrorSchema.safeParse({
        type: "protocol.error",
        failure: "protocol_error",
        code: "future",
        message: "Update.",
        supportedVersions: ["4.0"],
      }).success,
    ).toBe(false);
  });
});

const SCHEMA_HASHES = {
  agentReleaseVersionSchema: "fb61799e584f6f873c1a3f75f16cad86e92578ca55ef435bb71a9ee5d5c6db64",
  agentUpdateAckFrameSchema: "7930dedd6739b15a28c0c7f00dba18e8a501c1e27e1f4c9fe93a435ea5fac047",
  agentUpdateFrameSchema: "5e379a87aca517ee63ec2b267419d42c1512da7bd2383fd377deff639e06d3da",
  agentUpdateProgressFrameSchema:
    "5cff21034859d419dd4647a83c9eb6d3697951e9bdf99b4b63cad8228a05b727",
  base64Url16Schema: "f2cbaf571c436268aa0b8d744e41091251b5d771bf13fc4de4f9ace6572f46b2",
  heartbeatPongSchema: "14f70c7e270bac8c37c7d67525fb28ddea4a7c15a38effedba79365a7d4e7b82",
  heartbeatSchema: "0e7d375ae112433af64a649f15c992219f04a3f972f32279eb9fc4687eaef193",
  helloChallengeSchema: "4273390d864741e03a5880c53701f85ecde093369cf7ecccab31a380b817afaf",
  helloCoreSchema: "9fde68c84df43bc0ac7d66d7f926d1e6971f3ad071ef197c9260802c14942f19",
  helloOkSchema: "dc6a229f1f0a62d467168be0eea5e1b022da7d914f5fb4e99e6778f857606393",
  nodeBuildSchema: "e918501cba4ed49cf5eea846debc7cd2c3580ac63e4ac3319528dc298239348a",
  nodeEnvironmentSchema: "728e109d9a87c5e4ab5ab4772c2c30b491ade9b5aa5348be2a20ccfc6482d839",
  nodeSelfUpdateSchema: "1420cdbccb35133803557a1357b0ad40e5d6a2d04fb6a5e4f3a22c43ef1f5570",
  nodeStateCoreSchema: "4dd672d957670a5240658ec06e3307b01c682f0f819a51d1f32a60fcaaea8396",
  nodeTrustStateSchema: "9647d37fcd4c667d1d8c47e70d6bc1f049f8ed8bec77713b61d00f3487af1cdd",
  p256PublicKeySchema: "c9e0a3915a5a67ec3611a89ee1c6ddd407a931794bff81185e7051fa32281692",
  p256SignatureSchema: "ff7bf25f860798459f831e9b3077b5373cc959ca28702f544683334890b65725",
  protocolErrorSchema: "d1b5183729d436cc3a8ccf3446fcfbc6b44adf2004ece938bbbbcadbd936878f",
  protocolVersionSchema: "234f8cbe0e9997c5f52b8d3af0824aa60a1a56b62ab14de8a959494024ad5344",
  relayIdSchema: "2ecaadbc1f2b0c3e45c7d4f43b92628abe0ae08dd75598a4b36fde9d533d17f4",
  rowIdSchema: "3c5be7198280ac986246972ea57551b667751e928b87411c00c0aceb53558ea1",
  sha256HexSchema: "6519bc80d5c0059fc28312798096d4c1871a051dedb140aa256c8d47c55106c9",
  trustLowerSchema: "33932bf20302e019d8830b9b63b6c4d17e1034087a956132b9b47e02798bd314",
  updateChannelNodeSchema: "ba0cd04a0b3388110ecc26816be55e82a9d4d1e16dfd6a9fc67cfc8bae25c7f0",
  updateChannelServerSchema: "f43d65c8e0e123403feff2e8997e39207896696598d410b64b2d2240f115c6bd",
};

// These vectors pin executable constraints that the JSON Schema hashes cannot fully encode.
describe("frozen v1 refinement and regex boundary vectors", () => {
  const fixture = (file: string): Record<string, unknown> =>
    JSON.parse(readFileSync(join(root, file), "utf8"));
  const update = fixture("server-to-node/agent.update.json");
  const progress = fixture("node-to-server/agent.update.progress.json");
  const hello = helloCoreSchema.parse(fixture("node-to-server/hello.json"));

  it.each([
    ["https://artifacts.example.test/wsmp", true],
    ["http://localhost/wsmp", true],
    ["http://127.0.0.1:1234/wsmp", true],
    ["http://[::1]/wsmp", true],
    ["http://artifacts.example.test/wsmp", false],
    ["http://localhost.example.test/wsmp", false],
    ["http://127.0.0.2/wsmp", false],
    ["ftp://localhost/wsmp", false],
    ["file:///wsmp", false],
    ["/relative", false],
    ["https://user@artifacts.example.test/wsmp", false],
    ["https://:password@artifacts.example.test/wsmp", false],
    ["http://user:password@localhost/wsmp", false],
  ])("artifact URL %s is accepted: %s", (artifactUrl, accepted) => {
    expect(frozen.agentUpdateFrameSchema.safeParse({ ...update, artifactUrl }).success).toBe(
      accepted,
    );
  });

  it.each([
    [29, false],
    [30, true],
    [600, true],
    [601, false],
    [30.5, false],
  ])("rollbackAfterSecs %s is accepted: %s", (rollbackAfterSecs, accepted) => {
    expect(frozen.agentUpdateFrameSchema.safeParse({ ...update, rollbackAfterSecs }).success).toBe(
      accepted,
    );
  });

  it.each([
    "refused",
    "failed",
    "waiting_idle",
    "downloading",
    "verifying",
    "armed",
    "swapped",
    "restarting",
    "confirmed",
    "rolled_back",
  ])("reason is present exactly for refused and failed (%s)", (phase) => {
    const requires = phase === "refused" || phase === "failed";
    expect(
      frozen.agentUpdateProgressFrameSchema.safeParse({ ...progress, phase, reason: undefined })
        .success,
    ).toBe(!requires);
    expect(
      frozen.agentUpdateProgressFrameSchema.safeParse({ ...progress, phase, reason: "internal" })
        .success,
    ).toBe(requires);
  });

  it.each([
    ["refused", "version_mismatch", true],
    ["refused", "internal", false],
    ["failed", "version_mismatch", false],
    ["confirmed", undefined, false],
  ])("availableVersion only for %s / %s", (phase, reason, accepted) => {
    expect(
      frozen.agentUpdateProgressFrameSchema.safeParse({
        ...progress,
        phase,
        reason,
        availableVersion: "1.0.2",
      }).success,
    ).toBe(accepted);
  });
  it("drops an invalid availableVersion while preserving the refusal", () => {
    const parsed = frozen.agentUpdateProgressFrameSchema.parse({
      ...progress,
      phase: "refused",
      reason: "version_mismatch",
      availableVersion: "01.0.0",
    });
    expect(parsed.availableVersion).toBeUndefined();
  });

  it.each(["a", "😀", "a😀"])("detail counts scalar values (%s)", (characters) => {
    for (const count of [4000, 4001]) {
      const detail = Array.from(characters.repeat(count)).slice(0, count).join("");
      expect(frozen.agentUpdateProgressFrameSchema.safeParse({ ...progress, detail }).success).toBe(
        count === 4000,
      );
    }
  });

  it("pins key length, leading 0x04 and canonical signature encoding", () => {
    for (const length of [64, 65, 66]) {
      for (const prefix of [0x03, 0x04, 0x05, 0x07]) {
        const key = Buffer.alloc(length);
        key[0] = prefix;
        expect(frozen.p256PublicKeySchema.safeParse(key.toString("base64url")).success).toBe(
          length === 65 && prefix === 0x04,
        );
      }
      const signature = Buffer.alloc(length).toString("base64url");
      expect(frozen.p256SignatureSchema.safeParse(signature).success).toBe(length === 64);
    }
    expect(
      frozen.p256SignatureSchema.safeParse(Buffer.alloc(63).toString("base64url")).success,
    ).toBe(false);
    for (const value of [
      hello.node.identityPublicKey + "=",
      hello.node.identityPublicKey.slice(0, -1) + "B",
      hello.node.identityPublicKey.replace("B", "+"),
    ])
      expect(frozen.p256PublicKeySchema.safeParse(value).success).toBe(false);
    const signature = Buffer.alloc(64).toString("base64url");
    for (const value of [signature + "=", signature.slice(0, -1) + "B", "+" + signature.slice(1)])
      expect(frozen.p256SignatureSchema.safeParse(value).success).toBe(false);
  });

  it("pins canonical base64url-16 IDs and lowercase sha256", () => {
    for (const last of "AQgw")
      expect(frozen.base64Url16Schema.safeParse("_".repeat(21) + last).success).toBe(true);
    for (const value of [
      "A".repeat(21),
      "A".repeat(23),
      "A".repeat(21) + "B",
      "A".repeat(22) + "=",
      "+" + "A".repeat(21),
      "/" + "A".repeat(21),
    ])
      expect(frozen.base64Url16Schema.safeParse(value).success).toBe(false);
    for (const value of ["a".repeat(64), "0123456789abcdef".repeat(4)])
      expect(frozen.sha256HexSchema.safeParse(value).success).toBe(true);
    for (const value of ["A".repeat(64), "g".repeat(64), "a".repeat(63), "a".repeat(65)])
      expect(frozen.sha256HexSchema.safeParse(value).success).toBe(false);
  });

  it("pins build commit and target regex boundaries", () => {
    const build = { commit: null, installMethod: "script", target: "a" };
    for (const commit of [null, "0".repeat(40), "abcdef0123".repeat(4)])
      expect(frozen.nodeBuildSchema.safeParse({ ...build, commit }).success).toBe(true);
    for (const commit of ["a".repeat(39), "a".repeat(41), "A".repeat(40), "g".repeat(40)])
      expect(frozen.nodeBuildSchema.safeParse({ ...build, commit }).success).toBe(false);
    for (const target of ["a", "A0_.-".repeat(16)])
      expect(frozen.nodeBuildSchema.safeParse({ ...build, target }).success).toBe(true);
    for (const target of ["", "a".repeat(81), "a/b", "a b", "é"])
      expect(frozen.nodeBuildSchema.safeParse({ ...build, target }).success).toBe(false);
  });

  it("pins row IDs and wire protocol regexes", () => {
    for (const value of ["a", "A0_-".repeat(16)])
      expect(frozen.rowIdSchema.safeParse(value).success).toBe(true);
    for (const value of ["", "a".repeat(65), "a.b", "é", "a b"])
      expect(frozen.rowIdSchema.safeParse(value).success).toBe(false);
    for (const value of ["0.0", "9999.9999", "04.00"])
      expect(frozen.protocolVersionSchema.safeParse(value).success).toBe(true);
    for (const value of ["4", "10000.0", "0.10000", "4.0.0", " 4.0", "v4.0"])
      expect(frozen.protocolVersionSchema.safeParse(value).success).toBe(false);
    // protocol.error has its own frozen version regex, independently of protocolVersionSchema.
    const error = fixture("server-to-node/protocol.error.json");
    for (const version of ["0.0", "9999.9999", "10000.0", "4.0.0"])
      expect(
        frozen.protocolErrorSchema.safeParse({ ...error, supportedVersions: [version] }).success,
      ).toBe(["0.0", "9999.9999"].includes(version));
  });

  it("pins release versions, including the 64-character bound", () => {
    for (const value of ["0.0.0", "1.2.3-rc.1+build-4", "1.0.0+" + "a".repeat(58)])
      expect(frozen.agentReleaseVersionSchema.safeParse(value).success).toBe(true);
    for (const value of [
      "01.0.0",
      "1.01.0",
      "1.0.01",
      "1.0",
      "1.0.0-",
      "1.0.0+",
      "1.0.0+" + "a".repeat(59),
      "1.0.0/rc",
      "v1.0.0",
    ])
      expect(frozen.agentReleaseVersionSchema.safeParse(value).success).toBe(false);
  });

  it("pins slug shape and terminal identity equality", () => {
    for (const slug of ["abc", "a-b", "a".repeat(63)])
      expect(helloCoreSchema.safeParse({ ...hello, node: { ...hello.node, slug } }).success).toBe(
        true,
      );
    for (const slug of ["ab", "a".repeat(64), "-ab", "ab-", "a--b", "Abc", "a_b"])
      expect(helloCoreSchema.safeParse({ ...hello, node: { ...hello.node, slug } }).success).toBe(
        false,
      );
    const other = Buffer.alloc(65, 1);
    other[0] = 4;
    for (const publicKey of [hello.node.identityPublicKey, other.toString("base64url")])
      expect(
        helloCoreSchema.safeParse({
          ...hello,
          node: {
            ...hello.node,
            terminalIdentity: { publicKey, signature: hello.node.identitySignature },
          },
        }).success,
      ).toBe(publicKey === hello.node.identityPublicKey);
  });

  it("pins trust frozen and self-update strategies refinements", () => {
    for (const value of ["full", "relay"])
      for (const frozenFlag of [true, false])
        expect(frozen.nodeTrustStateSchema.safeParse({ value, frozen: frozenFlag }).success).toBe(
          frozenFlag === (value === "relay"),
        );
    const selfUpdate = { strategies: [], instancesSurvive: false, remote: "allowed" };
    for (const strategies of [
      [],
      ["a"],
      ["a" + "0-".repeat(15) + "z"],
      Array.from({ length: 8 }, (_, i) => `a${i}`),
    ])
      expect(frozen.nodeSelfUpdateSchema.safeParse({ ...selfUpdate, strategies }).success).toBe(
        true,
      );
    for (const strategies of [
      ["a", "a"],
      [""],
      ["A"],
      ["0a"],
      ["a_b"],
      ["a".repeat(33)],
      Array.from({ length: 9 }, (_, i) => `a${i}`),
    ])
      expect(frozen.nodeSelfUpdateSchema.safeParse({ ...selfUpdate, strategies }).success).toBe(
        false,
      );
  });

  it("pins every hello.ok access pairing and definitionSync combination", () => {
    const ok = fixture("server-to-node/hello.ok.json");
    for (const access of [undefined, "update_only"])
      for (const serverProtocolVersion of [undefined, "5.0"])
        for (const definitionSync of ["none", "expect"])
          expect(
            helloOkSchema.safeParse({ ...ok, access, serverProtocolVersion, definitionSync })
              .success,
          ).toBe(
            (access === undefined) === (serverProtocolVersion === undefined) &&
              (access === undefined || definitionSync === "none"),
          );
  });
});
