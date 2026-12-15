import { describe, expect, it } from "vitest";
import { pendingKitsForOrders, type OrderForKits } from "./kits-on-order";

const order = (over: Partial<OrderForKits> = {}): OrderForKits => ({
  id: "o1",
  order_number: "UT1002",
  placed_at: "2026-12-01T10:00:00Z",
  financial_status: "paid",
  fulfillment_status: null,
  cancelled_at: null,
  order_items: [{ quantity: 1, is_test_kit: true }],
  kits: [],
  ...over,
});

describe("pendingKitsForOrders", () => {
  it("shows a paid kit that fulfilment has not linked yet", () => {
    expect(pendingKitsForOrders([order()])).toEqual([{ orderId: "o1", orderNumber: "UT1002", placedAt: "2026-12-01T10:00:00Z" }]);
  });

  it("disappears once a kit code points at the order", () => {
    expect(pendingKitsForOrders([order({ kits: [{ id: "k1" }] })])).toEqual([]);
  });

  it("counts quantities and shows only the kits still to come", () => {
    expect(pendingKitsForOrders([order({ order_items: [{ quantity: 2, is_test_kit: true }], kits: [{ id: "k1" }] })])).toHaveLength(1);
  });

  it("ignores supplements and orders with no test kit", () => {
    expect(pendingKitsForOrders([order({ order_items: [{ quantity: 3, is_test_kit: false }] })])).toEqual([]);
    expect(pendingKitsForOrders([order({ order_items: null })])).toEqual([]);
  });

  it("hides refunded, voided and cancelled orders", () => {
    expect(pendingKitsForOrders([order({ financial_status: "refunded" })])).toEqual([]);
    expect(pendingKitsForOrders([order({ financial_status: "voided" })])).toEqual([]);
    expect(pendingKitsForOrders([order({ cancelled_at: "2026-12-02T09:00:00Z" })])).toEqual([]);
  });

  it("stops once Shopify marks the order fulfilled, even if the buyer passed the kit on", () => {
    expect(pendingKitsForOrders([order({ fulfillment_status: "fulfilled", kits: [] })])).toEqual([]);
    expect(pendingKitsForOrders([order({ fulfillment_status: "partial", order_items: [{ quantity: 2, is_test_kit: true }], kits: [{ id: "k1" }] })])).toHaveLength(1);
  });

  it("never goes negative when a replacement kit was also linked", () => {
    expect(pendingKitsForOrders([order({ kits: [{ id: "k1" }, { id: "k2" }] })])).toEqual([]);
  });

  it("lists the newest order first", () => {
    const older = order({ id: "o0", order_number: "UT1001", placed_at: "2026-11-20T10:00:00Z" });
    expect(pendingKitsForOrders([older, order()]).map((k) => k.orderNumber)).toEqual(["UT1002", "UT1001"]);
  });
});
