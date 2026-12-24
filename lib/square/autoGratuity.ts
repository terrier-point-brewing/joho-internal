import type { Order } from "@/types/square";

/** Automatic gratuity on one order, in cents. Only AUTO_GRATUITY charges —
 *  a CUSTOM service charge (a rental fee, say) is house revenue, not tips. */
export function autoGratuityCents(order: Pick<Order, "service_charges">): number {
  return (order.service_charges ?? [])
    .filter(sc => sc.type === "AUTO_GRATUITY")
    .reduce((sum, sc) => sum + (sc.applied_money?.amount ?? 0), 0);
}
