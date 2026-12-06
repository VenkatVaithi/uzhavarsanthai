import type { OrderOwnershipRecoveryInputVerificationMethod } from "@workspace/api-client-react";

export const CASE_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{2,199}$/;
export const ACCOUNT_ID_PATTERN = /^\S{1,255}$/;

export const METHOD_LABELS: Record<OrderOwnershipRecoveryInputVerificationMethod, string> = {
  receipt_verified: "Receipt reconciled to the original sale",
  payment_record_verified: "Independently verified payment record",
};

export function statusOf(err: unknown): number | null {
  if (err && typeof err === "object" && "status" in err) {
    const s = (err as { status: unknown }).status;
    return typeof s === "number" ? s : null;
  }
  return null;
}
