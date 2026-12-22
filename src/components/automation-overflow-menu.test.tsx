// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { safariClick } from "@/src/test/safari-click";
import { AutomationOverflowMenu, menuPlace, type OverflowMenuItem } from "./automation-overflow-menu";

function items(onDelete = vi.fn(), onDuplicate = vi.fn()): OverflowMenuItem[] {
  return [
    { key: "edit", label: "Edit", icon: null, href: "/automations/a/edit" },
    { key: "duplicate", label: "Duplicate", icon: null, onSelect: onDuplicate },
    {
      key: "delete",
      label: "Delete",
      icon: null,
      danger: true,
      ariaLabel: "Delete Price list",
      confirm: { label: "Delete Price list", message: "Delete “Price list”?", confirmLabel: "Delete automation" },
      onSelect: onDelete,
    },
  ];
}

const trigger = () => screen.getByRole("button", { name: "More actions for Price list" });
const openMenu = () => {
  fireEvent.click(trigger());
  return screen.getByRole("menu", { name: "More actions for Price list" });
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("the “…” menu", () => {
  it("deletes on one press of the confirmation in Safari, where a pressed button takes no focus", () => {
    const onDelete = vi.fn();
    render(<AutomationOverflowMenu label="More actions for Price list" items={items(onDelete)} />);

    safariClick(trigger());
    safariClick(screen.getByRole("menuitem", { name: "Delete Price list" }));
    expect(onDelete).not.toHaveBeenCalled();
    safariClick(screen.getByRole("button", { name: "Delete automation" }));

    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("group", { name: "Delete Price list" })).toBeNull();
  });

  it("backs out of the confirmation with Cancel or Escape, back to the item that asked", () => {
    render(<AutomationOverflowMenu label="More actions for Price list" items={items()} />);
    openMenu();

    fireEvent.click(screen.getByRole("menuitem", { name: "Delete Price list" }));
    // Focus starts on Cancel, so a stray Enter never deletes.
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Delete Price list" }));

    fireEvent.click(screen.getByRole("menuitem", { name: "Delete Price list" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Delete Price list" }));

    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("opens outside the row's own box, so a group that clips its content cannot hide it", () => {
    const { container } = render(
      <div className="collapse"><div className="collapse-inner"><AutomationOverflowMenu label="More actions for Price list" items={items()} /></div></div>,
    );

    const menu = openMenu();

    expect(container.contains(menu)).toBe(false);
    expect(document.body.contains(menu)).toBe(true);
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Edit", "Duplicate", "Delete"]);
  });

  it("moves with the keyboard and hands focus back to its button", () => {
    render(<AutomationOverflowMenu label="More actions for Price list" items={items()} />);
    fireEvent.keyDown(trigger(), { key: "ArrowDown" });

    const [edit, duplicate, remove] = screen.getAllByRole("menuitem");
    expect(document.activeElement).toBe(edit);
    fireEvent.keyDown(edit, { key: "ArrowDown" });
    expect(document.activeElement).toBe(duplicate);
    fireEvent.keyDown(duplicate, { key: "End" });
    expect(document.activeElement).toBe(remove);
    fireEvent.keyDown(remove, { key: "ArrowDown" });
    expect(document.activeElement).toBe(edit);
    fireEvent.keyDown(edit, { key: "ArrowUp" });
    expect(document.activeElement).toBe(remove);
    fireEvent.keyDown(remove, { key: "Home" });
    expect(document.activeElement).toBe(edit);

    // Tab leaves the menu from its button, so the page's own order continues there.
    fireEvent.keyDown(edit, { key: "Tab" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("keeps Tab inside the confirmation", () => {
    render(<AutomationOverflowMenu label="More actions for Price list" items={items()} />);
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete Price list" }));
    const cancel = screen.getByRole("button", { name: "Cancel" });
    const confirm = screen.getByRole("button", { name: "Delete automation" });

    fireEvent.keyDown(cancel, { key: "Tab" });
    expect(document.activeElement).toBe(confirm);
    fireEvent.keyDown(confirm, { key: "Tab" });
    expect(document.activeElement).toBe(cancel);
    fireEvent.keyDown(cancel, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(confirm);
  });

  it("closes when the page scrolls it away from its button, not when the menu itself scrolls", () => {
    render(<AutomationOverflowMenu label="More actions for Price list" items={items()} />);
    let top = 300;
    vi.spyOn(trigger(), "getBoundingClientRect").mockImplementation(() => ({ top, bottom: top + 40, left: 900, right: 940, width: 40, height: 40 }) as DOMRect);
    const menu = openMenu();

    fireEvent.scroll(menu);
    fireEvent.scroll(window);
    expect(screen.queryByRole("menu")).not.toBeNull();

    top = 240;
    fireEvent.scroll(window);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("closes on a press outside it", async () => {
    render(<><AutomationOverflowMenu label="More actions for Price list" items={items()} /><p>Elsewhere</p></>);
    openMenu();

    fireEvent.pointerDown(screen.getByText("Elsewhere"));

    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });
});

describe("where the menu opens", () => {
  const menu = { width: 220, height: 220 };
  const button = (top: number, right = 1200) => ({ top, bottom: top + 40, right });

  it("lines up under its button when there is room", () => {
    expect(menuPlace(button(100), menu, { width: 1280, height: 900 })).toEqual({ left: 980, top: 144, up: false });
  });

  it("opens upwards near the bottom of the window", () => {
    expect(menuPlace(button(820), menu, { width: 1280, height: 900 })).toEqual({ left: 980, top: 596, up: true });
  });

  it.each([360, 390])("stays fully inside a %i px wide phone, wherever the row is", (width) => {
    const phone = { width, height: 740 };
    for (let top = 0; top <= 700; top += 20) {
      for (const right of [44, width / 2, width - 4]) {
        const place = menuPlace(button(top, right), menu, phone);
        expect(place.left).toBeGreaterThanOrEqual(8);
        expect(place.left + menu.width).toBeLessThanOrEqual(width - 8);
        expect(place.top).toBeGreaterThanOrEqual(8);
        expect(place.top + menu.height).toBeLessThanOrEqual(phone.height - 8);
      }
    }
  });

  it("stays inside a phone held sideways, where neither side of the button has room", () => {
    const place = menuPlace(button(150), menu, { width: 740, height: 340 });
    expect(place.top).toBeGreaterThanOrEqual(8);
    expect(place.top + menu.height).toBeLessThanOrEqual(332);
  });
});
