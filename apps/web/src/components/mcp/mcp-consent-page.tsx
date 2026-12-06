import { useForm } from "@tanstack/react-form";
import { useQuery } from "@tanstack/react-query";
import {
  AGENT_SCOPES,
  type AgentScope,
  accessNarrowed,
  MCP_FINE_SCOPES,
  oauthScopeCeiling,
} from "@ws-model-proxy/api/contracts";
import { Button } from "@ws-model-proxy/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@ws-model-proxy/ui/components/card";
import { Skeleton } from "@ws-model-proxy/ui/components/skeleton";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAccessChoice } from "@/components/access/agent-access-choice";
import { InlineRetry } from "@/components/inline-retry";
import { ModelConsentTransaction } from "@/components/model-login/model-consent-transaction";
import { useLocationSearch } from "@/hooks/use-location-search";
import { useMcpConsentSubmit } from "@/hooks/use-mcp-consent-submit";
import {
  agentAccessSchema,
  agentScopeLabelKey,
  defaultAgentAccess,
  type EditableAgentAccess,
} from "@/lib/agent-access";
import { authClient } from "@/lib/auth-client";
import {
  explainableMcpScopes,
  mcpSearchFingerprint,
  parseMcpOAuthSearch,
  signedRedirectHost,
  toMcpPublicClientInfo,
} from "@/lib/mcp-oauth-search";
import { orpc } from "@/utils/orpc";

/**
 * MCP OAuth consent page UI (Phase 6) — rendered by the
 * `/$lang/mcp-consent` route, which owns availability + session gating.
 *
 * Requires a usable signed OAuth transaction in the URL. Canonical client
 * data comes from the session-authenticated GET /oauth2/public-client
 * (display-safe fields only; the remote `logo_uri` is never fetched or
 * rendered). Where the answer sends the browser is the host of the SIGNED
 * `redirect_uri`, read from the raw URL exactly as the consent call forwards
 * it (`signedRedirectHost`) — never the client's self-declared `client_uri`;
 * without one the transaction is treated as invalid. Approval and denial both submit through POST /oauth2/consent
 * with `accept: true | false`; the page navigates ONLY on a server response
 * carrying `redirect === true` plus a nonempty `url` — including denial,
 * where Better Auth returns the client's redirect_uri with
 * `error=access_denied`. `oauth2.continue` is NOT used here: this deployment
 * has no upstream account/post-login continuation screen, and
 * `continue({ postLogin: true })` must never be treated as proof of
 * reauthentication.
 */

/**
 * All transient state (the consent phase from useMcpConsentSubmit) is bound
 * to the OAuth TRANSACTION via a `key` remount (R85 N2): TanStack does NOT
 * remount a route component on search change (installed Match.tsx renders
 * through without remountDeps), so a replaced transaction (new `sig` in the
 * URL) would otherwise leave the page stuck in a prior transaction's
 * invalid/denied/submitting terminal state. Keying on the search fingerprint
 * gives every transaction a fresh, transaction-scoped phase — including a
 * disposed-guard that voids the replaced transaction's in-flight completion.
 */
export function McpConsentPage({ search }: { search: Record<string, unknown> }) {
  const fingerprint = useMemo(() => mcpSearchFingerprint(search), [search]);
  const rawSearch = useLocationSearch();
  const params = new URLSearchParams(rawSearch ?? "");
  const modelClient =
    params.getAll("client_id").length === 1 &&
    params.get("client_id") === "cockpit-code" &&
    params.getAll("ba_param").includes("client_id");
  return modelClient ? (
    <ModelConsentTransaction key={fingerprint} rawSearch={rawSearch ?? ""} />
  ) : (
    <McpConsentTransaction key={fingerprint} search={search} />
  );
}

function McpConsentTransaction({ search }: { search: Record<string, unknown> }) {
  const info = useMemo(() => parseMcpOAuthSearch(search), [search]);
  const { t } = useTranslation(["auth", "common"]);
  const { phase, submit } = useMcpConsentSubmit();
  // The raw URL, as the consent call forwards it (the router's search is re-serialized).
  const rawSearch = useLocationSearch();
  const availableScopes = oauthScopeCeiling(info.scopes);
  const connections = useQuery({
    ...orpc.access.oauthGrants.list.queryOptions(),
    enabled: info.usable,
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
  });

  const client = useQuery({
    queryKey: ["mcp-consent-client", info.clientId],
    enabled: info.usable,
    retry: false,
    queryFn: async () => {
      if (info.clientId === null) throw new Error("missing client_id");
      const result = await authClient.oauth2.publicClient({ query: { client_id: info.clientId } });
      if (result.error) throw result.error;
      return toMcpPublicClientInfo(result.data);
    },
  });

  if (phase === "denied") {
    return (
      <ConsentTerminalCard
        title={t("auth:mcpConsent.deniedTitle")}
        description={t("auth:mcpConsent.deniedDescription")}
      />
    );
  }

  if (phase === "error") {
    return (
      <ConsentTerminalCard
        title={t("auth:mcpConsent.failedTitle")}
        description={t("auth:mcpConsent.failedDescription")}
      />
    );
  }

  if (
    phase === "invalid" ||
    !info.usable ||
    client.isError ||
    (client.isSuccess && client.data === null)
  ) {
    return (
      <ConsentTerminalCard
        title={t("auth:mcpConsent.invalidTitle")}
        description={t("auth:mcpConsent.invalidDescription")}
      />
    );
  }

  if (
    client.isPending ||
    connections.isPending ||
    (!connections.isFetchedAfterMount && !connections.isError) ||
    phase === "submitting"
  ) {
    return (
      <div className="flex min-w-0 items-center justify-center px-4 py-10">
        <div className="w-full max-w-md space-y-4">
          <Skeleton className="mx-auto h-8 w-48" />
          {availableScopes.map((scope) => (
            <Skeleton key={scope} className="h-14 w-full" />
          ))}
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-11 w-full" />
          <Skeleton className="h-11 w-full" />
        </div>
      </div>
    );
  }

  const redirectHost = rawSearch === null ? null : signedRedirectHost(rawSearch);
  if (redirectHost === null) {
    return (
      <ConsentTerminalCard
        title={t("auth:mcpConsent.invalidTitle")}
        description={t("auth:mcpConsent.invalidDescription")}
      />
    );
  }

  if (connections.isError) {
    return (
      <div className="mx-auto w-full max-w-md p-4">
        <InlineRetry
          message={t("auth:mcpConsent.connectionsFailed")}
          onRetry={() => connections.refetch()}
        />
      </div>
    );
  }
  const existing = connections.data.connections.find(
    // Grants are keyed by a session-derived reference: only this session's connection is the
    // one this approval replaces (another session's stays as it is).
    (connection) =>
      connection.clientId === info.clientId &&
      connection.currentSession &&
      connection.revokedAt === null,
  );
  return (
    <McpConsentReview
      clientName={client.data?.name ?? client.data?.clientId ?? t("auth:mcpConsent.unknownClient")}
      redirectHost={redirectHost}
      requestedScopes={info.scopes}
      availableScopes={availableScopes}
      existingAccess={existing}
      submit={submit}
    />
  );
}

/** Mount after saved access loads; background refetches cannot reset the person's edits. */
function McpConsentReview({
  clientName,
  redirectHost,
  requestedScopes,
  availableScopes,
  existingAccess,
  submit,
}: {
  clientName: string;
  redirectHost: string;
  requestedScopes: readonly string[];
  availableScopes: AgentScope[];
  existingAccess: EditableAgentAccess | undefined;
  submit: ReturnType<typeof useMcpConsentSubmit>["submit"];
}) {
  const { t } = useTranslation(["auth", "access"]);
  const [initialAccess] = useState<EditableAgentAccess>(() =>
    existingAccess
      ? {
          scopes: existingAccess.scopes.filter((scope) => availableScopes.includes(scope)),
          nodeIds: existingAccess.nodeIds === null ? null : [...existingAccess.nodeIds],
        }
      : defaultAgentAccess(),
  );
  const form = useForm({
    defaultValues: initialAccess,
    validators: { onSubmit: agentAccessSchema },
    onSubmit: async ({ value }) => {
      await submit(true, {
        ...value,
        scopes: value.scopes.filter((scope) => availableScopes.includes(scope)),
      });
    },
  });
  // The chooser explains agent permissions. Still disclose refresh/offline access and
  // other OAuth scopes, which are separate from the permissions the person can choose.
  const agentOAuthScopes: readonly string[] = ["mcp:read", ...MCP_FINE_SCOPES];
  const otherScopes = explainableMcpScopes(
    requestedScopes.filter((scope) => !agentOAuthScopes.includes(scope)),
  );

  return (
    <div className="flex min-w-0 items-center justify-center px-4 py-10">
      <Card className="w-full min-w-0 max-w-md">
        <CardHeader className="text-center">
          <CardTitle className="text-2xl">
            <h1>{t("auth:mcpConsent.title")}</h1>
          </CardTitle>
          <CardDescription className="min-w-0 break-words">
            {t("auth:mcpConsent.description", { client: clientName })}
          </CardDescription>
          <p className="min-w-0 break-all text-sm text-muted-foreground">
            {t("auth:mcpConsent.returnsTo")}{" "}
            <span className="font-mono font-medium text-foreground" data-testid="redirect-host">
              {redirectHost}
            </span>
          </p>
        </CardHeader>
        <CardContent className="space-y-4">
          <form.Field name="scopes">
            {(scopesField) => (
              <form.Field name="nodeIds">
                {(nodesField) => (
                  <AgentAccessChoice
                    value={{ scopes: scopesField.state.value, nodeIds: nodesField.state.value }}
                    availableScopes={availableScopes}
                    onChange={(next) => {
                      scopesField.handleChange(next.scopes);
                      nodesField.handleChange(next.nodeIds);
                    }}
                  />
                )}
              </form.Field>
            )}
          </form.Field>
          {availableScopes.length < AGENT_SCOPES.length ? (
            <p className="text-sm text-muted-foreground">
              {t("auth:mcpConsent.requestedCeiling", {
                scopes: availableScopes
                  .map((scope) => t(`access:agents.scopes.${agentScopeLabelKey[scope]}.name`))
                  .join(", "),
              })}
            </p>
          ) : null}
          <form.Subscribe selector={(state) => state.values}>
            {(value) =>
              existingAccess ? (
                <>
                  {accessNarrowed(existingAccess, value) ? (
                    <p
                      role="alert"
                      className="rounded-md border border-destructive/40 p-3 text-sm text-destructive"
                    >
                      {t("auth:mcpConsent.narrowWarning")}
                    </p>
                  ) : null}
                  {accessNarrowed(value, existingAccess) ? (
                    <p role="status" className="rounded-md border p-3 text-sm">
                      {t("auth:mcpConsent.widenNotice")}
                    </p>
                  ) : null}
                </>
              ) : null
            }
          </form.Subscribe>
          {otherScopes.length > 0 ? (
            <div className="min-w-0 space-y-2">
              <p className="text-sm font-medium">{t("auth:mcpConsent.scopesTitle")}</p>
              <ul className="space-y-3">
                {otherScopes.map((row) => (
                  <li key={row.raw} className="min-w-0 space-y-1">
                    <p className="break-words text-sm font-medium">
                      {row.key === null
                        ? t("auth:mcpConsent.scopes.additionalName", { scope: row.raw })
                        : t(`auth:mcpConsent.scopes.${row.key}.name`)}
                    </p>
                    <p className="text-sm text-muted-foreground">
                      {row.key === null
                        ? t("auth:mcpConsent.scopes.additionalDescription")
                        : t(`auth:mcpConsent.scopes.${row.key}.description`)}
                    </p>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <p className="text-xs text-muted-foreground">{t("auth:mcpConsent.manageNote")}</p>
          <form.Subscribe selector={(state) => state.isSubmitting}>
            {(isSubmitting) => (
              <div className="space-y-2">
                {/* Submitting renders the skeleton above, so these are only
                    reachable in the review phase; also disabled during async validation. */}
                <Button
                  className="min-h-[44px] w-full"
                  disabled={isSubmitting}
                  onClick={() => void form.handleSubmit()}
                >
                  {t("auth:mcpConsent.accept")}
                </Button>
                <Button
                  variant="outline"
                  className="min-h-[44px] w-full"
                  disabled={isSubmitting}
                  onClick={() => void submit(false)}
                >
                  {t("auth:mcpConsent.deny")}
                </Button>
              </div>
            )}
          </form.Subscribe>
        </CardContent>
      </Card>
    </div>
  );
}

function ConsentTerminalCard({ title, description }: { title: string; description: string }) {
  return (
    <div className="flex min-w-0 items-center justify-center px-4 py-10">
      <Card className="w-full min-w-0 max-w-md">
        <CardHeader className="text-center">
          <CardTitle className="text-2xl">
            <h1>{title}</h1>
          </CardTitle>
          <CardDescription className="min-w-0 break-words">{description}</CardDescription>
        </CardHeader>
      </Card>
    </div>
  );
}
