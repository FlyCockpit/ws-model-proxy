import { Button } from "@ws-model-proxy/ui/components/button";
import { toast } from "@ws-model-proxy/ui/lib/toast";
import { cn } from "@ws-model-proxy/ui/lib/utils";
import { Check, Copy, Eye, EyeOff } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { WideContent } from "@/components/wide-content";

const MASK = "••••••••";

/** A copyable block of code or shell commands. Long lines scroll sideways inside the block. */
export function CodeSnippet({
  code,
  copyLabel,
  className,
  label,
  reviewLabel,
  secret,
}: {
  code: string;
  /** Accessible name of the copy button. */
  copyLabel: string;
  className?: string;
  label?: string;
  /** Bounded, keyboard-scrollable review of a queued command. */
  reviewLabel?: string;
  /** Mask the whole value, or pass the exact token to mask within a snippet. */
  secret?: true | string;
}) {
  const { t } = useTranslation(["common", "access", "errors", "terminals"]);
  const [revealedCode, setRevealedCode] = useState<string | null>(null);
  const [copyResult, setCopyResult] = useState<{
    attempt: number;
    code: string;
    copied: boolean;
  } | null>(null);
  const copyAttempt = useRef(0);
  const isSecret = secret !== undefined;
  const revealed = revealedCode === code;
  const feedback = isSecret && copyResult?.code === code ? copyResult : null;
  // Only the displayed text is masked. Copy always uses the original.
  const display =
    !isSecret || revealed
      ? code
      : typeof secret === "string" && secret && code.includes(secret)
        ? code.replaceAll(secret, MASK)
        : MASK;
  const toggleLabel = label
    ? t(revealed ? "access:secret.hideNamed" : "access:secret.showNamed", { field: label })
    : t(revealed ? "access:secret.hide" : "access:secret.show");
  const lines = code.split("\n").length;
  return (
    <div
      className={cn(
        "flex min-w-0 items-start gap-1 rounded-md border bg-muted/50",
        isSecret && "flex-wrap",
        className,
      )}
      {...(label ? { role: "group", "aria-label": label } : {})}
    >
      <div className="flex min-w-0 flex-1 flex-col">
        <WideContent
          className={cn(
            "py-2.5 pl-3",
            reviewLabel && "max-h-64 overflow-y-auto overscroll-contain",
          )}
          {...(reviewLabel ? { role: "region", "aria-label": reviewLabel, tabIndex: 0 } : {})}
        >
          <pre
            className={cn(
              "font-mono text-xs leading-relaxed text-foreground",
              isSecret ? "whitespace-pre-wrap break-all" : "w-max",
              isSecret && revealed && "select-all",
            )}
          >
            <code>{display}</code>
          </pre>
        </WideContent>
        {reviewLabel && lines > 1 ? (
          <p className="px-3 pb-2 text-xs text-muted-foreground">
            {t("terminals:commandLines", { count: lines })}
          </p>
        ) : null}
      </div>
      {isSecret ? (
        <Button
          type="button"
          size="icon-touch"
          variant="ghost"
          className="shrink-0"
          aria-label={toggleLabel}
          title={toggleLabel}
          onClick={() => setRevealedCode(revealed ? null : code)}
        >
          {revealed ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
        </Button>
      ) : null}
      <Button
        type="button"
        size="icon-touch"
        variant="ghost"
        className="shrink-0"
        aria-label={copyLabel}
        onClick={async () => {
          const attempt = ++copyAttempt.current;
          setCopyResult(null);
          try {
            await navigator.clipboard.writeText(code);
            if (!isSecret) toast.success(t("common:actions.copied"));
            else if (attempt === copyAttempt.current)
              setCopyResult({ attempt, code, copied: true });
          } catch {
            if (!isSecret) toast.error(t("errors:couldNotCopy"));
            else if (attempt === copyAttempt.current)
              setCopyResult({ attempt, code, copied: false });
          }
        }}
      >
        {feedback?.copied ? (
          <Check aria-hidden="true" className="size-4" />
        ) : (
          <Copy aria-hidden="true" className="size-4" />
        )}
      </Button>
      {isSecret ? (
        <p
          role="status"
          className={
            feedback && !feedback.copied
              ? "basis-full px-3 pb-2 text-xs text-destructive"
              : "sr-only"
          }
        >
          {feedback ? (
            <span key={feedback.attempt}>
              {t(feedback.copied ? "common:actions.copied" : "access:secret.copyFailed")}
            </span>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}
