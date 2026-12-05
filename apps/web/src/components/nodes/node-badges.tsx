import { Button } from "@ws-model-proxy/ui/components/button";
import { toast } from "@ws-model-proxy/ui/lib/toast";
import { cn } from "@ws-model-proxy/ui/lib/utils";
import { Check, Copy } from "lucide-react";
import { useTranslation } from "react-i18next";

import { useCopyFeedback } from "@/hooks/use-copy-feedback";

import type { NodeSummary } from "./node-types";

type Tone = "success" | "warning" | "info" | "muted" | "destructive";

const DOT: Record<Tone, string> = {
  success: "bg-state-success",
  warning: "bg-state-warning",
  info: "bg-state-info",
  muted: "bg-muted-foreground",
  destructive: "bg-destructive",
};

/** Status is always text plus a dot, never colour alone. */
export function StatusPill({ tone, children }: { tone: Tone; children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs whitespace-nowrap">
      <span aria-hidden="true" className={cn("size-1.5 rounded-full", DOT[tone])} />
      {children}
    </span>
  );
}

export function ConnectionBadge({ connection }: { connection: NodeSummary["connection"] }) {
  const { t } = useTranslation(["dashboard"]);
  return connection === "ONLINE" ? (
    <StatusPill tone="success">{t("dashboard:nodes.status.online")}</StatusPill>
  ) : (
    <StatusPill tone="muted">{t("dashboard:nodes.status.offline")}</StatusPill>
  );
}

export function TrustBadge({ trust }: { trust: NodeSummary["trust"] }) {
  const { t } = useTranslation(["dashboard"]);
  if (trust.lowerPending)
    return <StatusPill tone="warning">{t("dashboard:nodes.trust.lowering")}</StatusPill>;
  if (trust.reported === null)
    return <StatusPill tone="muted">{t("dashboard:nodes.trust.unknown")}</StatusPill>;
  return trust.effective === "FULL" ? (
    <StatusPill tone="info">{t("dashboard:nodes.trust.full")}</StatusPill>
  ) : (
    <StatusPill tone="muted">{t("dashboard:nodes.trust.relay")}</StatusPill>
  );
}

export function NodeFlags({
  node,
}: {
  node: Pick<
    NodeSummary,
    "hold" | "rejectedProtocolVersion" | "removeAfterOfflineMs" | "relayAccess" | "connection"
  >;
}) {
  const { t } = useTranslation(["dashboard"]);
  return (
    <>
      {node.hold ? (
        <StatusPill tone="warning">
          {node.hold.profileId
            ? t("dashboard:nodes.hold.byProfile")
            : t("dashboard:nodes.hold.badge")}
        </StatusPill>
      ) : null}
      {node.removeAfterOfflineMs !== null ? (
        <StatusPill tone="muted">{t("dashboard:nodes.temporary.badge")}</StatusPill>
      ) : null}
      {node.relayAccess === "update_only" ||
      (node.connection === "OFFLINE" && node.rejectedProtocolVersion) ? (
        <StatusPill tone="destructive">
          {t(
            node.relayAccess === "update_only"
              ? "dashboard:nodes.status.needsUpdate"
              : "dashboard:nodes.status.upgrade",
          )}
        </StatusPill>
      ) : null}
    </>
  );
}

/** A shell command with a copy button (44px target). */
export function CommandBlock({
  command,
  label,
  wrapAtSpaces = false,
}: {
  command: string;
  label?: string;
  wrapAtSpaces?: boolean;
}) {
  const { t } = useTranslation(["dashboard", "errors"]);
  const { feedback, copy: copyText } = useCopyFeedback(2_000);
  const copy = async () => {
    if (await copyText(command)) toast.success(t("dashboard:nodes.copied"));
    else toast.error(t("errors:couldNotCopy"));
  };
  return (
    <div className="flex min-w-0 items-start gap-2 rounded-md border bg-muted/40 p-2">
      <code
        aria-label={label}
        className={cn(
          "min-w-0 flex-1 font-mono text-xs leading-relaxed select-all",
          wrapAtSpaces ? "whitespace-normal break-normal" : "break-all",
        )}
      >
        {command}
      </code>
      <Button
        type="button"
        variant="ghost"
        size="icon-touch"
        className="shrink-0"
        onClick={copy}
        aria-label={t("dashboard:nodes.copy")}
      >
        {feedback === "copied" ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      </Button>
    </div>
  );
}

/** The update action lives in the existing update card on the node page. */
export function NodeUpdateNotice({ node }: { node: Pick<NodeSummary, "relayAccess"> }) {
  const { t } = useTranslation(["dashboard"]);
  return node.relayAccess === "update_only" ? (
    <p
      className="rounded-md border border-state-warning/40 bg-state-warning/10 p-3 text-sm"
      role="status"
    >
      {t("dashboard:nodes.status.updateOnly")}
    </p>
  ) : null;
}
