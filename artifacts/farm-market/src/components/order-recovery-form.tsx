import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  useRecoverOrderOwnership,
  getListOrdersQueryKey,
  getGetOrderQueryKey,
  getGetOrderOwnershipAuditQueryKey,
} from "@workspace/api-client-react";
import type { OrderOwnershipRecovery, OrderOwnershipRecoveryInputVerificationMethod } from "@workspace/api-client-react";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { ACCOUNT_ID_PATTERN, CASE_REF_PATTERN, METHOD_LABELS, statusOf } from "@/lib/order-recovery";

type Snapshot = {
  orderId: number;
  buyerUserId: string;
  verificationMethod: OrderOwnershipRecoveryInputVerificationMethod;
  evidenceReference: string;
};

export function RecoveryForm({ orderId, onForbidden, onSuccess, onRefreshAudit }: {
  orderId: number; onForbidden: () => void; onSuccess: (r: OrderOwnershipRecovery) => void; onRefreshAudit: () => Promise<void>;
}) {
  const queryClient = useQueryClient();
  const mutation = useRecoverOrderOwnership({ mutation: { retry: false } });
  const [buyer, setBuyer] = useState("");
  const [method, setMethod] = useState<OrderOwnershipRecoveryInputVerificationMethod | "">("");
  const [reference, setReference] = useState("");
  const [proofAck, setProofAck] = useState(false);
  const [destAck, setDestAck] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [outcome, setOutcome] = useState<{ kind: string; message: string } | null>(null);
  const inFlight = useRef(false);

  const review = (e: React.FormEvent) => {
    e.preventDefault();
    if (locked || refreshing) return;
    const b = buyer.trim();
    const r = reference.trim();
    const next: Record<string, string> = {};
    if (!ACCOUNT_ID_PATTERN.test(b)) next.buyer = "Enter the exact local account ID (no spaces, up to 255 characters).";
    if (!method) next.method = "Choose how the purchase was verified.";
    if (!CASE_REF_PATTERN.test(r)) next.reference = "3 to 200 characters: letters, digits and . _ : / - (must start with a letter or digit).";
    if (!proofAck) next.proofAck = "Confirm the purchase proof was independently verified.";
    if (!destAck) next.destAck = "Confirm destination account control was separately verified.";
    setErrors(next);
    if (Object.keys(next).length || !method) return;
    setOutcome(null);
    setSnapshot({ orderId, buyerUserId: b, verificationMethod: method, evidenceReference: r });
  };

  const confirm = () => {
    if (!snapshot || inFlight.current || mutation.isPending) return;
    inFlight.current = true;
    const s = snapshot;
    mutation.mutate(
      { id: s.orderId, data: { buyerUserId: s.buyerUserId, verificationMethod: s.verificationMethod, evidenceReference: s.evidenceReference } },
      {
        onSuccess: (rec) => {
          setSnapshot(null);
          setBuyer(""); setReference(""); setMethod(""); setProofAck(false); setDestAck(false);
          void queryClient.invalidateQueries({ queryKey: getListOrdersQueryKey() });
          void queryClient.invalidateQueries({ queryKey: getGetOrderQueryKey(s.orderId) });
          void queryClient.invalidateQueries({ queryKey: getGetOrderOwnershipAuditQueryKey(s.orderId) });
          onSuccess(rec);
        },
        onError: (err) => {
          setSnapshot(null);
          const st = statusOf(err);
          if (st === 403) {
            setBuyer(""); setReference(""); setMethod(""); setProofAck(false); setDestAck(false);
            onForbidden();
            return;
          }
          if (st === 404) setOutcome({ kind: "404", message: "The order or the destination account was not found. Check the local account ID with the trusted account bridge. No change was made." });
          else if (st === 409) setOutcome({ kind: "409", message: "Conflict: this order was claimed or recovered while you were working. Stop and investigate the audit by looking up the order again. Do not resubmit." });
          else if (st === 400 || st === 422) setOutcome({ kind: "invalid", message: "The server rejected the request as invalid. Review the values. No change was made." });
          else setOutcome({ kind: "uncertain", message: "The result is uncertain (network or server failure). It was not retried. Look up the order again to check whether the recovery was recorded before taking any further action." });
        },
        onSettled: () => { inFlight.current = false; },
      },
    );
  };

  const busy = mutation.isPending;
  const locked = outcome?.kind === "409" || outcome?.kind === "uncertain";
  const [refreshing, setRefreshing] = useState(false);

  const refreshAudit = async () => {
    setRefreshing(true);
    try {
      await onRefreshAudit();
      setOutcome(null);
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <>
      <form onSubmit={review} className="space-y-5 rounded-2xl border border-border bg-card p-5" data-testid="form-recovery" noValidate>
        <div>
          <h3 className="text-lg font-semibold">Recover order #{orderId}</h3>
          <p className="text-sm text-muted-foreground">This order is unclaimed. Complete every step of the verification guidance first.</p>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="buyer-id">Destination local account ID</Label>
          <Input id="buyer-id" autoComplete="off" spellCheck={false} maxLength={255} className="font-mono"
            value={buyer} onChange={(e) => setBuyer(e.target.value)} disabled={busy} data-testid="input-buyer-id" />
          <p className="text-xs text-muted-foreground">An existing local account ID from the trusted bridge. Not an email address.</p>
          {errors.buyer && <p className="text-sm text-destructive" data-testid="error-buyer-id">{errors.buyer}</p>}
        </div>

        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Verification method</legend>
          {(Object.keys(METHOD_LABELS) as OrderOwnershipRecoveryInputVerificationMethod[]).map((m) => (
            <label key={m} className={`flex cursor-pointer items-center gap-3 rounded-lg border p-3 text-sm ${method === m ? "border-primary bg-primary/5" : "border-border"}`}>
              <input type="radio" name="method" value={m} checked={method === m} disabled={busy}
                onChange={() => setMethod(m)} className="accent-[hsl(var(--primary))]" data-testid={`radio-method-${m}`} />
              {METHOD_LABELS[m]}
            </label>
          ))}
          {errors.method && <p className="text-sm text-destructive" data-testid="error-method">{errors.method}</p>}
        </fieldset>

        <div className="space-y-1.5">
          <Label htmlFor="case-ref">Support case reference</Label>
          <Input id="case-ref" autoComplete="off" spellCheck={false} maxLength={200} className="font-mono"
            placeholder="CASE-2025-0417" value={reference} onChange={(e) => setReference(e.target.value)} disabled={busy} data-testid="input-case-reference" />
          <p className="text-xs text-muted-foreground">Restricted reference to the case file. Do not paste evidence itself.</p>
          {errors.reference && <p className="text-sm text-destructive" data-testid="error-case-reference">{errors.reference}</p>}
        </div>

        <div className="space-y-3 rounded-lg bg-muted/60 p-4">
          <label className="flex items-start gap-3 text-sm">
            <Checkbox checked={proofAck} onCheckedChange={(v) => setProofAck(v === true)} disabled={busy} data-testid="checkbox-proof-ack" className="mt-0.5" />
            <span>I independently verified proof of purchase (reconciled receipt or verified payment record). Knowledge of order details was not treated as proof.</span>
          </label>
          {errors.proofAck && <p className="text-sm text-destructive" data-testid="error-proof-ack">{errors.proofAck}</p>}
          <label className="flex items-start gap-3 text-sm">
            <Checkbox checked={destAck} onCheckedChange={(v) => setDestAck(v === true)} disabled={busy} data-testid="checkbox-destination-ack" className="mt-0.5" />
            <span>I separately verified that the requester controls this authenticated destination account through the trusted bridge, without email matching.</span>
          </label>
          {errors.destAck && <p className="text-sm text-destructive" data-testid="error-destination-ack">{errors.destAck}</p>}
        </div>

        {outcome && (
          <div className={`rounded-lg border p-3 text-sm ${outcome.kind === "409" || outcome.kind === "uncertain" ? "border-accent/40 bg-accent/10" : "border-destructive/30 bg-destructive/5"}`}
            data-testid={`state-recovery-error-${outcome.kind}`}>
            {outcome.message}
            {locked && (
              <div className="mt-3">
                <Button type="button" variant="outline" size="sm" onClick={() => void refreshAudit()} disabled={refreshing} data-testid="button-refresh-audit">
                  <RefreshCw className={`mr-2 h-4 w-4 ${refreshing ? "animate-spin" : ""}`} /> Refresh audit
                </Button>
              </div>
            )}
          </div>
        )}

        <Button type="submit" disabled={busy || locked || refreshing} data-testid="button-review-recovery">Review recovery</Button>
      </form>

      <AlertDialog open={snapshot !== null} onOpenChange={(o) => { if (!o && !busy) setSnapshot(null); }}>
        <AlertDialogContent data-testid="dialog-confirm-recovery">
          <AlertDialogHeader>
            <AlertDialogTitle>Confirm order recovery</AlertDialogTitle>
            <AlertDialogDescription>This permanently links the order and is recorded in the audit log.</AlertDialogDescription>
          </AlertDialogHeader>
          {snapshot && (
            <dl className="grid gap-2 rounded-lg bg-muted p-4 text-sm sm:grid-cols-[150px_1fr]">
              <dt className="text-muted-foreground">Order</dt>
              <dd className="font-mono" data-testid="confirm-order-id">#{snapshot.orderId}</dd>
              <dt className="text-muted-foreground">Destination account</dt>
              <dd className="font-mono break-all" data-testid="confirm-buyer-id">{snapshot.buyerUserId}</dd>
              <dt className="text-muted-foreground">Method</dt>
              <dd data-testid="confirm-method">{METHOD_LABELS[snapshot.verificationMethod]}</dd>
              <dt className="text-muted-foreground">Case reference</dt>
              <dd className="font-mono break-all" data-testid="confirm-case-reference">{snapshot.evidenceReference}</dd>
            </dl>
          )}
          <AlertDialogFooter>
            <Button variant="outline" onClick={() => setSnapshot(null)} disabled={busy} data-testid="button-cancel-recovery">Cancel</Button>
            <Button onClick={confirm} disabled={busy} data-testid="button-confirm-recovery">
              {busy ? "Recovering..." : "Recover order"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
