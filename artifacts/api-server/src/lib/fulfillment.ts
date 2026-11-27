import { UpdateOrderStatusBody, type FulfillmentStatus } from "@workspace/api-zod";

const transitions: Record<FulfillmentStatus, readonly FulfillmentStatus[]> = {
  pending: ["confirmed", "cancelled"],
  confirmed: ["shipped", "cancelled"],
  shipped: ["delivered"],
  delivered: [],
  cancelled: [],
};

export function canTransitionFulfillment(from: string, to: FulfillmentStatus): boolean {
  const current = UpdateOrderStatusBody.shape.status.safeParse(from);
  return current.success &&
    (current.data === to || transitions[current.data].includes(to));
}
