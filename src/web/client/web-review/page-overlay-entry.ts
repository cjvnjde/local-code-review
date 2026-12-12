import type { PageReviewConfig } from "../../../shared/web-review.ts";
import { installPageReview } from "./page-overlay.ts";

// A parameter of the wrapper `src/web-review/page-script.ts` puts around this bundle, so the
// configuration never becomes a global of the reviewed page.
declare const lcrPageReviewConfig: PageReviewConfig;

installPageReview(lcrPageReviewConfig);
