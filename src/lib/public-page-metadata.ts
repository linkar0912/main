import type { Metadata } from "next";
import { PRODUCT_NAME } from "./branding";
import { OPEN_GRAPH_DEFAULTS } from "./site-url";
import { DEFAULT_SOCIAL_IMAGE } from "./social-image";

/**
 * Title, description, canonical address and share card of a legal or help
 * page. The addresses stay relative: metadataBase in the root layout makes
 * them absolute. A page that sets openGraph replaces the inherited one, so the
 * shared card is named here.
 */
export function publicPageMetadata({ path, name, description }: { path: string; name: string; description: string }): Metadata {
  const title = `${name} · ${PRODUCT_NAME}`;
  return {
    title,
    description,
    alternates: { canonical: path },
    openGraph: { ...OPEN_GRAPH_DEFAULTS, url: path, title, description, images: [DEFAULT_SOCIAL_IMAGE] },
    twitter: { card: "summary_large_image", title, description, images: [DEFAULT_SOCIAL_IMAGE] },
  };
}
