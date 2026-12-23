import Link from "next/link";

export const BILLING_HREF = "/settings?section=billing";

/** An error sentence as it is, with the word Billing in it opening Billing. */
export function ErrorText({ children }: { children: string }) {
  const at = children.indexOf("Billing");
  if (at < 0) return children;
  // One element: an error line is a flex box, which would set the parts apart.
  return <span>{children.slice(0, at)}<Link href={BILLING_HREF}>Billing</Link>{children.slice(at + "Billing".length)}</span>;
}
