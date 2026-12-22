"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

/**
 * The portal's section row on narrow screens: wraps onto a second line
 * rather than scrolling, so every section is visible, and puts a faint
 * white pill behind the section the page is in.
 */
export function MobileNav({ items }: { items: { href: string; label: string }[] }) {
  const pathname = usePathname() ?? "";
  const activeHref = [...items].sort((a, b) => b.href.length - a.href.length).find((i) => (i.href === "/portal" || i.href === "/" ? pathname === i.href : pathname.startsWith(i.href)))?.href;
  return (
    <div className="relative md:hidden -mx-4 sm:-mx-6">
      <nav className="flex flex-wrap gap-x-1 gap-y-1 px-4 sm:px-6 pb-2" aria-label="Sections">
        {items.map((item) => {
          const on = item.href === activeHref;
          return (
            <Link
              key={item.href}
              href={item.href}
              aria-current={on ? "page" : undefined}
              className={`whitespace-nowrap rounded-full px-3.5 py-2 text-eyebrow uppercase transition-colors ${on ? "bg-white/20 text-white" : "text-white/90 hover:bg-white/10 hover:text-white"}`}
            >
              {item.label}
            </Link>
          );
        })}
      </nav>
    </div>
  );
}
