"use client";

import Link from "next/link";
import { MoreHorizontal } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { InlineConfirm } from "./inline-confirm";
import { presenceProps, usePresence } from "./ui/use-presence";

export type OverflowMenuItem = {
  key: string;
  label: string;
  icon: ReactNode;
  /** Accessible name when the visible label alone is ambiguous ("Delete Price list"). */
  ariaLabel?: string;
  href?: string;
  onSelect?: () => void;
  danger?: boolean;
  disabled?: boolean;
  /**
   * Two-step items (delete): picking the item asks this in the menu's place,
   * and only its own button runs onSelect. Cancel and Escape go back to the
   * menu. It never backs out on losing focus: Safari gives a pressed button
   * no focus, so there the press that confirms would cancel instead.
   */
  confirm?: {
    /** Accessible name for the question. */
    label: string;
    message: ReactNode;
    confirmLabel: string;
  };
};

/** What both automation menus ask before deleting. */
export function deleteQuestion(name: string): NonNullable<OverflowMenuItem["confirm"]> {
  return {
    label: `Confirm deleting ${name}`,
    message: <>Delete <strong>{name}</strong>? It stops replying, and its activity and version history go too. This can’t be undone.</>,
    confirmLabel: "Delete automation",
  };
}

const MENU_GAP = 4;
const WINDOW_EDGE = 8;

/**
 * Where the menu goes, in window coordinates: its right edge under the
 * button's, above the button when only that side has room, and always whole
 * inside the window (over the button if neither side has room).
 */
export function menuPlace(
  button: { top: number; bottom: number; right: number },
  menu: { width: number; height: number },
  viewport: { width: number; height: number },
): { left: number; top: number; up: boolean } {
  const below = viewport.height - WINDOW_EDGE - button.bottom - MENU_GAP;
  const above = button.top - MENU_GAP - WINDOW_EDGE;
  const up = menu.height > below && above > below;
  const within = (value: number, size: number, room: number) =>
    Math.max(WINDOW_EDGE, Math.min(value, room - WINDOW_EDGE - size));
  return {
    left: within(button.right - menu.width, menu.width, viewport.width),
    top: within(up ? button.top - MENU_GAP - menu.height : button.bottom + MENU_GAP, menu.height, viewport.height),
    up,
  };
}

/**
 * The "…" menu on automation rows and the automation detail header. Hover and
 * focus change ink and icon colour only - no grey fill (ROUND5 section A);
 * keyboard focus adds a 1px inset outline. The menu is drawn on <body>, so a
 * list group that clips its content cannot cut it off, and closes when the
 * page scrolls it away from its button.
 */
export function AutomationOverflowMenu({ label, items, className = "" }: {
  /** Names the trigger for assistive tech: "More actions for Price list". */
  label: string;
  items: OverflowMenuItem[];
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const presence = usePresence(open);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  /** The item that last asked for confirmation: Cancel puts focus back on it. */
  const asked = useRef<string | null>(null);
  const placedAt = useRef({ top: 0, left: 0 });
  const menuId = useId();
  const question = confirming ? items.find((item) => item.key === confirming) : undefined;

  // What it was showing stays on screen while it fades out; opening resets it.
  function close(returnFocus: boolean) {
    setOpen(false);
    if (returnFocus) button.current?.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    const list = menu.current;
    const trigger = button.current;
    if (!open || !list || !trigger) return;
    const rect = trigger.getBoundingClientRect();
    const place = menuPlace(
      rect,
      { width: list.offsetWidth, height: list.offsetHeight },
      { width: document.documentElement.clientWidth, height: window.innerHeight },
    );
    list.style.left = `${place.left}px`;
    list.style.top = `${place.top}px`;
    list.classList.toggle("is-up", place.up);
    placedAt.current = { top: rect.top, left: rect.left };
  }, [open, confirming, items.length]);

  useEffect(() => {
    if (!open || confirming) return;
    const list = menu.current;
    const back = asked.current ? list?.querySelector<HTMLElement>(`[data-item="${asked.current}"]`) : null;
    asked.current = null;
    (back ?? list?.querySelector<HTMLElement>("[role=menuitem]:not([aria-disabled=true])"))?.focus({ preventScroll: true });
  }, [open, confirming]);

  useEffect(() => {
    if (!open) return;
    const onPress = (event: Event) => {
      const target = event.target as Node;
      if (!menu.current?.contains(target) && !button.current?.contains(target)) setOpen(false);
    };
    const onMove = (event: Event) => {
      if (event.target instanceof Node && menu.current?.contains(event.target)) return;
      const rect = button.current?.getBoundingClientRect();
      if (rect && event.type === "scroll" && Math.abs(rect.top - placedAt.current.top) < 2 && Math.abs(rect.left - placedAt.current.left) < 2) return;
      if (menu.current?.contains(document.activeElement)) button.current?.focus({ preventScroll: true });
      setOpen(false);
    };
    document.addEventListener("pointerdown", onPress);
    window.addEventListener("scroll", onMove, true);
    window.addEventListener("resize", onMove);
    return () => {
      document.removeEventListener("pointerdown", onPress);
      window.removeEventListener("scroll", onMove, true);
      window.removeEventListener("resize", onMove);
    };
  }, [open]);

  function toggle() {
    asked.current = null;
    setConfirming(null);
    setOpen((value) => !value);
  }

  function onMenuKey(event: KeyboardEvent<HTMLDivElement>) {
    const entries = Array.from(menu.current?.querySelectorAll<HTMLElement>(
      confirming ? "button:not(:disabled)" : "[role=menuitem]:not([aria-disabled=true])",
    ) ?? []);
    const index = entries.indexOf(document.activeElement as HTMLElement);
    const focusAt = (next: number) => {
      event.preventDefault();
      entries[(next + entries.length) % entries.length]?.focus({ preventScroll: true });
    };
    if (confirming) {
      // InlineConfirm handles Escape itself; Tab goes between its two buttons.
      if (event.key === "Tab") focusAt(index + (event.shiftKey ? -1 : 1));
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === "Tab") {
      // The menu sits at the end of the page, so Tab moves on from its button.
      close(true);
    } else if (event.key === "ArrowDown") {
      focusAt(index + 1);
    } else if (event.key === "ArrowUp") {
      focusAt(index < 0 ? -1 : index - 1);
    } else if (event.key === "Home") {
      focusAt(0);
    } else if (event.key === "End") {
      focusAt(-1);
    }
  }

  return (
    <div className={`auto-menu ${className}`.trim()}>
      <button
        ref={button}
        type="button"
        className="auto-menu-trigger"
        aria-label={label}
        title="More actions"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={toggle}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" && !open) {
            event.preventDefault();
            toggle();
          }
        }}
      >
        <MoreHorizontal size={18} aria-hidden />
      </button>
      {presence.mounted ? createPortal(
        <div
          ref={menu}
          id={menuId}
          className={`auto-menu-list${question ? " is-asking" : ""}`}
          {...(question ? {} : { role: "menu", "aria-label": label })}
          onKeyDown={onMenuKey}
          {...presenceProps(presence.state)}
        >
          {question?.confirm ? (
            <InlineConfirm
              label={question.confirm.label}
              message={question.confirm.message}
              confirmLabel={question.confirm.confirmLabel}
              onConfirm={() => { close(true); question.onSelect?.(); }}
              onCancel={() => setConfirming(null)}
            />
          ) : items.map((item) => {
            const className = `auto-menu-item${item.danger ? " is-danger" : ""}`;
            if (item.href && !item.disabled) {
              return (
                <Link key={item.key} href={item.href} role="menuitem" className={className} aria-label={item.ariaLabel} onClick={() => close(false)}>
                  {item.icon}<span>{item.label}</span>
                </Link>
              );
            }
            return (
              <button
                key={item.key}
                type="button"
                role="menuitem"
                className={className}
                data-item={item.key}
                aria-label={item.ariaLabel}
                aria-disabled={item.disabled || undefined}
                onClick={() => {
                  if (item.disabled) return;
                  if (item.confirm) {
                    asked.current = item.key;
                    setConfirming(item.key);
                    return;
                  }
                  close(true);
                  item.onSelect?.();
                }}
              >
                {item.icon}<span>{item.label}</span>
              </button>
            );
          })}
        </div>,
        document.body,
      ) : null}
    </div>
  );
}
