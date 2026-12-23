import { FACEBOOK_PAGES_OPEN } from "@/src/lib/facebook/availability";
import styles from "./trust-lockups.module.css";

/**
 * Linkar's trust lockups, sized like ManyChat's partner row: at the foot of
 * the hero and under the footer's brand line. All share one shape: an icon and
 * two short lines in the site's sans face. Every claim has to be literally
 * true and say what Meta approved, no more: its review passed Linkar's
 * Instagram permissions. So no Meta logo (Meta wants to approve each use), no
 * "Meta Verified" (the name of Meta's paid badge), no partner badges or
 * ratings Linkar has not earned, and no usage figure typed in by hand.
 *
 * `channel="facebook"` is for Facebook Page guides: the Instagram lockups say
 * nothing about a Facebook Page, so they are left out. The homepage and the
 * footer keep the default, all three.
 */
export function TrustLockups({ className, channel = "instagram" }: { className?: string; channel?: "instagram" | "facebook" }) {
  const approved = channel === "instagram" ? "Instagram access" : FACEBOOK_PAGES_OPEN ? "Facebook access" : null;
  return (
    <ul className={className ? `${styles.list} ${className}` : styles.list} aria-label="Why people trust Linkar">
      {channel === "instagram" ? (
        <li>
          <svg className={styles.icon} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <rect x="2" y="2" width="20" height="20" rx="6" fill="currentColor" />
            <circle cx="12" cy="12" r="4.6" fill="none" stroke="var(--lockup-cutout, #101116)" strokeWidth="2" />
            <circle cx="17.4" cy="6.6" r="1.35" fill="var(--lockup-cutout, #101116)" />
          </svg>
          <span className={styles.text}><span>Official</span><span>Instagram API</span></span>
        </li>
      ) : null}
      {approved ? (
        <li>
          <svg className={styles.icon} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <circle cx="12" cy="12" r="10" fill="currentColor" />
            <path d="m7.4 12.4 3.1 3.1 6.1-6.6" fill="none" stroke="var(--lockup-cutout, #101116)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span className={styles.text}><span>{approved}</span><span>approved by Meta</span></span>
        </li>
      ) : null}
      <li>
        <svg className={styles.icon} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <rect x="2" y="4.5" width="20" height="15" rx="3.5" fill="currentColor" />
          <path d="M2 9.8h20M6 15.2h4" stroke="var(--lockup-cutout, #101116)" strokeWidth="2.2" />
        </svg>
        <span className={styles.text}><span>Free to start</span><span>no card needed</span></span>
      </li>
    </ul>
  );
}
