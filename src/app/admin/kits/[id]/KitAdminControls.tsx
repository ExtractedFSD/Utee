"use client";

import { useState, useTransition } from "react";
import { Card, CardTitle, Button, inputClass } from "@/components/ui";
import type { KitStatus } from "@/lib/status";
import { closeKit, refreshTracking, reregisterTracking, reissueReturnPostage, simulateTracking, revertKitStage } from "../../actions";

export function KitAdminControls({
  kitId,
  status,
  mockTracking,
  trackship = false,
  canRevert,
}: {
  kitId: string;
  status: KitStatus;
  mockTracking: boolean;
  trackship?: boolean;
  canRevert: boolean;
}) {
  const [pending, startTransition] = useTransition();
  const [closeReason, setCloseReason] = useState("");
  const [revertReason, setRevertReason] = useState("");
  const [message, setMessage] = useState<string | null>(null);

  function run(action: () => Promise<{ ok?: boolean; error?: string }>) {
    setMessage(null);
    startTransition(async () => {
      const result = await action();
      if (result?.error) setMessage(result.error);
    });
  }

  return (
    <Card>
      <CardTitle>Admin tools</CardTitle>
      <div className="space-y-4">
        {trackship && (
          <div className="space-y-2">
            <p className="text-xs font-medium text-slate-500 uppercase tracking-wide">Tracking</p>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                disabled={pending}
                onClick={() =>
                  run(async () => {
                    const result = await refreshTracking(kitId);
                    if (result.ok) setMessage(result.message ?? "Refreshed");
                    return result;
                  })
                }
              >
                Refresh from TrackShip
              </Button>
              <Button
                variant="secondary"
                disabled={pending}
                onClick={() =>
                  run(async () => {
                    const result = await reregisterTracking(kitId);
                    if (result.ok) setMessage(result.message ?? "Registered");
                    return result;
                  })
                }
              >
                Register with TrackShip again
              </Button>
            </div>
            <p className="text-xs text-slate-500">
              Use after a failed registration. The event it writes shows the plan and trackers left, so it also confirms the account is live.
            </p>
          </div>
        )}
        {mockTracking && (
          <div className="space-y-2">
            <p className="text-xs font-medium text-slate-500 uppercase tracking-wide">
              Simulate carrier scans (dev)
            </p>
            <div className="flex flex-wrap gap-2">
              {status === "shipped" && (
                <Button
                  variant="secondary"
                  disabled={pending}
                  onClick={() => run(() => simulateTracking(kitId, "outbound", "delivered"))}
                >
                  Outbound delivered
                </Button>
              )}
              {status === "activated" && (
                <Button
                  variant="secondary"
                  disabled={pending}
                  onClick={() => run(() => simulateTracking(kitId, "return", "in_transit"))}
                >
                  Return in transit
                </Button>
              )}
              {!["shipped", "activated"].includes(status) && (
                <p className="text-xs text-slate-400">
                  No simulation available for the current status.
                </p>
              )}
            </div>
          </div>
        )}

        {status === "activated" && (
          <div className="space-y-2">
            <p className="text-xs font-medium text-slate-500 uppercase tracking-wide">Return postage</p>
            <p className="text-xs text-slate-500">
              Issues a new Royal Mail Tracked Returns label for a patient who lost theirs. The old
              label is superseded, tracking moves to the new number, and the patient is emailed.
            </p>
            <Button
              variant="secondary"
              disabled={pending}
              onClick={() =>
                run(async () => {
                  const result = await reissueReturnPostage(kitId);
                  if (result.ok) setMessage(`New label issued: ${result.trackingNumber}`);
                  return result;
                })
              }
            >
              Issue new return postage
            </Button>
          </div>
        )}

        {canRevert && (
          <div className="space-y-2">
            <p className="text-xs font-medium text-slate-500 uppercase tracking-wide">
              Roll back one stage (super admin)
            </p>
            <p className="text-xs text-slate-500">
              Reverts the kit to its previous stage and voids the data from the
              reverted stage (e.g. wrongly-entered lab results). Use for process
              mistakes like a pot mix-up.
            </p>
            <input
              value={revertReason}
              onChange={(e) => setRevertReason(e.target.value)}
              placeholder="Reason (required, goes in the audit log)"
              className={inputClass}
            />
            <Button
              variant="danger"
              disabled={pending || !revertReason.trim()}
              onClick={() => run(() => revertKitStage(kitId, revertReason))}
            >
              Roll back stage
            </Button>
          </div>
        )}

        {status !== "closed" && (
          <div className="space-y-2">
            <p className="text-xs font-medium text-slate-500 uppercase tracking-wide">
              Close case
            </p>
            <input
              value={closeReason}
              onChange={(e) => setCloseReason(e.target.value)}
              placeholder="Reason (e.g. lost in post, refunded)"
              className={inputClass}
            />
            <Button
              variant="danger"
              disabled={pending}
              onClick={() => run(() => closeKit(kitId, closeReason))}
            >
              Close kit
            </Button>
          </div>
        )}

        {message && <p className="text-sm text-rose-600">{message}</p>}
      </div>
    </Card>
  );
}
