import type { OrderStatus } from "../domain/order.js";
import type { Stores } from "../store/index.js";

export type OrderStatusView = {
  orderId: string;
  status: OrderStatus;
  attempts: number;
  failureReason?: string;
  totalCents: number;
};

export function getOrderStatus(
  stores: Stores,
  orderId: string,
): OrderStatusView | undefined {
  const order = stores.orders.get(orderId);
  if (order === undefined) return undefined;

  return {
    orderId: order.id,
    status: order.status,
    attempts: order.attempts,
    ...(order.failureReason === undefined
      ? {}
      : { failureReason: order.failureReason }),
    totalCents: order.totalCents,
  };
}
