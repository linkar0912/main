// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Metadata } from "next";
import AcceptableUsePage, { metadata as acceptableUseMetadata } from "@/app/acceptable-use/page";
import ContactPage, { metadata as contactMetadata } from "@/app/contact/page";
import CookiesPage, { metadata as cookiesMetadata } from "@/app/cookies/page";
import DataDeletionPage, { metadata as dataDeletionMetadata } from "@/app/data-deletion/page";
import DataProcessingPage, { metadata as dataProcessingMetadata } from "@/app/data-processing/page";
import PrivacyPage, { metadata as privacyMetadata } from "@/app/privacy/page";
import RefundPolicyPage, { metadata as refundMetadata } from "@/app/refund-policy/page";
import ServiceProvidersPage, { metadata as serviceProvidersMetadata } from "@/app/service-providers/page";
import SupportPage, { metadata as supportMetadata } from "@/app/support/page";
import TermsPage, { metadata as termsMetadata } from "@/app/terms/page";
import { ANALYTICS_CONSENT_COOKIE } from "@/src/lib/analytics-consent";
import { CLOSED_WORKSPACE_DAYS } from "@/src/lib/auth/membership";
import { PARTICIPANT_RETENTION_MS } from "@/src/lib/automation/participant-retention";
import { LEGAL_FILL_ME } from "@/src/lib/legal-entity";
import { LEGAL_PAGE_DATES, type LegalPagePath } from "@/src/lib/legal-page-dates";
import { DEFAULT_SOCIAL_IMAGE } from "@/src/lib/social-image";
import { isMarketingPath } from "@/src/lib/site-routing";

const pages = [
  ["/terms", TermsPage, termsMetadata],
  ["/privacy", PrivacyPage, privacyMetadata],
  ["/refund-policy", RefundPolicyPage, refundMetadata],
  ["/contact", ContactPage, contactMetadata],
  ["/cookies", CookiesPage, cookiesMetadata],
  ["/acceptable-use", AcceptableUsePage, acceptableUseMetadata],
  ["/data-processing", DataProcessingPage, dataProcessingMetadata],
  ["/service-providers", ServiceProvidersPage, serviceProvidersMetadata],
  ["/data-deletion", DataDeletionPage, dataDeletionMetadata],
  ["/support", SupportPage, supportMetadata],
] as const satisfies ReadonlyArray<readonly [string, () => React.ReactNode, Metadata]>;

function headings() {
  return screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);
}

function article() {
  return screen.getByRole("article");
}

describe("public legal and support pages", () => {
  beforeEach(() => {
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
  });

  afterEach(() => {
    cleanup();
    document.cookie = `${ANALYTICS_CONSENT_COOKIE}=; Path=/; Max-Age=0`;
    vi.unstubAllGlobals();
  });

  it.each(pages)("%s has its own title, description, and canonical, and never shows a placeholder", (path, Page, metadata) => {
    expect(String(metadata.title)).toMatch(/ · Linkar$/);
    expect(metadata.description).toBeTruthy();
    expect(metadata.alternates?.canonical).toBe(path);
    expect(metadata.openGraph).toMatchObject({ url: path, title: metadata.title, description: metadata.description, images: [DEFAULT_SOCIAL_IMAGE] });
    expect(isMarketingPath(path)).toBe(true);

    const { container } = render(<Page />);
    expect(container.textContent).not.toContain(LEGAL_FILL_ME);
    expect(container.textContent).not.toContain("\u2014");
  });

  it.each(Object.entries(LEGAL_PAGE_DATES))("%s shows its own effective date", (path, date) => {
    const Page = pages.find(([candidate]) => candidate === path)![1];
    render(<Page />);
    expect(screen.getByText(`Effective date: ${date}`)).toBeTruthy();
  });

  it("points at the contact page without promising details that are not there yet", () => {
    for (const Page of [TermsPage, RefundPolicyPage]) {
      const { container, unmount } = render(<Page />);
      expect(container.textContent).toMatch(/our contact details are on the contact page/i);
      expect(container.textContent).not.toMatch(/full (contact )?details/);
      unmount();
    }
  });

  it("terms cover renewal, refunds, termination, liability, governing law, grievances, and the operator", () => {
    render(<TermsPage />);

    expect(headings()).toEqual(expect.arrayContaining([
      "Who we are",
      "Plans, subscriptions, and auto-renewal",
      "Refunds and cancellation",
      "Suspension and termination",
      "Disclaimers and limitation of liability",
      "Governing law and jurisdiction",
      "Grievance redressal",
    ]));
    const text = article().textContent ?? "";
    expect(text).toMatch(/sole proprietor/);
    expect(text).toMatch(/renews automatically/);
    expect(text).toMatch(/laws of India/);
    expect(within(article()).getByRole("link", { name: "refund and cancellation policy" }).getAttribute("href")).toBe("/refund-policy");
  });

  it("the refund policy matches cancel-at-period-end billing", () => {
    render(<RefundPolicyPage />);
    const text = article().textContent ?? "";

    expect(text).toMatch(/end of the billing period you have already paid for/);
    expect(text).toMatch(/moves to the Free plan/);
    expect(text).toMatch(/duplicate charge/);
  });

  it.each([["terms", TermsPage], ["refund policy", RefundPolicyPage]] as const)("the %s say when a changed plan starts and what it costs", (_name, Page) => {
    render(<Page />);
    const text = article().textContent ?? "";
    expect(text).toMatch(/A larger plan starts right away, and Razorpay charges the difference/);
    expect(text).toMatch(/A smaller plan starts when the period you have already paid for ends/);
    expect(text).toMatch(/the old subscription then ends at once/);
  });

  it("the terms promise no invoice and no email that nobody sends", () => {
    render(<TermsPage />);
    const text = article().textContent ?? "";
    expect(text).not.toMatch(/invoice/i);
    expect(text).toMatch(/A subscription that is already running keeps its price/);
    expect(text).not.toMatch(/by email before it applies/);
  });

  it("the privacy policy names sign-in, billing, link-click, email, analytics consent, DPDP rights, and the grievance officer", () => {
    render(<PrivacyPage />);
    const text = article().textContent ?? "";

    for (const fact of [/sign in with Google/, /sign in with Facebook/, /Razorpay/, /one-way hash of their IP address/, /user agent/, /country/, /Resend/, /nothing is loaded from Google until you accept/, /_ga_\*/, /14 months/, /opt-out browser add-on/, /DPDP Act/, /Data Protection Board of India/, /grievance officer/]) {
      expect(text).toMatch(fact);
    }
    expect(text).not.toMatch(/MVP/);
  });

  it("tells visitors in Europe about their extra rights, where their data goes, and who they can complain to", () => {
    render(<PrivacyPage />);
    expect(headings()).toContain("If you are in Europe");
    const text = article().textContent ?? "";
    for (const fact of [/take to another service/, /restrict how we use it/, /object to a use/, /data protection authority where you live or work/, /outside Europe/, /Singapore/, /United States/]) {
      expect(text).toMatch(fact);
    }
  });

  it.each([["/privacy", PrivacyPage], ["/data-processing", DataProcessingPage]] as const)("%s lists everything that is stored about the people who write in, and for how long", (_path, Page) => {
    render(<Page />);
    const text = article().textContent ?? "";
    for (const fact of [/text of every comment, message, Story reply and Story mention/, /attachment/, /Instagram username or Facebook name/, /whether or not one of your automations answers/, /email address and other answers they gave/, /tags and notes/, /lead stage/, /score/, /follows you/, /opened a link/, /asked you to stop/, /take a message back, we delete its text/, /also from the Instagram app/]) {
      expect(text).toMatch(fact);
    }
    // The promise and the clean-up job must not drift apart.
    expect(PARTICIPANT_RETENTION_MS).toBe(90 * 24 * 60 * 60 * 1_000);
    expect(text).toMatch(/after 90 days/);
    expect(text).not.toMatch(/your rules act on/);
  });

  it("the privacy policy says what stays after a link, an account, or a workspace is gone", () => {
    render(<PrivacyPage />);
    const text = article().textContent ?? "";
    expect(text).toMatch(/click records stay in your reports when you delete the link/);
    expect(text).not.toMatch(/deleted with their link/);
    expect(text).toMatch(/When you disconnect an Instagram account or Facebook Page, we delete its access token/);
    expect(text).toMatch(/conversations and contacts stay in your workspace/);
    expect(text).toContain(`we delete everything in it ${CLOSED_WORKSPACE_DAYS} days later`);
    expect(text).toMatch(/within thirty days/);
  });

  it("the privacy policy, the addendum and the terms say what a connected assistant means for data and for responsibility", () => {
    render(<PrivacyPage />);
    expect(headings()).toContain("Claude and other assistants");
    let text = article().textContent ?? "";
    expect(text).toMatch(/goes to the company behind that assistant, under the member\u2019s own agreement with it, because they chose to connect it/);
    expect(text).toMatch(/Linkar itself does not send workspace data to an AI provider for this/);
    expect(text).toMatch(/Linkar does not use AI to write replies/);
    cleanup();

    render(<DataProcessingPage />);
    text = article().textContent ?? "";
    expect(text).toMatch(/That provider works for you and is not our sub-processor/);
    expect(text).toMatch(/counts as your instruction/);
    cleanup();

    render(<TermsPage />);
    text = article().textContent ?? "";
    expect(text).toMatch(/Whoever makes a key for Claude or another assistant is responsible for everything done with it/);
    expect(text).toMatch(/end it in Settings under Claude/);
  });

  it("the addendum gives the business the same days to ask for its data back", () => {
    render(<DataProcessingPage />);
    expect(article().textContent).toContain(`we delete its data ${CLOSED_WORKSPACE_DAYS} days later`);
  });

  it("the data processing addendum does not promise terms that Meta and Razorpay do not give", () => {
    render(<DataProcessingPage />);
    const text = article().textContent ?? "";
    expect(text).not.toMatch(/no less protective/);
    expect(text).toMatch(/Both also use data for their own purposes, under their own terms/);
  });

  it("the service providers list includes email, support mail, hosting, and network providers", () => {
    render(<ServiceProvidersPage />);
    const text = article().textContent ?? "";
    expect(text).toMatch(/Resend\. The emails Linkar itself sends/);
    expect(text).toMatch(/notices to you and your team, such as a new lead or a chat assigned to someone/);
    expect(text).toMatch(/Supabase\..*sign-up and password reset emails/);
    expect(text).toMatch(/Zoho\. Our support mailbox/);
    expect(text).toMatch(/netcup\./);
    expect(text).toMatch(/Cloudflare\./);
    expect(text).toMatch(/Cloudflare Web Analytics counts visits/);
    expect(text).toMatch(/Valkey/);
  });

  it("the service providers page promises nothing that Meta or Razorpay cannot keep", () => {
    render(<ServiceProvidersPage />);
    const text = article().textContent ?? "";
    expect(text).not.toMatch(/contractually bound|only on our instructions\. This|every provider/);
    expect(text).toMatch(/Meta uses this data for its own purposes under its own terms/);
    expect(text).toMatch(/Razorpay handles payments under its own terms/);
  });

  it("the contact page gives the operator, email, and grievance officer", () => {
    render(<ContactPage />);
    const text = article().textContent ?? "";

    expect(text).toMatch(/Sole proprietorship, India/);
    expect(text).toMatch(/Grievance officer/);
    expect(within(article()).getAllByRole("link", { name: "support@linkar.in" }).length).toBeGreaterThan(0);
  });

  it("the cookies statement names every kind of page that uses analytics, and what happens without a choice", () => {
    render(<CookiesPage />);
    const text = article().textContent ?? "";
    for (const fact of [/feature, solution, and workflow guides/, /forgotten-password/, /nothing is loaded from Google and nothing is sent to it/, /time zone somewhere else/, /address of the page before/, /Cloudflare.*uses no cookies/, /which workspace you had open/]) {
      expect(text).toMatch(fact);
    }
    expect(text).not.toMatch(/leaves your device/);
  });

  it("the support page speaks to customers, not to Meta's reviewers", () => {
    render(<SupportPage />);
    expect(headings()).toEqual(["Contact the team", "Connection checklist", "What Linkar can do today"]);
    const text = `${article().textContent} ${supportMetadata.description}`;
    expect(text).not.toMatch(/App Review|reviewer|test account/i);
    expect(text).toMatch(/New Facebook Pages cannot be connected yet\. They are waiting for Meta\u2019s approval\./);
  });

  it("the cookies statement lets a visitor change their analytics choice", () => {
    render(<CookiesPage />);
    const controls = screen.getByRole("group", { name: "Analytics cookie choice" });

    expect(controls.textContent).toMatch(/not made a choice/);
    fireEvent.click(within(controls).getByRole("button", { name: "Accept analytics" }));
    expect(document.cookie).toContain(`${ANALYTICS_CONSENT_COOKIE}=granted`);
    expect(controls.textContent).toMatch(/You have accepted/);

    fireEvent.click(within(controls).getByRole("button", { name: "Decline analytics" }));
    expect(document.cookie).toContain(`${ANALYTICS_CONSENT_COOKIE}=denied`);
    expect(within(controls).getByRole("button", { name: "Decline analytics" }).getAttribute("aria-pressed")).toBe("true");
  });

  it.each([["/terms", TermsPage], ["/data-deletion", DataDeletionPage]] as const)("%s describes closing a workspace as it works", (_path, Page) => {
    render(<Page />);
    const text = article().textContent ?? "";
    for (const fact of [/owner of a workspace can close it .*in Settings under General/, /automations stop/, /accounts are disconnected/, /paid plan no longer renews/, new RegExp(`${CLOSED_WORKSPACE_DAYS} days`), /can reopen it/]) {
      expect(text).toMatch(fact);
    }
  });
});
