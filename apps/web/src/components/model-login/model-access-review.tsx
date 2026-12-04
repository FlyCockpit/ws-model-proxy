import { useForm } from "@tanstack/react-form";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@ws-model-proxy/ui/components/button";
import { Card, CardContent, CardHeader, CardTitle } from "@ws-model-proxy/ui/components/card";
import { Skeleton } from "@ws-model-proxy/ui/components/skeleton";
import { Laptop } from "lucide-react";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { InlineRetry } from "@/components/inline-retry";
import { type ModelAccess, modelAccessSchema } from "@/lib/model-access";
import { orpc } from "@/utils/orpc";

/** Shared by device approval and the built-in client's browser consent. */
export function ModelAccessReview({
  machineName,
  busy,
  onApprove,
  onDeny,
}: {
  machineName: string | null;
  busy: boolean;
  onApprove: (access: ModelAccess) => Promise<void>;
  onDeny: () => void;
}) {
  const { t } = useTranslation("access");
  const id = useId();
  const form = useForm({
    defaultValues: { poolIds: null, expiresInDays: 90 } as ModelAccess,
    validators: { onSubmit: modelAccessSchema },
    onSubmit: async ({ value }) => {
      await onApprove(value);
    },
  });
  const pools = useQuery(orpc.pools.list.queryOptions());
  // Exactly the callable pool choices used by Create API key, including usable shares.
  const usablePools = pools.data
    ? [
        ...pools.data.pools.map((pool) => ({
          id: pool.id,
          label: pool.callableIds[0] ?? pool.slug,
        })),
        ...pools.data.sharedWithMe
          .filter((pool) => pool.canUse)
          .map((pool) => ({ id: pool.poolId, label: pool.callableIds[0] ?? pool.poolId })),
      ]
    : [];
  return (
    <Card className="w-full min-w-0 max-w-xl">
      <CardHeader>
        <CardTitle className="text-2xl">
          <h1>{t("modelLogin.reviewTitle")}</h1>
        </CardTitle>
        <p className="flex min-w-0 items-center gap-2 font-medium">
          <Laptop aria-hidden="true" className="size-5 shrink-0" />
          {t("modelLogin.clientName")}
        </p>
        <p className="min-w-0 break-words font-medium">
          {machineName || t("modelLogin.unknownMachine")}
        </p>
        <p className="max-w-prose text-sm text-muted-foreground">{t("modelLogin.machineNote")}</p>
      </CardHeader>
      <CardContent className="min-w-0 space-y-4">
        <p className="max-w-prose text-sm">{t("modelLogin.permissions")}</p>
        <p className="max-w-prose text-sm text-muted-foreground">{t("modelLogin.refreshNote")}</p>
        <form
          className="min-w-0 space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            event.stopPropagation();
            void form.handleSubmit();
          }}
        >
          <fieldset disabled={busy} className="min-w-0 space-y-4">
            <form.Field name="poolIds">
              {(field) => (
                <fieldset className="min-w-0 space-y-2">
                  <legend className="text-sm font-medium">{t("modelLogin.pools")}</legend>
                  <label className="flex min-h-11 min-w-0 cursor-pointer items-center gap-3 text-sm">
                    <input
                      type="radio"
                      name={`${id}-pools`}
                      checked={field.state.value === null}
                      onChange={() => field.handleChange(null)}
                      className="accent-primary"
                    />
                    {t("modelLogin.allPools")}
                  </label>
                  <label className="flex min-h-11 min-w-0 cursor-pointer items-center gap-3 text-sm">
                    <input
                      type="radio"
                      name={`${id}-pools`}
                      checked={field.state.value !== null}
                      onChange={() => field.handleChange([])}
                      className="accent-primary"
                    />
                    {t("modelLogin.selectedPools")}
                  </label>
                  {field.state.value !== null ? (
                    <div className="min-w-0 space-y-1 rounded-md border p-2">
                      {pools.isPending ? (
                        <Skeleton className="h-11 w-full" />
                      ) : pools.isError ? (
                        <InlineRetry
                          message={t("modelLogin.poolsFailed")}
                          onRetry={() => pools.refetch()}
                        />
                      ) : usablePools.length === 0 ? (
                        <p className="text-sm text-muted-foreground">{t("modelLogin.noPools")}</p>
                      ) : (
                        usablePools.map((pool) => (
                          <label
                            key={pool.id}
                            className="flex min-h-11 min-w-0 cursor-pointer items-center gap-3 text-sm"
                          >
                            <input
                              type="checkbox"
                              className="accent-primary"
                              checked={field.state.value?.includes(pool.id) ?? false}
                              onChange={(event) =>
                                field.handleChange(
                                  event.target.checked
                                    ? [...(field.state.value ?? []), pool.id]
                                    : (field.state.value ?? []).filter(
                                        (value) => value !== pool.id,
                                      ),
                                )
                              }
                            />
                            <span className="min-w-0 break-words font-mono">{pool.label}</span>
                          </label>
                        ))
                      )}
                      {field.state.meta.errors.length > 0 ? (
                        <p role="alert" className="text-sm text-destructive">
                          {t("modelLogin.pickPools")}
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                </fieldset>
              )}
            </form.Field>
            <form.Field name="expiresInDays">
              {(field) => (
                <fieldset className="min-w-0">
                  <legend className="text-sm font-medium">{t("modelLogin.expiry")}</legend>
                  <div className="grid grid-cols-2 gap-x-3 sm:grid-cols-4">
                    {([7, 30, 90, 365] as const).map((days) => (
                      <label
                        key={days}
                        className="flex min-h-11 cursor-pointer items-center gap-2 text-sm"
                      >
                        <input
                          type="radio"
                          name={`${id}-expiry`}
                          className="accent-primary"
                          checked={field.state.value === days}
                          onChange={() => field.handleChange(days)}
                        />
                        {t("modelLogin.days", { count: days })}
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}
            </form.Field>
            <p className="max-w-prose text-xs text-muted-foreground">
              {t("modelLogin.manageNote")}
            </p>
            <div className="flex flex-wrap gap-2">
              <form.Subscribe selector={(state) => state.values.poolIds}>
                {(poolIds) => (
                  <Button type="submit" size="touch" disabled={busy || poolIds?.length === 0}>
                    {t("modelLogin.approve")}
                  </Button>
                )}
              </form.Subscribe>
              <Button type="button" size="touch" variant="outline" onClick={onDeny}>
                {t("modelLogin.deny")}
              </Button>
            </div>
          </fieldset>
        </form>
      </CardContent>
    </Card>
  );
}
