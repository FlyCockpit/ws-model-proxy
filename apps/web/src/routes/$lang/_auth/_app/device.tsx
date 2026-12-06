import { useForm } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { Button } from "@ws-model-proxy/ui/components/button";
import { Card, CardContent, CardHeader, CardTitle } from "@ws-model-proxy/ui/components/card";
import { Input } from "@ws-model-proxy/ui/components/input";
import { Label } from "@ws-model-proxy/ui/components/label";
import { Skeleton } from "@ws-model-proxy/ui/components/skeleton";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import { InlineRetry } from "@/components/inline-retry";
import { ModelAccessReview } from "@/components/model-login/model-access-review";
import { orpc } from "@/utils/orpc";

export const Route = createFileRoute("/$lang/_auth/_app/device")({
  staticData: { pendingShape: "form", pendingWidth: "narrow" },
  // A device code is always typed by the person, never read from search parameters.
  validateSearch: () => ({}),
  beforeLoad: ({ location }) => {
    const search = new URLSearchParams(location.searchStr);
    if (search.has("user_code")) {
      search.delete("user_code");
      const query = search.toString();
      throw redirect({
        href: `${location.pathname}${query ? `?${query}` : ""}${location.hash ? `#${location.hash}` : ""}`,
        replace: true,
      });
    }
  },
  component: DeviceLoginPage,
});

function formatCode(value: string) {
  const code = value
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 8);
  return code.length > 4 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
}

function deviceError(error: unknown) {
  if (typeof error !== "object" || error === null || !("code" in error)) return "failed";
  if (error.code === "NOT_FOUND") return "wrong";
  if (error.code === "CONFLICT") return "used";
  if (error.code === "TOO_MANY_REQUESTS") return "limited";
  if (error.code === "BAD_REQUEST" && "message" in error && error.message === "expired")
    return "expired";
  if (error.code === "FORBIDDEN" && "message" in error && error.message === "device_login_disabled")
    return "disabled";
  return "failed";
}

function DeviceLoginPage() {
  const { t } = useTranslation("access");
  const id = useId();
  const queryClient = useQueryClient();
  const [done, setDone] = useState<"approved" | "denied" | null>(null);
  const status = useQuery({
    ...orpc.deviceLogin.status.queryOptions(),
    retry: false,
    refetchOnWindowFocus: "always",
  });
  // Explicit lookup is a POST mutation: the human code never becomes a URL or a query key.
  const lookup = useMutation({
    ...orpc.deviceLogin.lookup.mutationOptions(),
    gcTime: 0,
    retry: false,
    meta: { skipGlobalErrorToast: true },
  });
  const approve = useMutation({
    ...orpc.deviceLogin.approve.mutationOptions(),
    gcTime: 0,
    retry: false,
    meta: { skipGlobalErrorToast: true },
  });
  const deny = useMutation({
    ...orpc.deviceLogin.deny.mutationOptions(),
    gcTime: 0,
    retry: false,
    meta: { skipGlobalErrorToast: true },
  });
  const form = useForm({
    defaultValues: { userCode: "" },
    validators: { onSubmit: z.object({ userCode: z.string().regex(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/) }) },
    onSubmit: async ({ value }) => {
      lookup.reset();
      approve.reset();
      deny.reset();
      await lookup.mutateAsync({ userCode: value.userCode }).catch(() => undefined);
    },
  });
  const finish = (result: "approved" | "denied") => {
    setDone(result);
    form.reset();
    lookup.reset();
    approve.reset();
    deny.reset();
    if (result === "approved")
      void queryClient.invalidateQueries({ queryKey: orpc.access.connectedApps.list.key() });
  };
  const retry = async () => {
    const result = await status.refetch();
    if (result.data?.enabled && !result.isError) {
      lookup.reset();
      approve.reset();
      deny.reset();
      const userCode = form.getFieldValue("userCode");
      if (/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(userCode))
        await lookup.mutateAsync({ userCode }).catch(() => undefined);
    }
  };
  const error = approve.error ?? deny.error ?? lookup.error;
  const errorKind = error ? deviceError(error) : null;
  const disabled = status.data?.enabled === false || errorKind === "disabled";
  const busy = approve.isPending || deny.isPending;
  const isTransientActionError = Boolean(
    (approve.error ?? deny.error) && (errorKind === "failed" || errorKind === "limited"),
  );
  return (
    <div className="mx-auto flex w-full min-w-0 max-w-xl flex-col gap-4">
      {done ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-2xl">
              <h1>{t(`codeLogin.${done}`)}</h1>
            </CardTitle>
            <p role="status" className="text-sm text-muted-foreground">
              {t("codeLogin.done")}
            </p>
          </CardHeader>
        </Card>
      ) : status.isPending ? (
        <Skeleton className="h-64 w-full" />
      ) : status.isError ? (
        <InlineRetry message={t("codeLogin.statusFailed")} onRetry={retry} />
      ) : disabled ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-2xl">
              <h1>{t("codeLogin.title")}</h1>
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <p role="alert" className="max-w-prose text-sm">
              {t("codeLogin.errors.disabled")}
            </p>
            <Button size="touch" disabled={status.isFetching} onClick={retry}>
              {t("common:actions.retry")}
            </Button>
          </CardContent>
        </Card>
      ) : (
        <>
          {errorKind ? (
            <p role="alert" className="max-w-prose rounded-md border p-3 text-sm text-destructive">
              {t(`codeLogin.errors.${errorKind}`)}
            </p>
          ) : null}
          {lookup.data && (!errorKind || isTransientActionError) ? (
            <ModelAccessReview
              machineName={lookup.data.machineName}
              busy={busy}
              onApprove={async (access) => {
                approve.reset();
                deny.reset();
                await approve
                  .mutateAsync({ userCode: lookup.data.userCode, ...access })
                  .then(() => finish("approved"))
                  .catch(() => undefined);
              }}
              onDeny={() => {
                approve.reset();
                deny.reset();
                deny.mutate(
                  { userCode: lookup.data.userCode },
                  { onSuccess: () => finish("denied") },
                );
              }}
            />
          ) : (
            <Card className="min-w-0">
              <CardHeader>
                <CardTitle className="text-2xl">
                  <h1>{t("codeLogin.title")}</h1>
                </CardTitle>
                <p className="max-w-prose text-sm text-muted-foreground">
                  {t("codeLogin.description")}
                </p>
              </CardHeader>
              <CardContent>
                <form
                  className="space-y-4"
                  onSubmit={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    void form.handleSubmit();
                  }}
                >
                  <form.Field name="userCode">
                    {(field) => (
                      <div className="space-y-2">
                        <Label htmlFor={id}>{t("codeLogin.code")}</Label>
                        <Input
                          id={id}
                          className="min-h-11 font-mono text-lg tracking-widest"
                          autoComplete="off"
                          autoCapitalize="characters"
                          spellCheck={false}
                          placeholder={t("codeLogin.codePlaceholder")}
                          aria-describedby={`${id}-hint`}
                          aria-invalid={field.state.meta.errors.length > 0}
                          value={field.state.value}
                          onBlur={field.handleBlur}
                          onChange={(event) => {
                            field.handleChange(formatCode(event.target.value));
                            lookup.reset();
                            approve.reset();
                            deny.reset();
                          }}
                          disabled={lookup.isPending}
                        />
                        <p id={`${id}-hint`} className="max-w-prose text-xs text-muted-foreground">
                          {t("codeLogin.codeHint")}
                        </p>
                        {field.state.meta.errors.length > 0 ? (
                          <p role="alert" className="text-sm text-destructive">
                            {t("codeLogin.invalidFormat")}
                          </p>
                        ) : null}
                      </div>
                    )}
                  </form.Field>
                  <Button type="submit" size="touch" disabled={lookup.isPending}>
                    {t(lookup.isPending ? "codeLogin.checking" : "codeLogin.continue")}
                  </Button>
                </form>
              </CardContent>
            </Card>
          )}
        </>
      )}
    </div>
  );
}
