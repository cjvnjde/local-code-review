import type { PageReviewConfig } from "../shared/web-review.ts";
import { pageOverlayBundle } from "./overlay-bundle.ts" with { type: "macro" };

// Inlined as a string literal when lcr is built or transpiled; nothing is bundled at run time.
const overlay = pageOverlayBundle();

/** The classic script CDP evaluates in a reviewed page to install the overlay for one review. */
export function pageReviewScript(config: PageReviewConfig): string {
  return `((lcrPageReviewConfig) => {\n${overlay}\n})(${JSON.stringify(config)});`;
}
