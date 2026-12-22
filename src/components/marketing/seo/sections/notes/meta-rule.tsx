import { Fragment } from "react";
import type { SeoPage } from "@/src/content/seo";
import { META_RULES_CHECKED, metaRules } from "@/src/content/seo/meta-rules";
import styles from "./meta-rule.module.css";

const checkedOn = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })
  .format(new Date(`${META_RULES_CHECKED}T00:00:00Z`));

/** What Instagram allows for this guide's kind of conversation, with Meta's own page to check it against. */
export function MetaRuleNote({ page, className }: { page: SeoPage; className?: string }) {
  const rule = metaRules[page.topic];
  if (!rule) return null;
  return (
    <div className={className ? `${styles.rule} ${className}` : styles.rule} data-meta-rule="">
      <h4 className={styles.title}>What Instagram allows</h4>
      <p className={styles.text}>{rule.text}</p>
      <p className={styles.source}>
        {"Source: "}
        {rule.sources.map(({ label, href }, index) => (
          <Fragment key={href}>
            {index > 0 ? " and " : null}
            <a href={href} rel="noreferrer">{label}</a>
          </Fragment>
        ))}
        {", read on "}
        <time dateTime={META_RULES_CHECKED}>{checkedOn}</time>.
      </p>
    </div>
  );
}
