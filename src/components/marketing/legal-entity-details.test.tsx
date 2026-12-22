// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { LEGAL_ENTITY, LEGAL_FILL_ME, type LegalEntity } from "@/src/lib/legal-entity";
import { LegalEntityDetails } from "./legal-entity-details";

const pending: LegalEntity = {
  ...LEGAL_ENTITY,
  proprietorName: LEGAL_FILL_ME,
  address: LEGAL_FILL_ME,
  city: LEGAL_FILL_ME,
  phone: LEGAL_FILL_ME,
  grievanceOfficer: { name: LEGAL_FILL_ME, designation: LEGAL_FILL_ME, email: LEGAL_FILL_ME },
  jurisdictionCity: LEGAL_FILL_ME,
  gstin: undefined,
};

const filled: LegalEntity = {
  ...pending,
  proprietorName: "Asha Rao",
  address: "12 MG Road, Pune 411001",
  city: "Pune",
  phone: "+91 20 5550 0100",
  grievanceOfficer: { name: "Ravi Shah", designation: "Customer care manager", email: "grievance@linkar.in" },
  jurisdictionCity: "Pune",
};

/** The list as [label, value] pairs. */
function rows() {
  return screen.getAllByRole("term").map((term) => [term.textContent, term.nextElementSibling?.textContent]);
}

describe("LegalEntityDetails", () => {
  afterEach(cleanup);

  it("shows only what is known while the owner's details are missing", () => {
    const { container } = render(<LegalEntityDetails supportEmail="support@linkar.in" entity={pending} />);

    expect(rows()).toEqual([
      ["Trade name", "Linkar"],
      ["Business type", "Sole proprietorship, India"],
      ["Email", "support@linkar.in"],
      ["Grievance officer", "the proprietor of Linkar, support@linkar.in"],
    ]);
    expect(container.innerHTML).not.toContain(LEGAL_FILL_ME);
    expect(container.querySelector('a[href^="tel:"]')).toBeNull();
  });

  it("shows the owner, address, phone and the officer with their designation once they are filled in", () => {
    render(<LegalEntityDetails supportEmail="support@linkar.in" entity={filled} />);

    expect(rows()).toEqual([
      ["Trade name", "Linkar"],
      ["Proprietor", "Asha Rao"],
      ["Business type", "Sole proprietorship, India"],
      ["Registered address", "12 MG Road, Pune 411001, India"],
      ["Customer care phone", "+91 20 5550 0100"],
      ["Email", "support@linkar.in"],
      ["Grievance officer", "Ravi Shah, Customer care manager, grievance@linkar.in"],
    ]);
    expect(screen.getByRole("link", { name: "+91 20 5550 0100" }).getAttribute("href")).toBe("tel:+912055500100");
  });

  it("shows a GSTIN only when there is one", () => {
    render(<LegalEntityDetails supportEmail="support@linkar.in" entity={{ ...filled, gstin: "27ABCDE1234F1Z5" }} />);
    expect(rows()).toContainEqual(["GSTIN", "27ABCDE1234F1Z5"]);
  });
});
