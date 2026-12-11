import { useTranslation } from "react-i18next";

import { CodeSnippet } from "@/components/code-snippet";
import { LazyQRCode } from "@/components/lazy-qr-code";

function secretFromTotpURI(totpURI: string) {
  if (!URL.canParse(totpURI)) return "";
  return new URL(totpURI).searchParams.get("secret") || "";
}

export function TwoFactorSetupDetails({
  totpURI,
  backupCodes,
  qrPrompt,
  manualPrompt,
  backupCodesLabel,
}: {
  totpURI: string;
  backupCodes: string[];
  qrPrompt: string;
  manualPrompt: string;
  backupCodesLabel: string;
}) {
  const { t } = useTranslation(["access"]);
  const secret = secretFromTotpURI(totpURI);

  return (
    <>
      {totpURI && URL.canParse(totpURI) ? (
        <div className="space-y-2">
          <p className="text-sm text-muted-foreground">{qrPrompt}</p>
          <div className="flex justify-center rounded bg-white p-4">
            <LazyQRCode value={totpURI} size={180} />
          </div>
        </div>
      ) : null}
      <div className="space-y-2">
        <p className="text-sm text-muted-foreground">{manualPrompt}</p>
        {secret ? (
          <CodeSnippet
            code={secret}
            copyLabel={t("access:secret.copySetupKey")}
            label={t("access:secret.setupKey")}
            secret
          />
        ) : null}
      </div>

      {backupCodes.length > 0 ? (
        <div className="space-y-2">
          <p className="text-sm font-medium">{backupCodesLabel}</p>
          <CodeSnippet
            code={backupCodes.join("\n")}
            copyLabel={t("access:secret.copyBackupCodes")}
            label={t("access:secret.backupCodes")}
            secret
          />
        </div>
      ) : null}
    </>
  );
}
