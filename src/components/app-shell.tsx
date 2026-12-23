"use client";

import Link from "next/link";
import dynamic from "next/dynamic";
import { usePathname, useRouter } from "next/navigation";
import { createContext, Fragment, useContext, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  ChartNoAxesCombined,
  UserRound,
  CircleHelp,
  CreditCard,
  Inbox,
  LayoutDashboard,
  LogOut,
  Menu,
  Settings,
  ShieldCheck,
  UsersRound,
  Workflow,
  X,
  Zap,
} from "lucide-react";
import { requestErrorMessage } from "@/src/lib/api-error-message";
import { PRODUCT_NAME } from "@/src/lib/branding";
import { friendlyFirstName } from "@/src/lib/display-name";
import { LinkarMark } from "@/src/components/linkar-mark";
import { navigateFromLayer, useBackToClose, useNarrowScreen } from "@/src/lib/client/back-to-close";
import { saveCsv } from "@/src/lib/client/save-csv";
import { forgetPrivateMemory, keepPrivateMemoryFor } from "@/src/lib/client/private-memory";
import { useSessionEnded, watchSession } from "@/src/lib/client/session";
import { getWorkspaceBootstrap, peekWorkspaceBootstrap, refreshWorkspaceBootstrap, WORKSPACE_CHANGE_EVENT, type WorkspaceBootstrap } from "@/src/lib/client/workspace-data";
import {
  adoptOnboardingIdentity,
  clearOnboardingTabFlags,
  mayRedirectToOnboarding,
  onboardingKnownNotRequired,
  readOnboardingDeferral,
  rememberOnboardingNotRequired,
  shouldRedirectToOnboarding,
} from "@/src/lib/onboarding/redirect";
import { planIntentRedirectPath } from "@/src/lib/billing/plan-intent";
import type { OnboardingSummary } from "@/src/lib/onboarding/status";
import type { WorkspaceLimits } from "@/src/lib/entitlements/refusal";
import { ActionNotice } from "./action-notice";
import { WORKSPACE_RECENT_KEY, workspaceActions, workspacePages } from "./command-palette-items";
import { workspaceSources } from "./command-palette-sources";
import { SidebarAccountsSection } from "./sidebar-accounts";
import { InboxBadge } from "./inbox/inbox-badge";
import { hashSection } from "./use-hash-section";
import { SignedOutNotice } from "./signed-out-notice";
import { DashboardSkeleton, ScreenSkeleton } from "./skeleton";
import { AccountMenuButton, AccountMenuHead, MenuDivider, NewMenu, SearchTrigger, menuItemProps, usePaletteHotkey } from "./top-bar";
import { Presence, usePresence } from "./ui/use-presence";
import { slidingThumbRef } from "./ui/use-sliding-thumb";
import { ThemeMenuSwitch } from "./theme-toggle";
import { WorkspaceMenuRows, WorkspaceTabGuard, workspaceName } from "./workspace-switcher";

const TemplatePickerModal = dynamic(() => import("./template-picker-modal").then((module) => module.TemplatePickerModal));
// Only rendered once someone opens search (button or the keyboard shortcut),
// so it stays out of every screen's first load.
const CommandPalette = dynamic(() => import("./command-palette").then((module) => module.CommandPalette));

if (typeof window !== "undefined") watchSession();

/** Workspace destinations in the sidebar, grouped by job. */
const workspaceNavigation = [
  { href: "/dashboard", label: "Home", icon: LayoutDashboard },
  { href: "/activity", label: "Inbox", icon: Inbox },
  { href: "/contacts", label: "Contacts", icon: UsersRound },
];

const automateNavigation = [
  { href: "/automations", label: "Automations", icon: Workflow },
  { href: "/quick-automation", label: "Quick automation", icon: Zap },
  { href: "/insights", label: "Insights", icon: ChartNoAxesCombined },
];

/** Personal destinations pinned to the bottom of the sidebar. */
const accountNavigation = [
  { href: "/settings", label: "Settings", icon: Settings },
  { href: "/help", label: "Help", icon: CircleHelp },
];

/** The account menu's rows, in order (the theme switch goes before Help). */
const accountMenuLinks = [
  { href: "/profile", label: "My profile", icon: UserRound },
  { href: "/settings", label: "Settings", icon: Settings },
  { href: "/settings?section=billing", label: "Billing", icon: CreditCard },
  { href: "/help", label: "Help", icon: CircleHelp },
];

const SEARCH_PLACEHOLDER = "Search automations, contacts, messages…";

function isActive(pathname: string, href: string): boolean {
  if (href === "/") return pathname === "/";
  // /automations must not light up while /automations/sequences or /automations/broadcasts is open.
  if (href === "/automations") return pathname === "/automations" || pathname.startsWith("/automations/");
  return pathname === href || pathname.startsWith(`${href}/`);
}

export type AccountIdentity = { email: string; plan: string; role: "OWNER" | "ADMIN" | "MEMBER" };
type AccountIdentityState = Omit<AccountIdentity, "role"> & {
  role: AccountIdentity["role"] | "";
  /** Runtime SUPPORT_EMAIL from the shell bootstrap; "" until it resolves. */
  supportEmail: string;
  /** Whether the server can send emails (useCanSendEmail reads it); null until known. */
  emailReady: boolean | null;
  /** "" until the bootstrap resolves, so callers can tell "unknown" from "live". */
  mode: "demo" | "configured" | "";
  /** First-time onboarding from the bootstrap (Home cards, saved goals, name); null until known. */
  onboarding: OnboardingSummary | null;
  /** What the plan allows (usePlanRefusal in plan-notice.tsx reads it); null until known. */
  limits: WorkspaceLimits | null;
  /** Whether Facebook Pages are offered here (useFacebookOffer reads it); null until known. */
  facebookPages: boolean | null;
};

const AccountIdentityContext = createContext<AccountIdentityState>({ email: "", plan: "free", role: "", supportEmail: "", emailReady: null, mode: "", onboarding: null, limits: null, facebookPages: null });

export function useAccountIdentity(): AccountIdentityState {
  return useContext(AccountIdentityContext);
}

function displayRole(role: AccountIdentity["role"] | ""): string {
  if (!role) return "Workspace";
  return role.charAt(0) + role.slice(1).toLowerCase();
}

/** "agency" -> "Agency": the plan in plain words (the sticker stays on Billing). */
function planLabel(plan: string): string {
  const name = plan.trim() || "free";
  return name.charAt(0).toUpperCase() + name.slice(1).toLowerCase();
}

/** "Tejastelkar" for tejastelkar9@..., "Your account" when no name survives. */
function displayNameFromEmail(email: string): string {
  return friendlyFirstName(email) ?? "Your account";
}

/** One letter from the friendly name; a person glyph stands in otherwise. */
function initialsOf(email: string): string {
  return friendlyFirstName(email)?.charAt(0).toUpperCase() ?? "";
}


/** app/dev-preview/workspace mirrors the real routes under a prefix; strip it so
 * the preview highlights the same nav item the real page would. */
const DEV_PREVIEW_PREFIX = "/dev-preview/workspace";

function routePathname(pathname: string): string {
  return pathname.startsWith(DEV_PREVIEW_PREFIX) ? pathname.slice(DEV_PREVIEW_PREFIX.length) || "/" : pathname;
}

/** Window focus re-reads the shell bootstrap at most once a minute (Home's own focus refresh uses it too). */
export const FOCUS_REFRESH_MIN_AGE_MS = 60_000;

const subscribeNever = () => () => undefined;

/**
 * The bootstrap to show for an answer that just arrived. A slower, older answer
 * must not overwrite a newer one already on screen (a workspace change can
 * start a second request while the first is still out): workspace-data.ts
 * caches only the newest request's answer, so the cached bootstrap, when
 * there is one, is never older than `answer`.
 */
function latestBootstrap(answer: WorkspaceBootstrap): WorkspaceBootstrap {
  return peekWorkspaceBootstrap() ?? answer;
}

/**
 * Whether page content should wait for the onboarding decision when the
 * shell mounts on a client-side navigation into the app (leaving
 * /onboarding, say): with no bootstrap in memory and nothing remembered for
 * this tab, a page could start its own requests only to be replaced by
 * /onboarding. Full page loads never get here: they hydrate the server HTML
 * as it is (Home itself skips the requests a new workspace has no use for).
 *
 * `pathname` is the router's (usePathname, with any dev-preview prefix, as
 * routeOnboarding sees it), not window.location: Next commits the new URL
 * only after this first render, so window.location still shows the page
 * being left. Its query string is trusted only once the URL matches; until
 * then it counts as empty, which can only hold the page a little longer,
 * never skip a redirect.
 */
function onboardingUndecided(pathname: string): boolean {
  const search = window.location.pathname === pathname ? window.location.search : "";
  const deferredAt = readOnboardingDeferral();
  const cached = peekWorkspaceBootstrap();
  if (cached) return shouldRedirectToOnboarding(cached.onboarding, pathname, search, deferredAt);
  return !onboardingKnownNotRequired() && mayRedirectToOnboarding(pathname, search, deferredAt);
}

export function AppShell({ children }: Readonly<{ children: React.ReactNode }>) {
  const routerPathname = usePathname();
  const pathname = routePathname(routerPathname);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<AccountIdentity["role"] | "">("");
  const [plan, setPlan] = useState("free");
  const [limits, setLimits] = useState<WorkspaceLimits | null>(null);
  const [facebookPages, setFacebookPages] = useState<boolean | null>(null);
  const [supportEmail, setSupportEmail] = useState("");
  const [emailReady, setEmailReady] = useState<boolean | null>(null);
  const [mode, setMode] = useState<AccountIdentityState["mode"]>("");
  const [igAvatarUrl, setIgAvatarUrl] = useState("");
  const [platformOwner, setPlatformOwner] = useState(false);
  const [identityError, setIdentityError] = useState("");
  const [workspaceId, setWorkspaceId] = useState("");
  const [workspaces, setWorkspaces] = useState<NonNullable<WorkspaceBootstrap["workspaces"]>>([]);
  const sessionEnded = useSessionEnded();
  const [onboarding, setOnboarding] = useState<OnboardingSummary | null>(null);
  const [toOnboarding, setToOnboarding] = useState(false);
  // True only while hydrating server HTML. Server-rendered content always
  // hydrates as it is (holding it back would mismatch the HTML); a shell
  // mounted in the browser holds the page until the onboarding decision.
  const hydrating = useSyncExternalStore(subscribeNever, () => false, () => true);
  const [holdContent, setHoldContent] = useState(() => !hydrating && onboardingUndecided(routerPathname));
  const router = useRouter();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [exportError, setExportError] = useState("");
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  // Leaves with a short exit beat instead of vanishing (ui/use-presence).
  const drawer = usePresence(drawerOpen);

  const palettePages = useMemo(() => workspacePages({ platformOwner }), [platformOwner]);
  const paletteActions = useMemo(
    () => workspaceActions({ canManage: role !== "MEMBER", canExport: limits?.exportsEnabled !== false, facebookPages: facebookPages === true }),
    [role, limits, facebookPages],
  );
  const paletteSearch = useMemo(() => workspaceSources(), []);
  usePaletteHotkey(paletteOpen, setPaletteOpen);

  // Fetch the palette's code once the screen is idle, so the first ⌘K opens
  // it instantly without it weighing on any screen's first load.
  useEffect(() => {
    const warm = () => void import("./command-palette");
    if (typeof window.requestIdleCallback !== "function") {
      const timer = window.setTimeout(warm, 2_000);
      return () => window.clearTimeout(timer);
    }
    const handle = window.requestIdleCallback(warm, { timeout: 5_000 });
    return () => window.cancelIdleCallback(handle);
  }, []);

  const closePalette = () => {
    setPaletteOpen(false);
    // The next session lists fresh automations and contacts.
    paletteSearch.reset();
  };

  const restoreMenuFocus = useRef(false);
  const closeDrawer = () => setDrawerOpen(false);
  // The top bar is inert while the drawer is open, so focus can only go back
  // to the menu button after the close has rendered (effect below).
  const closeDrawerAndRestoreFocus = () => {
    restoreMenuFocus.current = true;
    setDrawerOpen(false);
  };

  // On a phone Back closes the open menu first. A page opened from the menu
  // takes the place of the menu's history entry (back-to-close.ts).
  useBackToClose(useNarrowScreen() && drawerOpen, closeDrawerAndRestoreFocus);
  const openFromMenu = (href: string) => (event: { preventDefault: () => void }) => {
    if (!drawerOpen) return;
    event.preventDefault();
    navigateFromLayer(router, href);
  };

  useEffect(() => {
    if (drawerOpen || !restoreMenuFocus.current) return;
    restoreMenuFocus.current = false;
    menuButtonRef.current?.focus();
  }, [drawerOpen]);

  // Back and Forward, once nothing is left to ask about (unsaved-changes.ts).
  const cameBackTo = useRef<string | null>(null);
  useEffect(() => {
    const onPopState = () => { cameBackTo.current = window.location.pathname; };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // Instant, not smooth: html has scroll-behavior: smooth for in-page anchors,
  // and animating back to the top on every navigation made pages feel slow.
  // Back returns to the place the page was left at (the browser sees to it),
  // and an address with a section in it (#tracked-links) opens at that section.
  useEffect(() => {
    const cameBack = cameBackTo.current === pathname;
    cameBackTo.current = null;
    if (cameBack || hashSection()) return;
    window.scrollTo({ top: 0, left: 0, behavior: "instant" });
  }, [pathname]);

  const planIntentHandedOver = useRef(false);
  // A new owner (or invited member) who has not finished or skipped
  // onboarding is sent there before the app. The flag rides the bootstrap
  // payload, so this costs no extra request.
  //
  // Only the bootstrap the shell mounts with may redirect (`allowRedirect`).
  // A focus or workspace-change refresh still updates the onboarding state
  // and the tab's flags, but never pulls someone off a page they are using:
  // a deferral running out while the builder holds unsaved edits must not
  // throw those edits away. The next shell mount or full load asks again.
  const routeOnboarding = useEffectEvent((data: WorkspaceBootstrap, allowRedirect: boolean) => {
    setOnboarding(data.onboarding ?? null);
    // A different account signed in on this tab: the deferral and the
    // "not required" flag were someone else's.
    adoptOnboardingIdentity(data.email ?? "");
    keepPrivateMemoryFor(data.email ?? "");
    if (data.onboarding) rememberOnboardingNotRequired(!data.onboarding.required);
    // A deferral (onboarding could not load, or a skip could not be saved)
    // lets people use the app instead of bouncing them straight back.
    if (shouldRedirectToOnboarding(data.onboarding, window.location.pathname, window.location.search, readOnboardingDeferral())) {
      // A held page stays held: the mount's own answer decides it.
      if (!allowRedirect) return;
      setToOnboarding(true);
      router.replace("/onboarding");
      return;
    }
    setHoldContent(false);
    // A plan picked on /pricing: after sign-in (and onboarding) Home hands
    // over to that plan's checkout in Billing, once per page load.
    const billing = planIntentHandedOver.current ? null : planIntentRedirectPath(data.planIntent, data.onboarding, window.location.pathname);
    if (billing) {
      planIntentHandedOver.current = true;
      router.replace(billing);
    }
  });

  useEffect(() => {
    let mounted = true;
    getWorkspaceBootstrap()
      .then((answer) => {
        if (!mounted) return;
        const data = latestBootstrap(answer);
        setEmail(data.email ?? "");
        setRole(data.role ?? "");
        setPlan(data.plan ?? "free");
        setLimits(data.limits ?? null);
        setFacebookPages(data.facebookPages ?? null);
        setSupportEmail(data.supportEmail ?? "");
        setEmailReady(data.emailReady ?? null);
        setMode(data.mode ?? "");
        setIgAvatarUrl(data.igAvatarUrl ?? "");
        setPlatformOwner(data.platformOwner ?? false);
        setWorkspaceId(data.workspaceId ?? "");
        setWorkspaces(data.workspaces ?? []);
        setIdentityError("");
        routeOnboarding(data, true);
      })
      .catch((caught: unknown) => {
        if (!mounted) return;
        // Surface a recoverable error so the top bar can say so instead of
        // silently rendering the empty default identity forever.
        setIdentityError(requestErrorMessage(caught, "Could not load the workspace session"));
        // Never redirect on an error: show the page.
        setHoldContent(false);
      });
    return () => {
      mounted = false;
    };
  }, []);

  // Refresh on focus so role / plan / avatar updates from a sibling tab are
  // picked up without a full reload (at most once a minute, sharing a request
  // already in flight, and never for a hidden tab), and right away when this
  // tab changes billing or a channel connection (notifyWorkspaceChanged in
  // workspace-data.ts).
  useEffect(() => {
    let active = true;
    function refresh(request: Promise<WorkspaceBootstrap>) {
      void request
        .then((answer) => {
          if (!active) return;
          const data = latestBootstrap(answer);
          setEmail(data.email ?? "");
          setRole(data.role ?? "");
          setPlan(data.plan ?? "free");
          setLimits(data.limits ?? null);
          setFacebookPages(data.facebookPages ?? null);
          setSupportEmail(data.supportEmail ?? "");
          setEmailReady(data.emailReady ?? null);
          setMode(data.mode ?? "");
          setIgAvatarUrl(data.igAvatarUrl ?? "");
          setPlatformOwner(data.platformOwner ?? false);
          setWorkspaceId(data.workspaceId ?? "");
          setWorkspaces(data.workspaces ?? []);
          setIdentityError("");
          // Never a redirect from here (see routeOnboarding).
          routeOnboarding(data, false);
        })
        .catch(() => undefined);
    }
    function onFocus() {
      if (document.hidden) return;
      refresh(refreshWorkspaceBootstrap({ minAgeMs: FOCUS_REFRESH_MIN_AGE_MS }));
    }
    function onWorkspaceChange() {
      refresh(refreshWorkspaceBootstrap());
    }
    window.addEventListener("focus", onFocus);
    window.addEventListener(WORKSPACE_CHANGE_EVENT, onWorkspaceChange);
    return () => {
      active = false;
      window.removeEventListener("focus", onFocus);
      window.removeEventListener(WORKSPACE_CHANGE_EVENT, onWorkspaceChange);
    };
  }, []);

  useEffect(() => {
    if (!drawerOpen) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    sidebarRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closeDrawerAndRestoreFocus();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = Array.from(sidebarRef.current?.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ) ?? []);
      if (focusable.length === 0) {
        event.preventDefault();
        sidebarRef.current?.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === sidebarRef.current)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === sidebarRef.current)) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [drawerOpen]);

  // The button's name is "Account menu", so the picture itself is decorative.
  const avatar = igAvatarUrl ? (
    // eslint-disable-next-line @next/next/no-img-element -- Meta CDN avatar; next/image adds no value for one remote photo.
    <img className="avatar is-photo" src={igAvatarUrl} alt="" />
  ) : (
    <span className="avatar" aria-hidden>{initialsOf(email) || <UserRound size={16} strokeWidth={2} />}</span>
  );

  return (
    <AccountIdentityContext.Provider value={{ email, role, plan, supportEmail, emailReady, mode, onboarding, limits, facebookPages }}>
      <a className="skip-link" href="#main-content">Skip to content</a>
      <div className="app-frame">
      {drawer.mounted && (
        // Pointer-only: keyboard and screen-reader users get the labelled close
        // button inside the drawer, so the scrim stays out of the tab order.
        <button className="scrim" type="button" aria-hidden tabIndex={-1} data-state={drawer.state} onClick={closeDrawerAndRestoreFocus} />
      )}

      <aside
        ref={sidebarRef}
        className="sidebar"
        data-open={String(drawerOpen)}
        data-state={drawer.mounted ? drawer.state : undefined}
        aria-label="Workspace sidebar"
        aria-modal={drawerOpen || undefined}
        role={drawerOpen ? "dialog" : undefined}
        tabIndex={-1}
      >
        <div className="sidebar-head">
          <Link className="sidebar-brand" href="/dashboard" onClick={closeDrawer} onNavigate={openFromMenu("/dashboard")}>
            <LinkarMark className="brand-mark" />
            <span className="brand-name">{PRODUCT_NAME}</span>
          </Link>
          {/* The drawer's own way out: the scrim and Escape are invisible on a phone. */}
          {drawerOpen ? (
            <button className="sidebar-close" type="button" aria-label="Close navigation" onClick={closeDrawerAndRestoreFocus}>
              <X size={20} aria-hidden />
            </button>
          ) : null}
        </div>
        {workspaces.length > 1 ? <p className="sidebar-workspace" title={workspaceName(workspaces, workspaceId) ?? undefined}>{workspaceName(workspaces, workspaceId)}</p> : null}

        <nav ref={slidingThumbRef} className="sidebar-nav" aria-label="Workspace sections">
          {[...workspaceNavigation, ...automateNavigation].map(({ href, label, icon: Icon }, index) => (
            <Fragment key={href}>
              {index === workspaceNavigation.length ? <span className="sidebar-label" aria-hidden>Automate</span> : null}
              <Link
                className={`sidebar-link ${isActive(pathname, href) ? "is-active" : ""}`}
                href={href}
                aria-current={isActive(pathname, href) ? "page" : undefined}
                onClick={closeDrawer}
                onNavigate={openFromMenu(href)}
              >
                <Icon size={17} strokeWidth={1.9} />
                {label}
                {href === "/activity" ? <InboxBadge pathname={pathname} /> : null}
              </Link>
            </Fragment>
          ))}
        </nav>

        <SidebarAccountsSection limits={role === "MEMBER" ? null : limits} onNavigate={closeDrawer} openFromMenu={openFromMenu} />

        <span className="sidebar-spacer" />

        {/* Admin sits in the same group as Settings and Help, with the same
            row spacing, instead of floating in a block of its own. */}
        <nav ref={slidingThumbRef} className="sidebar-nav" aria-label="Account">
          {platformOwner ? (
            // A plain link, not next/link: /admin redirects to the admin
            // host, and a prefetch or client-side fetch of it is blocked by
            // connect-src. The browser just navigates there. The menu stays
            // open meanwhile: closing it goes back in the history, which
            // would stop the load.
            <a className="sidebar-link" href="/admin">
              <ShieldCheck size={17} strokeWidth={1.9} />
              Admin
            </a>
          ) : null}
          {accountNavigation.map(({ href, label, icon: Icon }) => (
            <Link
              key={href}
              className={`sidebar-link ${isActive(pathname, href) ? "is-active" : ""}`}
              href={href}
              aria-current={isActive(pathname, href) ? "page" : undefined}
              onClick={closeDrawer}
              onNavigate={openFromMenu(href)}
            >
              <Icon size={17} strokeWidth={1.9} />
              {label}
            </Link>
          ))}
        </nav>
      </aside>

        <div className="main-content" inert={drawerOpen} aria-hidden={drawerOpen || undefined}>
          <header className="app-topbar">
            <button
              ref={menuButtonRef}
              className="hamburger"
              type="button"
              aria-label="Open navigation"
              aria-expanded={drawerOpen}
              onClick={() => setDrawerOpen(true)}
            >
              <Menu size={20} />
            </button>
            <Link className="brand topbar-brand" href="/dashboard" aria-label={`${PRODUCT_NAME} overview`}>
              <LinkarMark className="brand-mark" />
              <span className="brand-name">{PRODUCT_NAME}</span>
            </Link>
            <SearchTrigger placeholder={SEARCH_PLACEHOLDER} onOpen={() => setPaletteOpen(true)} />
            <span className="topbar-spacer" />
            <NewMenu onTemplate={() => setTemplateOpen(true)} />
            {role === "" ? (
              identityError ? (
                <p className="topbar-account-error" role="alert" title={identityError}>Account unavailable</p>
              ) : (
                <span className="topbar-account-skeleton skeleton-block" aria-hidden />
              )
            ) : (
              <AccountMenuButton label="Account menu" menuId="account-menu" avatar={avatar}>
                {(close) => (
                  <>
                    <AccountMenuHead
                      avatar={avatar}
                      name={displayNameFromEmail(email)}
                      email={email || `${PRODUCT_NAME} workspace`}
                      meta={`${displayRole(role)} · ${planLabel(plan)} plan`}
                    />
                    <MenuDivider />
                    <WorkspaceMenuRows currentId={workspaceId} workspaces={workspaces} onClose={close} />
                    {accountMenuLinks.map(({ href, label, icon: Icon }) => (
                      <Fragment key={href}>
                        {/* The theme switch sits between Billing and Help. */}
                        {href === "/help" ? <ThemeMenuSwitch className="menu-item" /> : null}
                        <Link
                          className="menu-item"
                          href={href}
                          {...menuItemProps}
                          aria-current={pathname === href ? "page" : undefined}
                          onClick={close}
                        >
                          <Icon size={16} strokeWidth={1.9} aria-hidden />
                          <span className="menu-item-label">{label}</span>
                        </Link>
                      </Fragment>
                    ))}
                    <MenuDivider />
                    {/* The next account on this tab must not inherit this one's onboarding flags or half-typed replies. */}
                    <form action="/api/auth/logout" method="post" onSubmit={() => { clearOnboardingTabFlags(); forgetPrivateMemory(); }}>
                      <button className="menu-item is-danger" type="submit" {...menuItemProps}>
                        <LogOut size={16} strokeWidth={1.9} aria-hidden />
                        <span className="menu-item-label">Sign out</span>
                      </button>
                    </form>
                  </>
                )}
              </AccountMenuButton>
            )}
          </header>

          {/* The one landmark for page content; screens render plain wrappers
              inside it. tabIndex lets the skip link move focus here. */}
          <main id="main-content" className="app-content-slot" tabIndex={-1} aria-busy={toOnboarding || undefined}>
            {toOnboarding ? null : holdContent ? (pathname === "/dashboard" ? <DashboardSkeleton /> : <ScreenSkeleton />) : children}
          </main>
        </div>
      </div>

      <Presence>{sessionEnded ? <SignedOutNotice /> : null}</Presence>
      <Presence>
        {paletteOpen ? (
          <CommandPalette
            label="Search Linkar"
            placeholder={SEARCH_PLACEHOLDER}
            pages={palettePages}
            actions={paletteActions}
            sources={paletteSearch.sources}
            recentKey={WORKSPACE_RECENT_KEY}
            recentOwner={email}
            onAction={(action) => {
              if (action === "template") setTemplateOpen(true);
              if (action === "export-contacts") {
                setExportError("");
                saveCsv("/api/contacts/export").catch((caught: unknown) => setExportError(requestErrorMessage(caught, "Could not export your contacts")));
              }
            }}
            onClose={closePalette}
          />
        ) : null}
      </Presence>
      <WorkspaceTabGuard currentId={workspaceId} workspaces={workspaces} />
      <Presence>{exportError ? <ActionNotice tone="error" message={exportError} onDismiss={() => setExportError("")} /> : null}</Presence>
      <Presence>{templateOpen ? <TemplatePickerModal goals={onboarding?.goals} onClose={() => setTemplateOpen(false)} /> : null}</Presence>
    </AccountIdentityContext.Provider>
  );
}
