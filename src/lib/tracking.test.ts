import { describe, expect, it } from "vitest";
import { isDuplicateEvent, type TrackingEvent } from "./tracking";

const scan: TrackingEvent = {
  trackingNumber: "KB123456789GB",
  status: "in_transit",
  description: "Item received at Royal Mail hub",
  occurredAt: "2026-12-21T09:30:00.000Z",
  location: "Reading MC",
};

describe("isDuplicateEvent", () => {
  it("spots the same scan delivered twice", () => {
    expect(isDuplicateEvent([scan], { ...scan })).toBe(true);
    expect(isDuplicateEvent([scan], { ...scan, location: undefined })).toBe(true);
  });

  it("lets a new scan through even with the same status", () => {
    expect(isDuplicateEvent([scan], { ...scan, description: "Item in transit" })).toBe(false);
    expect(isDuplicateEvent([scan], { ...scan, occurredAt: "2026-12-21T10:00:00.000Z" })).toBe(false);
    expect(isDuplicateEvent([scan], { ...scan, status: "delivered" })).toBe(false);
  });

  it("copes with an empty or malformed history", () => {
    expect(isDuplicateEvent([], scan)).toBe(false);
    expect(isDuplicateEvent([null, "junk", {}], scan)).toBe(false);
  });
});
