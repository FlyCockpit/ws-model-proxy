import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Button } from "@ws-model-proxy/ui/components/button";
import { Card, CardContent, CardHeader, CardTitle } from "@ws-model-proxy/ui/components/card";
import { Skeleton } from "@ws-model-proxy/ui/components/skeleton";
import { toast } from "@ws-model-proxy/ui/lib/toast";
import { Laptop } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ConfirmAction } from "@/components/access/confirm-action";
import { CodeSnippet } from "@/components/code-snippet";
import { InlineRetry } from "@/components/inline-retry";
import { orpc } from "@/utils/orpc";

export const Route = createFileRoute("/$lang/_auth/_app/access/apps")({
  staticData: { pendingShape: "list" },
  component: ConnectedAppsPage,
});

type ConnectedApp = {
  id: string;
  clientName: string;
  machineName: string | null;
  allPools: boolean;
  pools: Array<{ id: string; modelId: string; name: string }>;
  createdAt: Date;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
};

function ConnectedAppsPage() {
  const { t } = useTranslation("access");
  const apps = useQuery(orpc.access.connectedApps.list.queryOptions());
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <div className="min-w-0 space-y-1">
        <h1 className="text-2xl font-semibold">{t("apps.title")}</h1>
        <p className="max-w-prose text-sm text-muted-foreground">{t("apps.description")}</p>
      </div>
      {apps.isPending ? (
        <div className="space-y-3" aria-hidden="true">
          <Skeleton className="h-40 w-full" />
          <Skeleton className="h-40 w-full" />
        </div>
      ) : apps.isError ? (
        <InlineRetry message={t("apps.loadFailed")} onRetry={() => apps.refetch()} />
      ) : apps.data.apps.length === 0 ? (
        <ConnectInstructions />
      ) : (
        <ul className="min-w-0 space-y-3">
          {apps.data.apps.map((app) => (
            <li key={app.id}>
              <AppRow app={app} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ConnectInstructions() {
  const { t } = useTranslation("access");
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  return (
    <Card className="min-w-0">
      <CardHeader>
        <CardTitle>{t("apps.empty")}</CardTitle>
      </CardHeader>
      <CardContent className="min-w-0 space-y-3">
        <p className="max-w-prose text-sm text-muted-foreground">{t("apps.connectHint")}</p>
        <CodeSnippet code={`cockpit-code login wsmp ${origin}`} copyLabel={t("apps.copyCommand")} />
        <CodeSnippet code={`/login wsmp ${origin}`} copyLabel={t("apps.copyTuiCommand")} />
        <p className="text-sm font-medium">{t("apps.instanceOrigin")}</p>
        <CodeSnippet code={origin} copyLabel={t("apps.copyOrigin")} />
      </CardContent>
    </Card>
  );
}

function AppRow({ app }: { app: ConnectedApp }) {
  const { t, i18n } = useTranslation("access");
  const queryClient = useQueryClient();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const revoke = useMutation(
    orpc.access.connectedApps.revoke.mutationOptions({
      onSuccess: async () => {
        setConfirmOpen(false);
        toast.success(t("revoke.done"));
        await queryClient.invalidateQueries({ queryKey: orpc.access.connectedApps.list.key() });
      },
    }),
  );
  const date = (value: Date) => new Date(value).toLocaleString(i18n.language);
  const machine = app.machineName || t("modelLogin.unknownMachine");
  return (
    <Card className="min-w-0">
      <CardContent className="flex min-w-0 flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1 space-y-2">
          <p className="flex min-w-0 items-start gap-2 font-medium">
            <Laptop aria-hidden="true" className="size-5 shrink-0" />
            <span className="min-w-0 break-words">{app.clientName}</span>
          </p>
          <p className="min-w-0 break-words font-medium">{machine}</p>
          <p className="max-w-prose text-xs text-muted-foreground">{t("modelLogin.machineNote")}</p>
          <p className="text-sm">{t("apps.callModels")}</p>
          <dl className="min-w-0 space-y-1 text-sm">
            <div>
              <dt className="text-muted-foreground">{t("modelLogin.pools")}</dt>
              <dd className="min-w-0 break-words">
                {app.allPools
                  ? t("apps.allPools")
                  : app.pools.map((pool) => pool.name || pool.modelId).join(", ") ||
                    t("apps.noPools")}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("apps.created")}</dt>
              <dd>{date(app.createdAt)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("apps.lastUsed")}</dt>
              <dd>{app.lastUsedAt ? date(app.lastUsedAt) : t("apps.neverUsed")}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("apps.expires")}</dt>
              <dd>{app.expiresAt ? date(app.expiresAt) : t("apps.noExpiry")}</dd>
            </div>
          </dl>
        </div>
        <Button
          type="button"
          variant="outline"
          size="touch"
          className="self-start"
          onClick={() => setConfirmOpen(true)}
        >
          {t("revoke.action")}
        </Button>
        <ConfirmAction
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          title={t("apps.revokeTitle", { client: app.clientName, machine })}
          description={t("apps.revokeDescription")}
          confirmLabel={t("revoke.action")}
          pendingLabel={t("revoke.pending")}
          isPending={revoke.isPending}
          onConfirm={() => revoke.mutate({ id: app.id })}
        />
      </CardContent>
    </Card>
  );
}
