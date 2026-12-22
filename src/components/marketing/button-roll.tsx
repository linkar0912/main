import styles from "./primitives.module.css";

type ButtonRollProps = {
  label: string;
};

/**
 * A label that rolls over to a copy of itself on hover and keyboard focus. The
 * page holds the label once, as ordinary text. The copy is drawn by the
 * stylesheet from data-label, so search engines and people who select the
 * text never meet it twice.
 */
export function ButtonRoll({ label }: ButtonRollProps) {
  return (
    <span className={styles.buttonRoll}>
      <span className={`${styles.buttonRollCopy} ${styles.buttonRollCopyPrimary}`}>
        {label}
      </span>
      <span
        className={`${styles.buttonRollCopy} ${styles.buttonRollCopySecondary}`}
        data-label={label}
        aria-hidden="true"
      />
    </span>
  );
}
