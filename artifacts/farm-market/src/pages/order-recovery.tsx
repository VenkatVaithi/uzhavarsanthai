import { useEffect, useRef, useState } from "react";
import { METHOD_LABELS, statusOf } from "@/lib/order-recovery";
import { RecoveryForm } from "@/components/order-recovery-form";
import { Link } from "wouter";
import { useUser } from "@clerk/react";
import { useQueryClient } from "@tanstack/react-query";
import {
  useGetOrderRecoveryAccess,
  getGetOrderRecoveryAccessQueryKey,
  useGetOrderOwnershipAudit,
  getGetOrderOwnershipAuditQueryKey,
} from "@workspace/api-client-react";
import type {
  OrderOwnershipAudit,
  OrderOwnershipRecovery,
} from "@workspace/api-client-react";
import { ShieldCheck, ShieldAlert, Search, LogIn, RefreshCw, AlertTriangle, CheckCircle2, FileSearch, Lock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";

function formatDate(iso: string) {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? iso : d.toLocaleString();
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="container mx-auto max-w-4xl px-4 py-10 md:py-14">
      <div className="mb-8">
        <p className="text-xs font-semibold uppercase tracking-[0.18em] text-accent">Support desk</p>
        <h1 className="mt-2 text-3xl md:text-4xl font-bold">Order recovery</h1>
        <p className="mt-2 max-w-2xl text-muted-foreground">
          Restore a verified shopper's purchase history by linking one unclaimed order to their existing account.
          Every recovery is permanent and audited.
        </p>
      </div>
      {children}
    </div>
  );
}

function StatePanel({
  icon, title, body, action, tone = "neutral", testId,
}: {
  icon: React.ReactNode; title: string; body: React.ReactNode; action?: React.ReactNode;
  tone?: "neutral" | "danger"; testId: string;
}) {
  return (
    <div
      data-testid={testId}
      className={`rounded-2xl border p-8 text-center ${tone === "danger" ? "border-destructive/30 bg-destructive/5" : "border-border bg-card"}`}
    >
      <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-muted">{icon}</div>
      <h2 className="text-xl font-semibold">{title}</h2>
      <div className="mx-auto mt-2 max-w-md text-sm text-muted-foreground">{body}</div>
      {action && <div className="mt-6 flex justify-center">{action}</div>}
    </div>
  );
}

export default function OrderRecoveryPage() {
  const { isLoaded, isSignedIn, user } = useUser();
  const userId = user?.id ?? null;

  useEffect(() => {
    const previous = document.title;
    document.title = "Order recovery | Ulavar Santhai";
    return () => { document.title = previous; };
  }, []);

  if (!isLoaded) {
    return <Shell><Skeleton className="h-48 w-full rounded-2xl" data-testid="status-loading" /></Shell>;
  }
  if (!isSignedIn || !userId) {
    return (
      <Shell>
        <StatePanel
          testId="state-signed-out"
          icon={<LogIn className="h-5 w-5 text-primary" />}
          title="Sign in required"
          body="Order recovery is available to market administrators only. Sign in with your staff account to continue."
          action={<Button asChild data-testid="link-sign-in"><Link href="/sign-in">Log in</Link></Button>}
        />
      </Shell>
    );
  }
  return <Shell><AccessGate key={userId} userId={userId} /></Shell>;
}

function AccessGate({ userId }: { userId: string }) {
  const queryClient = useQueryClient();
  const accessKey = [...getGetOrderRecoveryAccessQueryKey(), userId];
  const access = useGetOrderRecoveryAccess({
    query: { queryKey: accessKey, enabled: true, retry: false, staleTime: 0, gcTime: 0 },
  });

  const revoke = () => {
    queryClient.setQueryData(accessKey, { allowed: false });
  };

  if (access.isLoading) {
    return (
      <div className="space-y-4" data-testid="status-loading">
        <Skeleton className="h-24 w-full rounded-2xl" />
        <Skeleton className="h-64 w-full rounded-2xl" />
      </div>
    );
  }
  const errStatus = access.isError ? statusOf(access.error) : null;
  if (errStatus === 401) {
    return (
      <StatePanel testId="state-signed-out" icon={<LogIn className="h-5 w-5 text-primary" />}
        title="Session expired" body="Please sign in again to continue."
        action={<Button asChild data-testid="link-sign-in"><Link href="/sign-in">Log in</Link></Button>} />
    );
  }
  if (errStatus === 403 || (access.data && !access.data.allowed)) {
    return (
      <StatePanel testId="state-denied" tone="danger" icon={<Lock className="h-5 w-5 text-destructive" />}
        title="Access denied (403)"
        body="Your account is not authorised to recover orders. If you believe this is a mistake, contact a market administrator." />
    );
  }
  if (access.isError || !access.data) {
    return (
      <StatePanel testId="state-access-error" icon={<AlertTriangle className="h-5 w-5 text-accent" />}
        title="Could not confirm your access"
        body="We could not reach the access check. Nothing has been changed."
        action={
          <Button variant="outline" onClick={() => void access.refetch()} disabled={access.isFetching} data-testid="button-retry-access">
            <RefreshCw className={`mr-2 h-4 w-4 ${access.isFetching ? "animate-spin" : ""}`} /> Try again
          </Button>
        } />
    );
  }
  return <RecoveryWorkspace userId={userId} onForbidden={revoke} />;
}

function Guidance() {
  return (
    <aside data-testid="panel-guidance" className="rounded-2xl border border-secondary/40 bg-secondary/10 p-5 text-sm">
      <div className="mb-3 flex items-center gap-2 font-semibold text-foreground">
        <ShieldCheck className="h-4 w-4 text-primary" /> Independent verification required
      </div>
      <ol className="list-decimal space-y-2 pl-5 text-foreground/85">
        <li><strong>Proof of purchase:</strong> a receipt reconciled to the original sale, <em>or</em> an independently verified payment record.</li>
        <li>Knowing the order's email, name, order number or contents is <strong>not</strong> proof of purchase.</li>
        <li><strong>Destination account:</strong> separately verify that the requester controls the authenticated destination account through the trusted account bridge.</li>
        <li>Never match accounts by email address. Use the exact local account ID confirmed through that bridge.</li>
      </ol>
    </aside>
  );
}

function RecoveryWorkspace({ userId, onForbidden }: { userId: string; onForbidden: () => void }) {
  const [orderInput, setOrderInput] = useState("");
  const [lookupId, setLookupId] = useState<number | null>(null);
  const [inputError, setInputError] = useState<string | null>(null);

  const submitLookup = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = orderInput.trim();
    if (!/^\d+$/.test(trimmed) || Number(trimmed) < 1 || Number(trimmed) > 2147483647) {
      setInputError("Enter a positive whole-number order ID.");
      return;
    }
    setInputError(null);
    setLookupId(Number(trimmed));
  };

  return (
    <div className="grid gap-6 md:grid-cols-[1fr_300px]">
      <div className="space-y-6 min-w-0">
        <form onSubmit={submitLookup} className="rounded-2xl border border-border bg-card p-5" data-testid="form-lookup">
          <Label htmlFor="order-id" className="text-sm font-semibold">Order ID</Label>
          <div className="mt-2 flex gap-2">
            <Input
              id="order-id"
              inputMode="numeric"
              autoComplete="off"
              placeholder="e.g. 1042"
              value={orderInput}
              onChange={(e) => {
                setOrderInput(e.target.value);
                if (lookupId !== null && e.target.value.trim() !== String(lookupId)) setLookupId(null);
              }}
              data-testid="input-order-id"
            />
            <Button type="submit" data-testid="button-lookup">
              <Search className="mr-2 h-4 w-4" /> Look up
            </Button>
          </div>
          {inputError && <p className="mt-2 text-sm text-destructive" data-testid="text-lookup-error">{inputError}</p>}
        </form>

        {lookupId !== null ? (
          <OrderAuditView key={`${userId}:${lookupId}`} userId={userId} orderId={lookupId} onForbidden={onForbidden} />
        ) : (
          <div className="rounded-2xl border border-dashed border-border p-8 text-center text-sm text-muted-foreground" data-testid="state-no-lookup">
            <FileSearch className="mx-auto mb-3 h-6 w-6" />
            Look up one order to see its current owner and recovery history.
          </div>
        )}
      </div>
      <div className="md:sticky md:top-24 h-fit"><Guidance /></div>
    </div>
  );
}

function RecoveryRecord({ rec, title, testId }: { rec: OrderOwnershipRecovery; title: string; testId: string }) {
  const rows: [string, string, string][] = [
    ["Recovery ID", String(rec.id), "recovery-id"],
    ["Order", `#${rec.orderId}`, "recovery-order"],
    ["Destination account", rec.buyerUserId, "recovery-buyer"],
    ["Method", METHOD_LABELS[rec.verificationMethod] ?? rec.verificationMethod, "recovery-method"],
    ["Case reference (restricted)", rec.evidenceReference, "recovery-reference"],
    ["Operator (local)", rec.operatorUserId, "recovery-operator"],
    ["Operator (Clerk)", rec.operatorClerkId, "recovery-operator-clerk"],
    ["Recorded", formatDate(rec.createdAt), "recovery-created"],
  ];
  return (
    <div data-testid={testId} className="rounded-xl border border-border bg-background/60 p-4">
      <p className="mb-3 text-sm font-semibold">{title}</p>
      <dl className="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-[180px_1fr]">
        {rows.map(([k, v, id]) => (
          <div key={id} className="contents">
            <dt className="text-muted-foreground">{k}</dt>
            <dd className="font-mono text-[13px] break-all" data-testid={`text-${id}`}>{v}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function OrderAuditView({ userId, orderId, onForbidden }: { userId: string; orderId: number; onForbidden: () => void }) {
  const onForbiddenRef = useRef(onForbidden);
  onForbiddenRef.current = onForbidden;
  const audit = useGetOrderOwnershipAudit(orderId, {
    query: {
      queryKey: [...getGetOrderOwnershipAuditQueryKey(orderId), userId],
      enabled: true, retry: false, staleTime: 0, gcTime: 0,
    },
  });
  const errStatus = audit.isError ? statusOf(audit.error) : null;

  useEffect(() => {
    if (errStatus === 403) onForbiddenRef.current();
  }, [errStatus]);

  if (audit.isLoading) {
    return <Skeleton className="h-56 w-full rounded-2xl" data-testid="status-audit-loading" />;
  }
  if (errStatus === 403) return null;
  if (errStatus === 404) {
    return (
      <StatePanel testId="state-order-missing" icon={<FileSearch className="h-5 w-5 text-muted-foreground" />}
        title={`Order #${orderId} not found`} body="No order exists with this ID. Check the receipt and try again." />
    );
  }
  if (audit.isError || !audit.data) {
    return (
      <StatePanel testId="state-audit-error" icon={<AlertTriangle className="h-5 w-5 text-accent" />}
        title="Lookup failed" body="The order could not be loaded. Nothing has been changed."
        action={<Button variant="outline" onClick={() => void audit.refetch()} disabled={audit.isFetching} data-testid="button-retry-audit">
          <RefreshCw className="mr-2 h-4 w-4" /> Retry lookup</Button>} />
    );
  }
  return <AuditResult audit={audit.data} onForbidden={onForbidden} refetch={async () => { await audit.refetch(); }} />;
}

function AuditResult({ audit, onForbidden, refetch }: {
  audit: OrderOwnershipAudit; onForbidden: () => void; refetch: () => Promise<void>;
}) {
  const [success, setSuccess] = useState<OrderOwnershipRecovery | null>(null);
  const { orderId, buyerUserId, recovery } = audit;

  if (success) {
    return (
      <div className="space-y-4 rounded-2xl border border-primary/30 bg-primary/5 p-5" data-testid="state-recovery-success">
        <div className="flex items-center gap-2 font-semibold text-primary">
          <CheckCircle2 className="h-5 w-5" /> Order #{success.orderId} recovered
        </div>
        <RecoveryRecord rec={success} title="Audit record" testId="card-success-audit" />
        <Button variant="outline" onClick={() => { setSuccess(null); void refetch(); }} data-testid="button-refresh-after-success">
          View current audit
        </Button>
      </div>
    );
  }

  let statusLabel: string;
  let statusTone: string;
  if (recovery) {
    statusLabel = "Previously recovered";
    statusTone = "bg-accent/15 text-accent";
  } else if (buyerUserId) {
    statusLabel = "Claimed (no recovery record)";
    statusTone = "bg-secondary/25 text-foreground";
  } else {
    statusLabel = "Unclaimed, no audit";
    statusTone = "bg-primary/10 text-primary";
  }

  return (
    <div className="space-y-5">
      <div className="rounded-2xl border border-border bg-card p-5" data-testid="card-audit">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-xl font-semibold" data-testid="text-audit-order">Order #{orderId}</h2>
          <span className={`rounded-full px-3 py-1 text-xs font-semibold ${statusTone}`} data-testid="status-ownership">{statusLabel}</span>
        </div>
        <dl className="mt-4 grid gap-2 text-sm sm:grid-cols-[180px_1fr]">
          <dt className="text-muted-foreground">Current owner account</dt>
          <dd className="font-mono text-[13px] break-all" data-testid="text-current-owner">
            {buyerUserId ?? (recovery ? "None (owning account no longer exists)" : "None")}
          </dd>
        </dl>
        {recovery && (
          <div className="mt-4">
            <RecoveryRecord rec={recovery} title="Prior recovery audit" testId="card-prior-recovery" />
          </div>
        )}
        {(buyerUserId || recovery) && (
          <p className="mt-4 flex gap-2 rounded-lg bg-muted p-3 text-sm" data-testid="text-recovery-blocked">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
            This order {recovery ? "was already recovered" : "is already linked to an account"}. It cannot be recovered again.
            Investigate the record above with the account owner instead.
          </p>
        )}
      </div>
      {!buyerUserId && !recovery && (
        <RecoveryForm orderId={orderId} onForbidden={onForbidden} onSuccess={setSuccess} onRefreshAudit={refetch} />
      )}
    </div>
  );
}
