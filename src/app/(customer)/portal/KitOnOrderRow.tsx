import Link from "next/link";
import type { KitOnOrder } from "@/lib/kits-on-order";
import { formatDate } from "@/lib/status";

/*
 * A test kit that has been paid for but has no code yet. It sits in the
 * kit lists in the same shape as a real kit, with the stage "Being
 * prepared", and links to the order it came from. Once fulfilment assigns
 * a code the real kit row takes its place.
 */
export function KitOnOrderRow({ kit }: { kit: KitOnOrder }) {
  return (
    <li data-testid="kit-on-order">
      <Link href={`/portal/orders/${kit.orderId}`} className="block py-3 -mx-2 px-2 rounded-xl hover:bg-pink-25">
        <div className="flex items-baseline justify-between gap-3">
          <p className="font-semibold text-midnight">Test kit from order {kit.orderNumber}</p>
          <p className="text-xs text-[#6b5b80] whitespace-nowrap">Ordered {formatDate(kit.placedAt)}</p>
        </div>
        <span className="mt-2 inline-flex items-center rounded-full bg-sun px-3 py-1 text-[12px] font-semibold uppercase tracking-[.1em] text-amber-900">Being prepared</span>
        <p className="mt-2 text-sm text-[#5a4a6e]">Your kit code appears here when it is packed. We email you when it is on its way.</p>
      </Link>
    </li>
  );
}
