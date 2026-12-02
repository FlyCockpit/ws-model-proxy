import { Button } from "@ws-model-proxy/ui/components/button";
import { toast } from "@ws-model-proxy/ui/lib/toast";
import { cn } from "@ws-model-proxy/ui/lib/utils";
import { Copy } from "lucide-react";
import { useTranslation } from "react-i18next";
import { WideContent } from "@/components/wide-content";

/** A copyable block of code or shell commands. Long lines scroll sideways inside the block. */
export function CodeSnippet({
  code,
  copyLabel,
  className,
  reviewLabel,
}: {
  code: string;
  /** Accessible name of the copy button. */
  copyLabel: string;
  className?: string;
  /** Bounded, keyboard-scrollable review of a queued command. */
  reviewLabel?: string;
}) {
  const { t } = useTranslation(["common", "errors", "terminals"]);
  const lines = code.split("\n").length;
  return (
    <div className={cn("flex min-w-0 items-start gap-1 rounded-md border bg-muted/50", className)}>
      <div className="flex min-w-0 flex-1 flex-col">
        <WideContent
          className={cn(
            "py-2.5 pl-3",
            reviewLabel && "max-h-64 overflow-y-auto overscroll-contain",
          )}
          {...(reviewLabel ? { role: "region", "aria-label": reviewLabel, tabIndex: 0 } : {})}
        >
          <pre className="w-max font-mono text-xs leading-relaxed text-foreground">
            <code>{code}</code>
          </pre>
        </WideContent>
        {reviewLabel && lines > 1 ? (
          <p className="px-3 pb-2 text-xs text-muted-foreground">
            {t("terminals:commandLines", { count: lines })}
          </p>
        ) : null}
      </div>
      <Button
        type="button"
        size="icon-touch"
        variant="ghost"
        className="shrink-0"
        aria-label={copyLabel}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(code);
            toast.success(t("common:actions.copied"));
          } catch {
            toast.error(t("errors:couldNotCopy"));
          }
        }}
      >
        <Copy aria-hidden="true" className="size-4" />
      </Button>
    </div>
  );
}
