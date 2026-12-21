# Parcel tracking and return postage

How a kit's two parcels are tracked, which carrier statuses move the kit,
and what the At Last returns API offers. Written 21 December 2026 from the
TrackShip docs (docs.trackship.com, OpenAPI at docs.trackship.com/openapi.json)
and the At Last docs (docs.atlast.co).

## The two parcels

| Leg | Who posts it | Label from | Tracking today | Kit status it moves |
|---|---|---|---|---|
| Outbound (kit to patient) | Allegro, the 3PL | Allegro's Royal Mail account | TrackShip, registered at dispatch | shipped to delivered |
| Return (sample to lab) | The patient, at a Post Office | Royal Mail Tracked Returns (Click and Drop today; At Last proposed) | TrackShip, registered when the label is issued | activated to in_transit_to_lab; delivered emails the lab, the lab scan moves the kit |

Everything funnels through `applyTrackingEvent` in `src/lib/tracking.ts`,
which takes a carrier-agnostic event (in_transit, out_for_delivery,
delivered, exception), appends it to the shipment, and moves the kit only
forward:

- Outbound delivered moves shipped to delivered. If the patient has already
  scanned the QR (activated) the scan is shown on the timeline and nothing
  else changes.
- Return in_transit moves activated to in_transit_to_lab and emails the lab
  that a specimen is coming. Any later in_transit scan is timeline only.
- Return delivered emails the lab once that the parcel is at their door; the
  kit moves to received_by_lab only when the lab scans the pot.
- An exception (returned to sender, failed, cancelled) is shown on the
  timeline, the kit does not move, and `ADMIN_NOTIFICATION_EMAIL` gets an
  alert naming the kit and parcel.
- A scan identical to one already stored (same status, text and time) is
  dropped. TrackShip retries any webhook that did not get a 200, and At Last
  says it does not guarantee single or ordered delivery.

Because each status change is gated on the kit being in the stage before it,
events arriving late or out of order can never roll a kit back.

## TrackShip

API base `https://api.trackship.com/v1`. Headers `trackship-api-key` and
`app-name` on every call. Endpoints: `POST /shipment/create/`,
`POST /shipment/get/`, `POST /shipment/by-order-id`, `POST /shipment/delete/`,
and the public `GET /shipping_carriers/supported` (1050 carriers; Royal Mail is
slug `royal-mail`).

Create answers HTTP 200 for success and for two failures, so the body is
checked: `status_msg` is `pending_trackship` on success, `insufficient_balance`
when the plan has no trackers left, `carrier_unsupported` for a bad slug. A
number that does not fit the carrier's format is refused with `status: error`,
`status_msg: invalid_tracking`, so made-up test numbers never register: use a
real Royal Mail number (two letters, nine digits, GB). A successful create also
returns `trackers_balance` and `user_plan`; the kit event records both.

Status vocabulary (webhook `tracking_event_status` and each `events[].status`):
unknown, pre_transit, in_transit, out_for_delivery, delivered,
available_for_pickup, return_to_sender, failure, cancelled. Mapping in
`TRACKSHIP_STATUSES`:

| TrackShip | Ours | Effect |
|---|---|---|
| unknown, pre_transit | nothing | what a fresh number reports before its first scan |
| in_transit | in_transit | moves a return to in_transit_to_lab |
| out_for_delivery | out_for_delivery | timeline |
| available_for_pickup | in_transit | timeline (parcel waiting at a Post Office) |
| delivered | delivered | moves an outbound kit to delivered; emails the lab for a return |
| return_to_sender, failure, cancelled | exception | timeline and admin alert |

Webhook: TrackShip POSTs the whole tracker (current status plus every scan,
oldest first) to the Webhook URL set on the Tracking API App, with our own
API key in the `trackship-api-key` header. Times are "YYYY-MM-DD HH:MM:SS" with
no zone and are read as Europe/London. Anything but a 200 is retried in two
hours.

Royal Mail: TrackShip's account docs describe linking a Royal Mail developer
portal app (Client Id and Secret) under Account, Carrier accounts so TrackShip
can track Royal Mail on the account's behalf. Whether plain tracking works
without it is not stated. The first real dispatch will show: if the tracker
stays on unknown for a day after Royal Mail has scanned it, the Royal Mail
account link is needed.

Setup checklist:

1. Plan paid (the 1 December failure was `Trial Ended`, balance 0, with the
   key accepted, so the key itself is fine).
2. Tracking API App in TrackShip: App Name matches `TRACKSHIP_APP_NAME`
   ("Utee Portal"), Webhook URL `https://portal.myutee.co.uk/api/webhooks/trackship`.
3. `TRACKING_PROVIDER=trackship` in Vercel production (set 21 December).
4. Admin kit page, Register with TrackShip again, on a kit with a failed
   registration: the new event shows the plan and trackers left.
5. First real dispatch: watch the admin kit page for scans.

## At Last (returns labels)

API base `https://api.atlast.co/v1`. OAuth2 client credentials:
`POST /auth/token` with `client_id`, `client_secret`, `grant_type:
client_credentials` returns `access_token` (Bearer, one day). The client is
created by At Last's account manager. No sandbox is documented.

Relevant endpoints:

- `GET /carriers/services`: the carrier services on the account, each with
  `carrierId` (uuid), `serviceId`, `name`, `carrierName`, `type` (ROYAL_MAIL,
  EVRI_CORPORATE, YODEL, DPD, INPOST, ...), size and weight constraints and
  `labelExpireDays`.
- `POST /shipments/returns`: creates a return. Request: `id` (our own
  identifier for the return), `carrier: { id, serviceId }`, `shipment: {
  reference (max 20), from: { name, email, phoneNumber?, address: { line1,
  line2?, city, postCode } }, return: { dimensions: { width, height, length,
  unit: CM }, orderIdentifier, items: [{ quantity, value: { value, currency },
  weight: { value, unit: GRAMS }, reason }] } }`, optional `sendEmail`
  (default false, so our own email stays the only one). Response:
  `trackingNumber`, `trackingUrl`, `labels: [{ url, type: PAPERLESS | PAPER }]`,
  `state`, `deliveryState`, `latestDeliveryEvent`, `metadata.returnId`,
  `createdAt`. The destination (the lab) is the return address configured on
  the At Last account, not sent per request.
- Webhooks (configured by the account manager for now): return created,
  shipment updated and tracking, evaluation complete. Payload shapes are not
  yet in the docs. Retries every 10 minutes up to 10 attempts; no ordering or
  single-delivery guarantee.

Shipping event vocabulary (`ShippingEvents`): BOOKED, COLLECTED, AT_HUB,
IN_TRANSIT, OUT_FOR_DELIVERY, FAILED_ATTEMPT, DELIVERED, ON_HOLD,
ADDRESS_ISSUE, RETURNED_TO_SENDER, TRACKING_EXPIRED, CANCELLED,
AWAITING_CUSTOMER_COLLECTION, PACKING, MISSING, DAMAGED. Shipment state
(`ShippingStatus`): AWAITING_BOOKING, READY, ONGOING, COMPLETE, CANCELED, FAIL.
Proposed mapping onto ours:

| At Last | Ours |
|---|---|
| BOOKED, PACKING | nothing (label exists, not yet posted) |
| COLLECTED, AT_HUB, IN_TRANSIT, ON_HOLD, AWAITING_CUSTOMER_COLLECTION | in_transit |
| OUT_FOR_DELIVERY | out_for_delivery |
| DELIVERED | delivered |
| FAILED_ATTEMPT | in_transit (timeline only) |
| ADDRESS_ISSUE, RETURNED_TO_SENDER, TRACKING_EXPIRED, CANCELLED, MISSING, DAMAGED | exception |

Plan: an `atlast.ts` client behind `issueReturnPostage` in place of the
Click and Drop client, keeping the same `ReturnLabel` shape (tracking number,
QR for the Post Office counter, printable label). The PAPERLESS label is the
Post Office QR; the PAPER label the PDF. Return tracking then comes from At
Last's shipment webhook into `applyTrackingEvent`, so the return leg no longer
needs a TrackShip tracker. TrackShip stays for the outbound leg.

Env to add: `ATLAST_CLIENT_ID`, `ATLAST_CLIENT_SECRET`, `ATLAST_CARRIER_ID`,
`ATLAST_SERVICE_ID`, `ATLAST_WEBHOOK_SECRET` (if At Last signs webhooks),
plus the parcel's dimensions and weight. `LAB_RETURN_*` and
`ROYAL_MAIL_CLICK_DROP_*` become unused.

Questions for At Last before building:

1. What is the `id` field on create: our unique reference, used for
   idempotency? Max length and allowed characters.
2. The PAPERLESS label: is the `url` a QR image (PNG) the patient shows at
   the Post Office counter, or a PDF carrying the QR? Is the URL public and
   for how long (`labelExpireDays` for the service)?
3. Webhook payloads for return created and shipment updated and tracking:
   field names, the status field (`latestDeliveryEvent`?), the tracking
   number, and whether requests are signed. The docs pages are empty.
4. Which carrier service will be on the account: Royal Mail Tracked Returns
   24 or 48, and its `carrierId` and `serviceId`.
5. Is there a test client or sandbox, or do we test with live labels?
6. Return `reason` and item `value` for a sample pot: we would send OTHER and
   a nominal value; any customs or insurance implications?
