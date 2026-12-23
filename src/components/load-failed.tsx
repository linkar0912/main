"use client";

import type { ReactNode } from "react";
import { RefreshCw } from "lucide-react";

/** In place of a part of the page that did not load, so that it never reads as empty. */
export function LoadFailed({ children, onRetry }: { children: ReactNode; onRetry: () => void }) {
  return (
    <div className="home-range-error" role="alert">
      <p>{children}</p>
      <button className="button button-secondary button-small" type="button" onClick={onRetry}><RefreshCw size={15} aria-hidden /> Try again</button>
    </div>
  );
}
