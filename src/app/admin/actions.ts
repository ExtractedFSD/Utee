"use server";

import { revalidatePath } from "next/cache";
import { requireRole } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { logKitEvent } from "@/lib/events";
import { applyTrackingEvent } from "@/lib/tracking";
import { sendEmail, emails } from "@/lib/email";
import { KIT_REVERT_MAP, type KitStatus } from "@/lib/status";
import { formatKitCode, generateKitCode, normalizeKitCode } from "@/lib/kits";
import { getShipment, registerShipment, trackingEventFromWebhook, trackshipEnabled } from "@/lib/trackship";
import { issueReturnPostage, senderAddressFor } from "@/lib/postage";

/** Pre-print a batch of kit QR labels (status 'created', unassigned stock). */
const BATCH_MAX = 5000;
const INSERT_CHUNK = 500;

/**
 * A print run: one kit_batches row plus `quantity` kit codes in print order,
 * all 'generated' until the batch is marked as sent to the printer. Codes
 * are random, so an insert can clash with stock that already exists; each
 * chunk retries with fresh codes on a unique violation.
 */
export async function createKitBatch(input: { quantity: number; note?: string }) {
  const user = await requireRole(["admin"]);
  if (user.role !== "super_admin") return { error: "Only a super admin can generate kit codes" };
  const quantity = Number(input.quantity);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > BATCH_MAX) {
    return { error: `Choose between 1 and ${BATCH_MAX} kits` };
  }
  const note = (input.note ?? "").trim().slice(0, 200) || null;
  const admin = createAdminClient();

  const { data: batch, error: batchError } = await admin
    .from("kit_batches")
    .insert({ quantity, note, created_by: user.id })
    .select("id")
    .single();
  if (batchError || !batch) return { error: batchError?.message ?? "Could not create the batch" };

  for (let from = 1; from <= quantity; from += INSERT_CHUNK) {
    const to = Math.min(from + INSERT_CHUNK - 1, quantity);
    let inserted = false;
    let lastError = "";
    for (let attempt = 0; attempt < 5 && !inserted; attempt++) {
      const codes = new Set<string>();
      while (codes.size < to - from + 1) codes.add(generateKitCode());
      const rows = [...codes].map((code, i) => ({
        code,
        status: "generated",
        batch_id: batch.id,
        sequence_number: from + i,
      }));
      const { error } = await admin.from("kits").insert(rows);
      if (!error) inserted = true;
      // 23505 = unique_violation: a code already exists, so draw this chunk again.
      else if (error.code !== "23505") {
        lastError = error.message;
        break;
      } else lastError = error.message;
    }
    if (!inserted) {
      // Leave nothing half-made: drop what this batch inserted and the batch.
      await admin.from("kits").delete().eq("batch_id", batch.id);
      await admin.from("kit_batches").delete().eq("id", batch.id);
      return { error: `Could not generate unique kit codes. Please try again (${lastError})` };
    }
  }

  revalidatePath("/admin/kits/batches");
  return { ok: true, batchId: batch.id as number };
}

/** The labels exist: every generated kit in the batch becomes usable stock. */
export async function markBatchPrinted(batchId: number) {
  const user = await requireRole(["admin"]);
  if (user.role !== "super_admin") return { error: "Only a super admin can mark a batch as printed" };
  const admin = createAdminClient();
  const { data: batch } = await admin.from("kit_batches").select("id, sent_to_printer_at").eq("id", batchId).maybeSingle();
  if (!batch) return { error: "Batch not found" };
  if (batch.sent_to_printer_at) return { error: "This batch has already been marked as sent to the printer" };

  const { error } = await admin
    .from("kits")
    .update({ status: "printed" })
    .eq("batch_id", batchId)
    .eq("status", "generated");
  if (error) return { error: error.message };
  await admin
    .from("kit_batches")
    .update({ sent_to_printer_at: new Date().toISOString(), sent_to_printer_by: user.id })
    .eq("id", batchId);

  revalidatePath(`/admin/kits/batches/${batchId}`);
  revalidatePath("/admin/kits/batches");
  revalidatePath("/admin/kits");
  return { ok: true };
}

/**
 * Retires a code whose labels were spoiled or damaged. Only an unassigned
 * kit can be voided; a voided code can never be assigned, claimed or
 * scanned in again.
 */
export async function voidKit(kitId: string, reason: string) {
  const user = await requireRole(["admin"]);
  if (user.role !== "super_admin") return { error: "Only a super admin can void a kit code" };
  const why = reason.trim().slice(0, 300);
  if (!why) return { error: "A reason is required for the audit log" };
  const admin = createAdminClient();

  const { data: voided, error } = await admin
    .from("kits")
    .update({ status: "voided", voided_at: new Date().toISOString(), voided_by: user.id, void_reason: why })
    .eq("id", kitId)
    .in("status", ["generated", "printed"])
    .is("customer_id", null)
    .select("id, code, batch_id");
  if (error) return { error: error.message };
  if (!voided?.length) return { error: "Only an unassigned kit can be voided" };

  await logKitEvent(admin, {
    kitId,
    type: "system",
    label: "Kit code voided",
    detail: why,
    actorRole: "admin",
    actorId: user.id,
    visibleToCustomer: false,
  });

  revalidatePath(`/admin/kits/${kitId}`);
  if (voided[0].batch_id) revalidatePath(`/admin/kits/batches/${voided[0].batch_id}`);
  revalidatePath("/admin/kits");
  return { ok: true };
}

/**
 * Retail packing step: a kit that will be sold through a retailer or another
 * marketplace has no order and no buyer yet, but it does have a pre-paid
 * return label. Record that label's tracking number now so the sample's
 * journey back to the lab is tracked exactly like a store kit once the
 * buyer scans the QR and claims the kit. The kit stays unassigned
 * ('created') and claimable.
 */
export async function prepareRetailKit(input: { kitCode: string; returnTracking: string }) {
  const user = await requireRole(["admin", "fulfilment"]);
  const admin = createAdminClient();

  const kitCode = normalizeKitCode(input.kitCode);
  if (!kitCode) return { error: "That kit code isn't valid. Check the characters: it should look like UT-XXXX-XXXX" };
  const shown = formatKitCode(kitCode);
  const returnTrk = input.returnTracking.trim();
  if (!returnTrk) return { error: "The return tracking number is required" };

  const { data: kit } = await admin
    .from("kits")
    .select("id, status, customer_id")
    .eq("code", kitCode)
    .maybeSingle();
  if (!kit) return { error: `Kit ${shown} not found` };
  if (kit.status === "voided") return { error: `Kit ${shown} has been voided and can't be used` };
  if (kit.status === "generated") return { error: `Kit ${shown} is in a batch not yet marked as printed` };
  if (kit.status !== "printed" || kit.customer_id) {
    return { error: `Kit ${shown} is already assigned` };
  }

  const { data: clash } = await admin
    .from("shipments")
    .select("kits:kit_id(code)")
    .eq("tracking_number", returnTrk)
    .maybeSingle();
  if (clash) {
    const clashKit = (clash.kits as unknown as { code: string } | null)?.code ?? "another kit";
    return { error: `Tracking number ${returnTrk} is already used on ${clashKit}` };
  }

  const { error: shipmentError } = await admin
    .from("shipments")
    .insert({ kit_id: kit.id, direction: "return", tracking_number: returnTrk });
  if (shipmentError) {
    return {
      error:
        shipmentError.code === "23505"
          ? `Kit ${shown} already has a return label, or that tracking number is in use`
          : shipmentError.message,
    };
  }

  await logKitEvent(admin, {
    kitId: kit.id,
    type: "fulfilment",
    label: "Prepared for retail",
    detail: `Return label ${returnTrk} attached; awaiting registration by the buyer.`,
    actorRole: user.role,
    actorId: user.id,
    visibleToCustomer: false,
  });
  await registerTracking(admin, kit.id, kitCode, [returnTrk]);

  revalidatePath("/admin/kits");
  revalidatePath("/fulfilment");
  return { ok: true };
}

/**
 * Fulfilment step: link a pre-printed kit to an order, record both tracking
 * numbers, mark it dispatched and email the patient their instructions.
 */
export async function dispatchKit(input: {
  kitCode: string;
  orderNumber: string;
  outboundTracking: string;
  returnTracking: string;
}) {
  const user = await requireRole(["admin", "fulfilment"]);
  const admin = createAdminClient();

  const kitCode = normalizeKitCode(input.kitCode);
  if (!kitCode) return { error: "That kit code isn't valid. Check the characters: it should look like UT-XXXX-XXXX" };
  const shown = formatKitCode(kitCode);
  const { data: kit } = await admin
    .from("kits")
    .select("id, status")
    .eq("code", kitCode)
    .maybeSingle();
  if (!kit) return { error: `Kit ${shown} not found` };
  if (kit.status === "voided") return { error: `Kit ${shown} has been voided and can't be used` };
  if (kit.status === "generated") return { error: `Kit ${shown} is in a batch not yet marked as printed` };
  if (kit.status !== "printed") return { error: `Kit ${shown} is already assigned` };

  // A kit prepared for retail already carries a return label; it is packed
  // for a retailer, not for a store order.
  const { count: existingShipments } = await admin
    .from("shipments")
    .select("id", { count: "exact", head: true })
    .eq("kit_id", kit.id);
  if (existingShipments) {
    return { error: `Kit ${shown} is prepared for retail. Pick a different kit for this order` };
  }

  const { data: order } = await admin
    .from("orders")
    .select("id, order_number, customer_id, email, contains_test_kit")
    .eq("order_number", input.orderNumber.trim())
    .maybeSingle();
  if (!order) return { error: `Order ${input.orderNumber} not found` };
  if (!order.customer_id) return { error: "Order has no linked customer account" };

  const outbound = input.outboundTracking.trim();
  // Return postage is bought by the patient when they are ready to post, so
  // the return number is optional here: only a kit packed with a pre-paid
  // return label still has one to record.
  const returnTrk = input.returnTracking.trim();
  if (!outbound) return { error: "The outbound tracking number is required" };
  // Carrier events are matched by tracking number alone, so a number shared
  // between shipments could never be routed to the right one.
  if (outbound === returnTrk) {
    return { error: "Outbound and return tracking numbers must be different" };
  }
  const { data: clashes } = await admin
    .from("shipments")
    .select("tracking_number, kits:kit_id(code)")
    .in("tracking_number", returnTrk ? [outbound, returnTrk] : [outbound]);
  if (clashes?.length) {
    const clash = clashes[0];
    const clashKit = (clash.kits as unknown as { code: string } | null)?.code ?? "another kit";
    return { error: `Tracking number ${clash.tracking_number} is already used on ${clashKit}` };
  }

  // Claim the kit atomically: only a row still in 'printed' is updated, so a
  // double-submit (or two admins picking the same kit) can't both succeed.
  const { data: claimed, error: updateError } = await admin
    .from("kits")
    .update({
      status: "assigned",
      order_id: order.id,
      customer_id: order.customer_id,
      assigned_at: new Date().toISOString(),
    })
    .eq("id", kit.id)
    .eq("status", "printed")
    .select("id");
  if (updateError) return { error: updateError.message };
  if (!claimed?.length) return { error: `Kit ${shown} is already assigned` };

  const { error: shipmentError } = await admin.from("shipments").insert([
    { kit_id: kit.id, direction: "outbound", tracking_number: outbound },
    ...(returnTrk ? [{ kit_id: kit.id, direction: "return", tracking_number: returnTrk }] : []),
  ]);
  if (shipmentError) {
    // Release the kit so it isn't stranded half-assigned with no shipments.
    await admin
      .from("kits")
      .update({ status: "printed", order_id: null, customer_id: null, assigned_at: null })
      .eq("id", kit.id)
      .eq("status", "assigned");
    return {
      error:
        shipmentError.code === "23505"
          ? "One of those tracking numbers is already used on another kit"
          : shipmentError.message,
    };
  }

  await logKitEvent(admin, {
    kitId: kit.id,
    type: "fulfilment",
    label: `Kit assigned to order ${order.order_number}`,
    actorRole: user.role,
    actorId: user.id,
    visibleToCustomer: false,
  });
  await logKitEvent(admin, {
    kitId: kit.id,
    type: "fulfilment",
    label: "Your test kit has been dispatched",
    detail: "Sent via Royal Mail Tracked. Scan the QR code inside before taking your sample.",
    actorRole: user.role,
    actorId: user.id,
    newStatus: "shipped",
  });
  await registerTracking(admin, kit.id, kitCode, returnTrk ? [outbound, returnTrk] : [outbound]);

  await sendEmail({ to: order.email, kitId: kit.id, kind: "kitShipped", ...emails.kitShipped(shown, outbound) });

  revalidatePath("/admin/kits");
  revalidatePath("/fulfilment");
  return { ok: true };
}

/**
 * Hands the tracking numbers to TrackShip when it is the configured
 * provider. Failures are logged against the kit, never thrown: the parcel
 * has already gone, and an admin can see on the kit page that tracking
 * didn't register.
 */
async function registerTracking(admin: ReturnType<typeof createAdminClient>, kitId: string, kitCode: string, trackingNumbers: string[]) {
  if (!trackshipEnabled()) return [];
  const notes: string[] = [];
  for (const trackingNumber of trackingNumbers) {
    const result = await registerShipment({ trackingNumber, orderRef: formatKitCode(kitCode) });
    const detail = result.ok
      ? `TrackShip will post status updates for this parcel.${result.plan ? ` Plan ${result.plan}` : ""}${result.balance !== null ? `, ${result.balance} trackers left.` : ""}`
      : result.error;
    await logKitEvent(admin, {
      kitId,
      type: "tracking",
      label: result.ok ? `Tracking registered: ${trackingNumber}` : `Tracking registration failed: ${trackingNumber}`,
      detail,
      visibleToCustomer: false,
      metadata: { provider: "trackship", trackingNumber, ok: result.ok, raw: result.raw ?? null },
    });
    notes.push(`${trackingNumber}: ${result.ok ? "registered" : result.error}`);
  }
  return notes;
}

/**
 * Registers a kit's parcels with TrackShip again, for shipments whose
 * registration failed (an unpaid plan, a number entered before the account
 * was ready). TrackShip treats an already-tracked number as a no-op, so
 * pressing it twice costs nothing. Also the quickest check that the API
 * key and plan are live: the event it writes carries the plan and balance.
 */
export async function reregisterTracking(kitId: string) {
  await requireRole(["admin"]);
  if (!trackshipEnabled()) return { error: "TrackShip is not the configured tracking provider" };
  const admin = createAdminClient();
  const { data: kit } = await admin.from("kits").select("code").eq("id", kitId).single();
  const { data: shipments } = await admin.from("shipments").select("tracking_number").eq("kit_id", kitId);
  if (!kit || !shipments?.length) return { error: "No shipments on this kit" };
  const notes = await registerTracking(admin, kitId, kit.code, shipments.map((s) => s.tracking_number));
  revalidatePath(`/admin/kits/${kitId}`);
  return { ok: true, message: notes.join(" · ") };
}

/**
 * A replacement return label for a patient who lost theirs. The old one is
 * marked superseded, the kit's return shipment moves to the new number, and
 * the patient is emailed.
 */
export async function reissueReturnPostage(kitId: string) {
  const user = await requireRole(["admin"]);
  const admin = createAdminClient();
  const { data: kit } = await admin.from("kits").select("id, code, status, customer_id, order_id, profiles:customer_id(email, full_name)").eq("id", kitId).maybeSingle();
  if (!kit) return { error: "Kit not found" };
  const owner = kit.profiles as unknown as { email: string; full_name: string | null } | null;
  const sender = await senderAddressFor(admin, kit, owner?.full_name ?? null);
  if (!sender) return { error: "No address is known for this patient. Ask them to request postage from their kit page, where they can type one." };
  const result = await issueReturnPostage(admin, kit, { id: user.id, role: user.role, email: null }, sender, { replace: true, notify: owner?.email ?? null });
  if ("error" in result) return { error: result.error };
  revalidatePath(`/admin/kits/${kitId}`);
  return { ok: true, trackingNumber: result.label.tracking_number };
}

/** Utee's answer to a parked specimen: the lab should test the same sample again. */
export async function sendBackToLab(kitId: string) {
  const user = await requireRole(["admin"]);
  const admin = createAdminClient();
  const { data: kit } = await admin.from("kits").select("id, status").eq("id", kitId).single();
  if (!kit) return { error: "Kit not found" };
  if (kit.status !== "lab_query") return { error: "Only a kit parked by the lab can be sent back" };
  await admin
    .from("lab_issues")
    .update({ resolved_at: new Date().toISOString(), resolved_by: user.id, resolution: "rerun_requested" })
    .eq("kit_id", kitId)
    .is("resolved_at", null);
  await logKitEvent(admin, {
    kitId,
    type: "lab",
    label: "Utee asked the lab to test the sample again",
    actorRole: user.role,
    actorId: user.id,
    visibleToCustomer: false,
    newStatus: "received_by_lab",
  });
  revalidatePath(`/admin/kits/${kitId}`);
  revalidatePath("/lab");
  return { ok: true };
}

/** Pulls the current state of both parcels from TrackShip and records anything new. */
export async function refreshTracking(kitId: string) {
  await requireRole(["admin"]);
  if (!trackshipEnabled()) return { error: "TrackShip is not the configured tracking provider" };
  const admin = createAdminClient();
  const { data: shipments } = await admin.from("shipments").select("tracking_number, direction, last_event").eq("kit_id", kitId);
  if (!shipments?.length) return { error: "No shipments on this kit" };

  const notes: string[] = [];
  for (const s of shipments) {
    const { data, error } = await getShipment(s.tracking_number);
    if (!data) {
      notes.push(`${s.direction}: ${error ?? "nothing from TrackShip"}`);
      continue;
    }
    const { event, status } = trackingEventFromWebhook(data);
    if (!event) {
      notes.push(`${s.direction}: ${status ?? "no status"} (nothing to record)`);
      continue;
    }
    if (event.description === s.last_event) {
      notes.push(`${s.direction}: no change (${event.description})`);
      continue;
    }
    const result = await applyTrackingEvent(admin, event);
    notes.push(result.error ? `${s.direction}: ${result.error}` : `${s.direction}: ${event.description}`);
  }
  revalidatePath(`/admin/kits/${kitId}`);
  return { ok: true, message: notes.join(" · ") };
}

/**
 * Recovery tool for process mistakes (e.g. a lab pot mix-up): rolls a kit
 * back exactly one stage, voiding whatever data that stage produced. Super
 * admin only. Deliberately bypasses logKitEvent's status notifications so the
 * customer doesn't get re-sent stage emails when the kit moves forward again.
 */
export async function revertKitStage(kitId: string, reason: string) {
  const user = await requireRole(["admin"]);
  if (user.role !== "super_admin") {
    return { error: "Only a super admin can roll back a kit" };
  }
  if (!reason.trim()) return { error: "A reason is required for the audit log" };

  const admin = createAdminClient();
  const { data: kit } = await admin
    .from("kits")
    .select("id, code, status")
    .eq("id", kitId)
    .single();
  if (!kit) return { error: "Kit not found" };

  const from = kit.status as KitStatus;
  const target = KIT_REVERT_MAP[from];
  if (!target) return { error: `Status "${from}" can't be rolled back` };

  // Void the data the reverted stage produced.
  if (from === "report_ready") {
    // Patient may already have downloaded the report, unlink it and reopen.
    // Delete the PDF too: it's patient-identifiable and nothing references it
    // once report_path is cleared.
    const { data: report } = await admin
      .from("clinic_reports")
      .select("report_path")
      .eq("kit_id", kitId)
      .maybeSingle();
    if (report?.report_path) {
      await admin.storage.from("clinic-reports").remove([report.report_path]);
    }
    await admin
      .from("clinic_reports")
      .update({ status: "received", report_path: null, completed_at: null })
      .eq("kit_id", kitId);
  } else if (from === "clinic_received") {
    await admin.from("clinic_reports").delete().eq("kit_id", kitId);
  } else if (from === "lab_complete") {
    const { data: result } = await admin
      .from("lab_results")
      .select("report_path")
      .eq("kit_id", kitId)
      .maybeSingle();
    if (result?.report_path) {
      await admin.storage.from("lab-reports").remove([result.report_path]);
    }
    await admin.from("lab_results").delete().eq("kit_id", kitId);
  }

  const clearTimestamp: Partial<Record<KitStatus, string>> = {
    report_ready: "report_ready_at",
    lab_complete: "lab_complete_at",
    received_by_lab: "received_by_lab_at",
  };
  const update: Record<string, unknown> = { status: target };
  const tsColumn = clearTimestamp[from];
  if (tsColumn) update[tsColumn] = null;
  const { error: updateError } = await admin.from("kits").update(update).eq("id", kitId);
  if (updateError) return { error: updateError.message };

  await logKitEvent(admin, {
    kitId,
    type: "system",
    label: `Rolled back: ${from} → ${target}`,
    detail: `Reason: ${reason.trim()}. Data from the reverted stage was voided. Note: the customer may have received emails for the reverted stage.`,
    actorRole: user.role,
    actorId: user.id,
    visibleToCustomer: false,
  });

  revalidatePath(`/admin/kits/${kitId}`);
  revalidatePath("/admin");
  revalidatePath("/lab");
  revalidatePath("/clinic");
  return { ok: true };
}

/** Close a kit (e.g. lost in post, customer support resolution). */
export async function closeKit(kitId: string, reason: string) {
  const user = await requireRole(["admin"]);
  const admin = createAdminClient();
  await logKitEvent(admin, {
    kitId,
    type: "system",
    label: "Case closed",
    detail: reason || undefined,
    actorRole: "admin",
    actorId: user.id,
    visibleToCustomer: false,
    newStatus: "closed",
  });
  revalidatePath(`/admin/kits/${kitId}`);
  revalidatePath("/admin");
  return { ok: true };
}

/**
 * Dev helper: simulate the next carrier scan when TRACKING_PROVIDER=mock,
 * so the whole journey can be demoed without Royal Mail integration.
 */
export async function simulateTracking(
  kitId: string,
  direction: "outbound" | "return",
  milestone: "in_transit" | "delivered"
) {
  await requireRole(["admin"]);
  if (process.env.TRACKING_PROVIDER !== "mock") {
    return { error: "Simulation only available when TRACKING_PROVIDER=mock" };
  }
  const admin = createAdminClient();
  const { data: shipment } = await admin
    .from("shipments")
    .select("tracking_number")
    .eq("kit_id", kitId)
    .eq("direction", direction)
    .single();
  if (!shipment) return { error: "No shipment found" };

  const result = await applyTrackingEvent(admin, {
    trackingNumber: shipment.tracking_number,
    status: milestone,
    description:
      milestone === "delivered"
        ? direction === "outbound"
          ? "Delivered to your address"
          : "Delivered to laboratory"
        : direction === "outbound"
          ? "Item in transit"
          : "Return parcel accepted at Post Office",
    occurredAt: new Date().toISOString(),
    location: "Royal Mail network (simulated)",
  });
  if (result.error) return { error: result.error };
  revalidatePath(`/admin/kits/${kitId}`);
  return { ok: true };
}
