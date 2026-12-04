import { useQuery } from "@tanstack/react-query";
import { machineNameOf } from "@ws-model-proxy/config/model-machine-name";
import { Card, CardHeader, CardTitle } from "@ws-model-proxy/ui/components/card";
import { Skeleton } from "@ws-model-proxy/ui/components/skeleton";
import { useTranslation } from "react-i18next";
import { ModelAccessReview } from "@/components/model-login/model-access-review";
import { useMcpConsentSubmit } from "@/hooks/use-mcp-consent-submit";
import { authClient } from "@/lib/auth-client";
import { signedRedirectHost, toMcpPublicClientInfo } from "@/lib/mcp-oauth-search";

/** Display fields come only from the same signed query forwarded by the auth client. */
export function ModelConsentTransaction({ rawSearch }: { rawSearch: string }) {
  const { t } = useTranslation(["auth", "access"]);
  const { phase, submit } = useMcpConsentSubmit();
  const params = new URLSearchParams(rawSearch);
  const signedNames = params.getAll("ba_param");
  const scopes = (params.get("scope") ?? "").split(" ").filter(Boolean);
  const usable =
    !!params.get("sig") &&
    signedRedirectHost(rawSearch) !== null &&
    signedNames.includes("scope") &&
    scopes.includes("models:invoke") &&
    scopes.every((scope) => scope === "models:invoke" || scope === "offline_access");
  const client = useQuery({
    queryKey: ["model-consent-client", rawSearch],
    enabled: usable,
    retry: false,
    gcTime: 0,
    queryFn: async () => {
      const result = await authClient.oauth2.publicClient({ query: { client_id: "cockpit-code" } });
      if (result.error) throw result.error;
      return toMcpPublicClientInfo(result.data);
    },
  });
  const machine = signedNames.includes("machine_name")
    ? machineNameOf(params.get("machine_name"))
    : null;
  const invalid =
    !usable ||
    phase === "invalid" ||
    client.isError ||
    (client.isSuccess && client.data?.clientId !== "cockpit-code");
  if (invalid || phase === "error" || phase === "denied") {
    const message = invalid ? "invalid" : phase === "error" ? "failed" : "denied";
    return (
      <div className="mx-auto w-full min-w-0 max-w-xl px-4 py-10">
        <Card>
          <CardHeader>
            <CardTitle className="text-2xl">
              <h1>{t(`auth:mcpConsent.${message}Title`)}</h1>
            </CardTitle>
            <p role="status" className="text-sm text-muted-foreground">
              {t(`auth:mcpConsent.${message}Description`)}
            </p>
          </CardHeader>
        </Card>
      </div>
    );
  }
  return (
    <div className="mx-auto w-full min-w-0 max-w-xl px-4 py-10">
      {client.isPending ? (
        <Skeleton className="h-96 w-full" />
      ) : (
        <ModelAccessReview
          machineName={machine}
          busy={phase === "submitting"}
          onApprove={(modelAccess) => submit(true, { modelAccess })}
          onDeny={() => void submit(false)}
        />
      )}
    </div>
  );
}
