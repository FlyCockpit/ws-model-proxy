import { Button } from "@ws-model-proxy/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@ws-model-proxy/ui/components/card";
import { Input } from "@ws-model-proxy/ui/components/input";
import { Label } from "@ws-model-proxy/ui/components/label";
import { useTranslation } from "react-i18next";
import { AUTH_SCREEN_CLASS } from "@/components/auth/auth-card";
import { TwoFactorSetupDetails } from "@/components/two-factor-setup-details";
import { useTotpEnrollment } from "@/hooks/use-totp-enrollment";

export function isForbiddenError(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "code" in error && error.code === "FORBIDDEN"
  );
}

export function TwoFactorSetupRequired({
  logPrefix = "_auth.twoFactor",
  onVerified,
}: {
  logPrefix?: string;
  onVerified: () => void;
}) {
  const { t } = useTranslation("auth");
  const enrollment = useTotpEnrollment({
    messages: {
      couldNotStartSetup: t("twoFactor.couldNotStartSetup"),
      invalidCode: t("errors.invalidTotp"),
      enabled: t("twoFactor.enabledSuccess"),
    },
    logPrefix,
    confirmBackupCodes: false,
    onVerified,
  });
  const { state } = enrollment;

  return (
    <div className={AUTH_SCREEN_CLASS}>
      <Card className="w-full max-w-md">
        <CardHeader className="text-center">
          <CardTitle className="text-2xl">
            <h1>{t("twoFactor.requiredTitle")}</h1>
          </CardTitle>
          <CardDescription>{t("twoFactor.requiredDescription")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {state.kind === "idle" && (
            <>
              <p className="text-sm text-muted-foreground">{t("twoFactor.introText")}</p>
              <Button className="min-h-[44px] w-full" onClick={() => enrollment.start()}>
                {t("twoFactor.setUp")}
              </Button>
            </>
          )}

          {state.kind === "password" && (
            <>
              <p className="text-sm text-muted-foreground">{t("twoFactor.passwordPrompt")}</p>
              <div className="space-y-2">
                <Label htmlFor="2fa-password">{t("fields.password")}</Label>
                <Input
                  id="2fa-password"
                  type="password"
                  autoComplete="current-password"
                  value={state.password}
                  onChange={(e) => enrollment.setPassword(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") enrollment.enable();
                  }}
                />
              </div>
              <Button
                className="min-h-[44px] w-full"
                onClick={() => enrollment.enable()}
                disabled={!state.password || state.activity.kind === "enabling"}
              >
                {state.activity.kind === "enabling"
                  ? t("twoFactor.settingUp")
                  : t("twoFactor.continue")}
              </Button>
            </>
          )}

          {state.kind === "verify" && (
            <>
              <TwoFactorSetupDetails
                backupCodes={state.backupCodes}
                backupCodesLabel={t("twoFactor.backupCodesLabel")}
                manualPrompt={t("twoFactor.addKeyToApp")}
                qrPrompt={t("twoFactor.scanQrPrompt")}
                totpURI={state.totpURI}
              />

              <div className="space-y-2">
                <Label htmlFor="verify-code">{t("fields.verificationCode")}</Label>
                <Input
                  id="verify-code"
                  placeholder="000000"
                  value={state.code}
                  onChange={(e) => enrollment.setCode(e.target.value)}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  className="text-center text-lg tracking-widest"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") enrollment.verify();
                  }}
                />
              </div>
              <Button
                className="min-h-[44px] w-full"
                onClick={() => enrollment.verify()}
                disabled={state.code.length !== 6 || state.activity.kind !== "idle"}
              >
                {state.activity.kind !== "idle"
                  ? t("twoFactor.verifying")
                  : t("twoFactor.verifyAndEnable")}
              </Button>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
