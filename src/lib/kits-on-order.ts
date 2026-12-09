import type { SupabaseClient } from "@supabase/supabase-js";

/*
 * Test kits that have been paid for but not yet linked to a kit code.
 *
 * A kit row only reaches the customer's account when fulfilment assigns a
 * code to the order. Until then the home page would say "order a test" to
 * someone who has just paid for one. Each test-kit line item on a live order
 * counts as one expected kit; kits already pointing at the order cancel
 * them out. What is left shows as "Being prepared".
 */
export type KitOnOrder = { orderId: string; orderNumber: string; placedAt: string };

export type OrderForKits = {
  id: string;
  order_number: string;
  placed_at: string;
  financial_status: string | null;
  fulfillment_status: string | null;
  cancelled_at?: string | null;
  order_items: { quantity: number; is_test_kit: boolean }[] | null;
  kits: { id: string }[] | null;
};

/**
 * An order still owes kits while it is paid, not cancelled and not yet
 * fulfilled. Shopify marks money returned as refunded or voided and a
 * cancelled order carries cancelled_at. Once the warehouse has fulfilled it
 * the kits have left: a buyer who then passes a kit on can no longer see
 * that kit row, and that must not read as "still being prepared".
 */
function orderStillOwesKits(order: OrderForKits): boolean {
  if (order.cancelled_at) return false;
  if (order.fulfillment_status === "fulfilled") return false;
  return !["refunded", "voided"].includes(order.financial_status ?? "");
}

/** One entry per expected-but-unlinked kit, newest order first. Pure, so it can be tested without a database. */
export function pendingKitsForOrders(orders: OrderForKits[]): KitOnOrder[] {
  const out: KitOnOrder[] = [];
  for (const order of orders) {
    if (!orderStillOwesKits(order)) continue;
    const expected = (order.order_items ?? []).filter((i) => i.is_test_kit).reduce((n, i) => n + Math.max(0, i.quantity), 0);
    const linked = (order.kits ?? []).length;
    for (let i = 0; i < expected - linked; i++) {
      out.push({ orderId: order.id, orderNumber: order.order_number, placedAt: order.placed_at });
    }
  }
  return out.sort((a, b) => (a.placedAt < b.placedAt ? 1 : a.placedAt > b.placedAt ? -1 : 0));
}

/** The signed-in customer's kits on order. Row-level security scopes orders, items and kits to their account. */
export async function loadKitsOnOrder(supabase: SupabaseClient): Promise<KitOnOrder[]> {
  const { data, error } = await supabase
    .from("orders")
    .select("id, order_number, placed_at, financial_status, fulfillment_status, cancelled_at:raw->>cancelled_at, order_items(quantity, is_test_kit), kits(id)")
    .eq("contains_test_kit", true)
    .order("placed_at", { ascending: false });
  if (error) {
    console.error("[kits-on-order] load failed", error);
    return [];
  }
  return pendingKitsForOrders((data ?? []) as unknown as OrderForKits[]);
}
