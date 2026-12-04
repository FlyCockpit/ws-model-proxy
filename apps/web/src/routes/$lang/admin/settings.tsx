import { useForm } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import {
  MEDIA_ATTACHMENT_MAX_BYTES_MAX,
  MEDIA_ATTACHMENT_MAX_BYTES_MIN,
} from "@ws-model-proxy/config/media-policy";
import { env } from "@ws-model-proxy/env/web";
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
import { Skeleton } from "@ws-model-proxy/ui/components/skeleton";
import { Switch } from "@ws-model-proxy/ui/components/switch";
import { toast } from "@ws-model-proxy/ui/lib/toast";
import { HardDrive, Shield, Trash2 } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import { ConfirmDeleteDialog } from "@/components/confirm-delete-dialog";
import { InlineRetry } from "@/components/inline-retry";
import { fetchWithExpectedIdentity } from "@/lib/document-identity";
import { orpc } from "@/utils/orpc";

export const Route = createFileRoute("/$lang/admin/settings")({
  staticData: { pendingShape: "form", pendingWidth: "narrow" },
  component: AdminSettings,
});

// --- Admin media policy endpoints (plain Hono routes, verified-admin gated) ---
// Fetched in the same raw-fetch style as chat-test's media routes. Metadata /
// policy only: the responses never carry ids, owners, or content URLs.

type MediaAdminStats = {
  uploadEnabled: boolean;
  ttl: { hours: number; min: number; max: number; default: number };
  attachmentLimit: {
    configuredBytes: number;
    effectiveBytes: number;
    deploymentMaxBytes: number | null;
  };
  stats: { assetCount: number; totalBytes: number; expiredCount: number };
};

const MEDIA_STATS_QUERY_KEY = ["admin", "media-stats"] as const;

async function fetchMediaAdminStats(signal: AbortSignal): Promise<MediaAdminStats> {
  const response = await fetchWithExpectedIdentity(
    `${env.VITE_SERVER_URL}/api/internal/media/admin/stats`,
    {
      credentials: "include",
      signal,
    },
  );
  if (!response.ok) throw new Error(`media stats request failed: ${response.status}`);
  return (await response.json()) as MediaAdminStats;
}

type MediaActionResult = { removed: number; bytes?: number };

async function postMediaAdminAction(
  path: "purge-expired" | "delete-all",
): Promise<MediaActionResult> {
  const response = await fetchWithExpectedIdentity(
    `${env.VITE_SERVER_URL}/api/internal/media/admin/${path}`,
    {
      method: "POST",
      credentials: "include",
    },
  );
  if (!response.ok) throw new Error(`media action failed: ${response.status}`);
  return (await response.json()) as MediaActionResult;
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  const exponent = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** exponent;
  const rounded = exponent === 0 ? value : Math.round(value * 10) / 10;
  return `${rounded} ${units[exponent]}`;
}

function AdminSettings() {
  const { session } = Route.useRouteContext();
  const queryClient = useQueryClient();
  const serverSettings = useQuery(orpc.adminSettings.get.queryOptions());
  const mediaStats = useQuery({
    queryKey: MEDIA_STATS_QUERY_KEY,
    queryFn: ({ signal }) => fetchMediaAdminStats(signal),
  });
  const adminHas2FA = session.user.twoFactorEnabled === true;
  const { t } = useTranslation(["admin", "common"]);

  const updateSetting = useMutation({
    ...orpc.adminSettings.update.mutationOptions({
      onSuccess: (next) => {
        queryClient.setQueryData(orpc.adminSettings.get.queryKey(), next);
        queryClient.invalidateQueries({ queryKey: orpc.app.config.queryKey() });
      },
    }),
    meta: { errorFallbackKey: "admin:settings.updateFailed" },
  });

  return (
    <div className="container mx-auto min-w-0 max-w-4xl px-4 py-8 space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">{t("admin:settings.title")}</h1>
        <p className="mt-2 max-w-prose text-muted-foreground">{t("admin:settings.description")}</p>
      </div>

      {serverSettings.isPending ? (
        <SettingsSkeleton />
      ) : serverSettings.isError ? (
        <Card>
          <CardContent>
            <InlineRetry
              className="py-12"
              message={t("admin:settings.loadFailed")}
              onRetry={() => serverSettings.refetch()}
            />
          </CardContent>
        </Card>
      ) : (
        <SecurityPolicyCard
          force2FA={serverSettings.data.forceTwoFactor}
          signupEnabled={serverSettings.data.signupEnabled}
          deviceLoginEnabled={serverSettings.data.deviceLoginEnabled}
          adminHas2FA={adminHas2FA}
          isUpdating={updateSetting.isPending}
          onForce2FAToggle={(newValue) => {
            updateSetting.mutate(
              { forceTwoFactor: newValue === "true" },
              {
                onSuccess: () => {
                  toast.success(
                    newValue === "true"
                      ? t("admin:settings.force2faEnabled")
                      : t("admin:settings.force2faDisabled"),
                  );
                },
              },
            );
          }}
          onDeviceLoginToggle={(enabled) => updateSetting.mutate({ deviceLoginEnabled: enabled })}
          onSignupToggle={(newValue) => {
            updateSetting.mutate(
              { signupEnabled: newValue === "true" },
              {
                onSuccess: () => {
                  toast.success(
                    newValue === "true"
                      ? t("admin:settings.signupEnabledToast")
                      : t("admin:settings.signupDisabledToast"),
                  );
                },
              },
            );
          }}
        />
      )}

      {mediaStats.isPending ? (
        <MediaPolicySkeleton />
      ) : mediaStats.isError ? (
        <Card>
          <CardContent>
            <InlineRetry
              className="py-12"
              message={t("admin:settings.media.loadFailed")}
              onRetry={() => mediaStats.refetch()}
            />
          </CardContent>
        </Card>
      ) : (
        <MediaPolicyCard data={mediaStats.data} />
      )}
    </div>
  );
}

function SecurityPolicyCard({
  force2FA,
  signupEnabled,
  deviceLoginEnabled,
  onDeviceLoginToggle,
  adminHas2FA,
  isUpdating,
  onForce2FAToggle,
  onSignupToggle,
}: {
  force2FA: boolean;
  signupEnabled: boolean;
  deviceLoginEnabled: boolean;
  onDeviceLoginToggle: (enabled: boolean) => void;
  adminHas2FA: boolean;
  isUpdating: boolean;
  onForce2FAToggle: (newValue: "true" | "false") => void;
  onSignupToggle: (newValue: "true" | "false") => void;
}) {
  const { t } = useTranslation("admin");
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Shield className="size-5" />
          {t("settings.securityTitle")}
        </CardTitle>
        <CardDescription className="max-w-prose">
          {t("settings.securityDescription")}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-start justify-between gap-4 rounded-lg border p-4">
          <div className="space-y-1">
            <p className="font-medium">{t("settings.force2faTitle")}</p>
            <p className="max-w-prose text-sm text-muted-foreground">
              {t("settings.force2faDescription")}
            </p>
            {!adminHas2FA && (
              <p className="max-w-prose text-sm text-destructive">
                {t("settings.force2faAdminWarning")}
              </p>
            )}
          </div>
          <Button
            variant={force2FA ? "destructive" : "default"}
            size="sm"
            className="min-h-[44px]"
            disabled={(!adminHas2FA && !force2FA) || isUpdating}
            onClick={() => onForce2FAToggle(force2FA ? "false" : "true")}
          >
            {isUpdating
              ? t("settings.updating")
              : force2FA
                ? t("settings.disable")
                : t("settings.enable")}
          </Button>
        </div>

        <div className="flex items-start justify-between gap-4 rounded-lg border p-4">
          <div className="space-y-1">
            <p className="font-medium">{t("settings.signupTitle")}</p>
            <p className="max-w-prose text-sm text-muted-foreground">
              {t("settings.signupDescription")}
            </p>
            <p className="max-w-prose text-sm text-muted-foreground">
              {signupEnabled
                ? t("settings.signupStatusEnabled")
                : t("settings.signupStatusDisabled")}
            </p>
          </div>
          <div className="flex min-h-[44px] min-w-[44px] items-center justify-center">
            <Switch
              checked={signupEnabled}
              disabled={isUpdating}
              aria-label={t("settings.signupSwitchLabel")}
              onCheckedChange={(checked) => onSignupToggle(checked ? "true" : "false")}
            />
          </div>
        </div>
        <div className="flex min-w-0 items-start justify-between gap-4 rounded-lg border p-4">
          <div className="min-w-0 space-y-1">
            <p className="font-medium">{t("settings.deviceLoginTitle")}</p>
            <p className="max-w-prose text-sm text-muted-foreground" id="device-login-description">
              {t("settings.deviceLoginDescription")}
            </p>
            <p className="max-w-prose text-sm text-muted-foreground">
              {t(
                deviceLoginEnabled
                  ? "settings.deviceLoginStatusEnabled"
                  : "settings.deviceLoginStatusDisabled",
              )}
            </p>
          </div>
          <label className="flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center">
            <Switch
              checked={deviceLoginEnabled}
              disabled={isUpdating}
              aria-label={t("settings.deviceLoginTitle")}
              aria-describedby="device-login-description"
              onCheckedChange={onDeviceLoginToggle}
            />
          </label>
        </div>
      </CardContent>
    </Card>
  );
}

function MediaPolicyCard({ data }: { data: MediaAdminStats }) {
  const queryClient = useQueryClient();
  const { t } = useTranslation(["admin", "common"]);
  const [deleteAllOpen, setDeleteAllOpen] = useState(false);

  const invalidateStats = () => {
    queryClient.invalidateQueries({ queryKey: MEDIA_STATS_QUERY_KEY });
  };

  const updateTtl = useMutation({
    ...orpc.adminSettings.update.mutationOptions({
      onSuccess: (next) => {
        queryClient.setQueryData(orpc.adminSettings.get.queryKey(), next);
        invalidateStats();
      },
    }),
    meta: { errorFallbackKey: "admin:settings.updateFailed" },
  });

  const purgeExpired = useMutation({
    mutationFn: () => postMediaAdminAction("purge-expired"),
    onSuccess: (result) => {
      invalidateStats();
      toast.success(t("admin:settings.media.purgeToast", { count: result.removed }));
    },
    onError: () => toast.error(t("admin:settings.media.actionFailed")),
  });

  const deleteAll = useMutation({
    mutationFn: () => postMediaAdminAction("delete-all"),
    onSuccess: (result) => {
      invalidateStats();
      setDeleteAllOpen(false);
      toast.success(t("admin:settings.media.deleteAllToast", { count: result.removed }));
    },
    onError: () => toast.error(t("admin:settings.media.actionFailed")),
  });

  const { attachmentLimit, stats, ttl } = data;
  const ttlFieldId = useId();
  const attachmentLimitFieldId = useId();

  const actionsDisabled = !data.uploadEnabled;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <HardDrive className="size-5" />
          {t("admin:settings.media.title")}
        </CardTitle>
        <CardDescription className="max-w-prose">
          {t("admin:settings.media.description")}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* Upload capability (read-only, from deploy env) */}
        <UploadStatusRow uploadEnabled={data.uploadEnabled} />

        <AttachmentLimitSection
          attachmentLimit={attachmentLimit}
          fieldId={attachmentLimitFieldId}
          saving={updateTtl.isPending}
          onSave={(bytes, onSuccess) =>
            updateTtl.mutate({ mediaAttachmentMaxBytes: bytes }, { onSuccess })
          }
        />

        {/* Editable TTL */}
        <TtlSection
          ttl={ttl}
          fieldId={ttlFieldId}
          saving={updateTtl.isPending}
          onSave={(hours, onSuccess) =>
            updateTtl.mutate({ mediaAssetTtlHours: hours }, { onSuccess })
          }
        />

        {/* Aggregate stats (counts only) */}
        <MediaStatsGrid stats={stats} />

        {/* Purge expired */}
        <PurgeExpiredRow
          disabled={actionsDisabled || purgeExpired.isPending}
          purging={purgeExpired.isPending}
          onPurge={() => purgeExpired.mutate()}
        />

        {/* Danger zone: delete all */}
        <DeleteAllRow
          disabled={actionsDisabled || stats.assetCount === 0}
          onDeleteAll={() => setDeleteAllOpen(true)}
        />
      </CardContent>

      <ConfirmDeleteDialog
        open={deleteAllOpen}
        onOpenChange={setDeleteAllOpen}
        title={t("admin:settings.media.deleteAllConfirmTitle")}
        description={t("admin:settings.media.deleteAllConfirmDescription", {
          count: stats.assetCount,
        })}
        confirmToken={t("admin:settings.media.deleteAllConfirmToken")}
        typePrompt={t("admin:settings.media.deleteAllConfirmPrompt")}
        copyAriaLabel={t("admin:settings.media.deleteAllCopyLabel")}
        confirmLabel={t("admin:settings.media.deleteAllAction")}
        pendingLabel={t("admin:settings.media.deleting")}
        isPending={deleteAll.isPending}
        disabled={stats.assetCount === 0}
        onConfirm={() => deleteAll.mutate()}
      />
    </Card>
  );
}

function UploadStatusRow({ uploadEnabled }: { uploadEnabled: boolean }) {
  const { t } = useTranslation(["admin", "common"]);
  return (
    <div className="flex items-start justify-between gap-4 rounded-lg border p-4">
      <div className="space-y-1">
        <p className="font-medium">{t("admin:settings.media.uploadStatusTitle")}</p>
        <p className="max-w-prose text-sm text-muted-foreground">
          {uploadEnabled
            ? t("admin:settings.media.uploadStatusEnabled")
            : t("admin:settings.media.uploadStatusDisabled")}
        </p>
      </div>
    </div>
  );
}

function AttachmentLimitSection({
  attachmentLimit,
  fieldId,
  saving,
  onSave,
}: {
  attachmentLimit: MediaAdminStats["attachmentLimit"];
  fieldId: string;
  saving: boolean;
  onSave: (bytes: number, onSuccess: () => void) => void;
}) {
  const { t } = useTranslation(["admin", "common"]);
  const attachmentLimitForm = useForm({
    defaultValues: { bytes: String(attachmentLimit.configuredBytes) },
    validators: {
      onChange: z.object({
        bytes: z
          .string()
          .refine((v) => /^\d+$/.test(v.trim()), t("admin:settings.media.attachmentLimitInvalid"))
          .refine(
            (v) => Number(v) >= MEDIA_ATTACHMENT_MAX_BYTES_MIN,
            t("admin:settings.media.attachmentLimitMinimum", {
              min: formatBytes(MEDIA_ATTACHMENT_MAX_BYTES_MIN),
            }),
          )
          .refine(
            (v) => Number(v) <= MEDIA_ATTACHMENT_MAX_BYTES_MAX,
            t("admin:settings.media.attachmentLimitMaximum", {
              max: formatBytes(MEDIA_ATTACHMENT_MAX_BYTES_MAX),
            }),
          ),
      }),
    },
    onSubmit: ({ value }) => {
      onSave(Number(value.bytes), () =>
        toast.success(t("admin:settings.media.attachmentLimitSavedToast")),
      );
    },
  });

  return (
    <div className="space-y-3 rounded-lg border p-4">
      <div className="space-y-1">
        <p className="font-medium">{t("admin:settings.media.attachmentLimitTitle")}</p>
        <p className="max-w-prose text-sm text-muted-foreground">
          {t("admin:settings.media.attachmentLimitDescription")}
        </p>
        <p className="max-w-prose text-sm text-muted-foreground">
          {attachmentLimit.deploymentMaxBytes === null
            ? t("admin:settings.media.attachmentLimitNoDeploymentCap")
            : t("admin:settings.media.attachmentLimitDeploymentCap", {
                max: formatBytes(attachmentLimit.deploymentMaxBytes),
              })}
        </p>
        <p className="max-w-prose text-sm text-muted-foreground">
          {t("admin:settings.media.attachmentLimitEffective", {
            max: formatBytes(attachmentLimit.effectiveBytes),
          })}
        </p>
      </div>
      <form
        className="flex flex-wrap items-start gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          e.stopPropagation();
          void attachmentLimitForm.handleSubmit();
        }}
      >
        <attachmentLimitForm.Field name="bytes">
          {(field) => (
            <div className="space-y-1">
              <Label htmlFor={fieldId} className="sr-only">
                {t("admin:settings.media.attachmentLimitTitle")}
              </Label>
              <Input
                id={fieldId}
                className="min-h-[44px] w-40"
                type="number"
                inputMode="numeric"
                min={MEDIA_ATTACHMENT_MAX_BYTES_MIN}
                max={MEDIA_ATTACHMENT_MAX_BYTES_MAX}
                value={field.state.value}
                onBlur={field.handleBlur}
                onChange={(e) => field.handleChange(e.target.value)}
              />
              <FieldErrors field={field} />
            </div>
          )}
        </attachmentLimitForm.Field>
        <SaveButton saving={saving} />
      </form>
    </div>
  );
}

function TtlSection({
  ttl,
  fieldId,
  saving,
  onSave,
}: {
  ttl: MediaAdminStats["ttl"];
  fieldId: string;
  saving: boolean;
  onSave: (hours: number, onSuccess: () => void) => void;
}) {
  const { t } = useTranslation(["admin", "common"]);
  const ttlForm = useForm({
    defaultValues: { hours: String(ttl.hours) },
    validators: {
      onChange: z.object({
        hours: z
          .string()
          .refine((v) => /^\d+$/.test(v.trim()), t("admin:settings.media.ttlInvalid"))
          .refine(
            (v) => {
              const n = Number(v);
              return n >= ttl.min && n <= ttl.max;
            },
            t("admin:settings.media.ttlRange", { min: ttl.min, max: ttl.max }),
          ),
      }),
    },
    onSubmit: ({ value }) => {
      onSave(Number(value.hours), () => toast.success(t("admin:settings.media.ttlSavedToast")));
    },
  });

  return (
    <div className="space-y-3 rounded-lg border p-4">
      <div className="space-y-1">
        <p className="font-medium">{t("admin:settings.media.ttlTitle")}</p>
        <p className="max-w-prose text-sm text-muted-foreground">
          {t("admin:settings.media.ttlDescription")}
        </p>
        <p className="max-w-prose text-sm text-muted-foreground">
          {t("admin:settings.media.ttlHint", { min: ttl.min, max: ttl.max })}
        </p>
      </div>
      <form
        className="flex flex-wrap items-start gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          e.stopPropagation();
          void ttlForm.handleSubmit();
        }}
      >
        <ttlForm.Field name="hours">
          {(field) => (
            <div className="space-y-1">
              <Label htmlFor={fieldId} className="sr-only">
                {t("admin:settings.media.ttlTitle")}
              </Label>
              <Input
                id={fieldId}
                className="min-h-[44px] w-28"
                type="number"
                inputMode="numeric"
                min={ttl.min}
                max={ttl.max}
                value={field.state.value}
                onBlur={field.handleBlur}
                onChange={(e) => field.handleChange(e.target.value)}
              />
              <FieldErrors field={field} />
            </div>
          )}
        </ttlForm.Field>
        <SaveButton saving={saving} />
      </form>
    </div>
  );
}

function SaveButton({ saving }: { saving: boolean }) {
  const { t } = useTranslation(["admin", "common"]);
  return (
    <Button type="submit" className="min-h-[44px]" disabled={saving}>
      {saving ? t("admin:settings.updating") : t("common:actions.save")}
    </Button>
  );
}

function MediaStatsGrid({ stats }: { stats: MediaAdminStats["stats"] }) {
  const { t } = useTranslation(["admin", "common"]);
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
      <MediaStat
        label={t("admin:settings.media.statAssetCount")}
        value={String(stats.assetCount)}
      />
      <MediaStat
        label={t("admin:settings.media.statTotalBytes")}
        value={formatBytes(stats.totalBytes)}
      />
      <MediaStat label={t("admin:settings.media.statExpired")} value={String(stats.expiredCount)} />
    </div>
  );
}

function PurgeExpiredRow({
  disabled,
  purging,
  onPurge,
}: {
  disabled: boolean;
  purging: boolean;
  onPurge: () => void;
}) {
  const { t } = useTranslation(["admin", "common"]);
  return (
    <div className="flex items-start justify-between gap-4 rounded-lg border p-4">
      <div className="space-y-1">
        <p className="font-medium">{t("admin:settings.media.purgeTitle")}</p>
        <p className="max-w-prose text-sm text-muted-foreground">
          {t("admin:settings.media.purgeDescription")}
        </p>
      </div>
      <Button
        variant="outline"
        size="sm"
        className="min-h-[44px]"
        disabled={disabled}
        onClick={onPurge}
      >
        {purging ? t("admin:settings.media.purging") : t("admin:settings.media.purgeAction")}
      </Button>
    </div>
  );
}

function DeleteAllRow({ disabled, onDeleteAll }: { disabled: boolean; onDeleteAll: () => void }) {
  const { t } = useTranslation(["admin", "common"]);
  return (
    <div className="flex items-start justify-between gap-4 rounded-lg border border-destructive/40 p-4">
      <div className="space-y-1">
        <p className="flex items-center gap-2 font-medium text-destructive">
          <Trash2 className="size-4" />
          {t("admin:settings.media.deleteAllTitle")}
        </p>
        <p className="max-w-prose text-sm text-muted-foreground">
          {t("admin:settings.media.deleteAllDescription")}
        </p>
      </div>
      <Button
        variant="destructive"
        size="sm"
        className="min-h-[44px]"
        disabled={disabled}
        onClick={onDeleteAll}
      >
        {t("admin:settings.media.deleteAllAction")}
      </Button>
    </div>
  );
}

function MediaStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border p-4">
      <p className="text-sm text-muted-foreground">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums">{value}</p>
    </div>
  );
}

function FieldErrors({
  field,
}: {
  field: { state: { meta: { errors: Array<{ message?: string } | string | undefined> } } };
}) {
  const firstMessage = field.state.meta.errors.reduce<string | null>((acc, e) => {
    if (acc) return acc;
    const msg = typeof e === "string" ? e : e?.message;
    return msg ?? null;
  }, null);
  if (!firstMessage) return null;
  return <p className="text-sm text-destructive">{firstMessage}</p>;
}

function SettingsSkeleton() {
  const { t } = useTranslation("admin");
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Shield className="size-5" />
          <span className="sr-only">{t("settings.securityTitle")}</span>
          <Skeleton className="h-5 w-32" />
        </CardTitle>
        <CardDescription className="max-w-prose">
          <Skeleton className="h-4 w-64" />
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-start justify-between gap-4 rounded-lg border p-4">
          <div className="flex-1 space-y-2">
            <Skeleton className="h-5 w-56" />
            <Skeleton className="h-4 w-full max-w-md" />
            <Skeleton className="h-4 w-3/4" />
          </div>
          <Skeleton className="h-9 w-20" />
        </div>
        <div className="flex items-start justify-between gap-4 rounded-lg border p-4">
          <div className="flex-1 space-y-2">
            <Skeleton className="h-5 w-48" />
            <Skeleton className="h-4 w-full max-w-md" />
            <Skeleton className="h-4 w-40" />
          </div>
          <Skeleton className="h-11 w-11 rounded-full" />
        </div>
      </CardContent>
    </Card>
  );
}

function MediaPolicySkeleton() {
  const { t } = useTranslation("admin");
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <HardDrive className="size-5" />
          <span className="sr-only">{t("settings.media.title")}</span>
          <Skeleton className="h-5 w-32" />
        </CardTitle>
        <CardDescription className="max-w-prose">
          <Skeleton className="h-4 w-64" />
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <Skeleton className="h-16 w-full rounded-lg" />
        <Skeleton className="h-28 w-full rounded-lg" />
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Skeleton className="h-20 w-full rounded-lg" />
          <Skeleton className="h-20 w-full rounded-lg" />
          <Skeleton className="h-20 w-full rounded-lg" />
        </div>
        <Skeleton className="h-16 w-full rounded-lg" />
        <Skeleton className="h-16 w-full rounded-lg" />
      </CardContent>
    </Card>
  );
}
