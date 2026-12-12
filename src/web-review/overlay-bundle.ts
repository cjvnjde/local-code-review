import path from "node:path";

/**
 * Build-time macro: the reviewed-page overlay as one classic script. Bun refuses `Bun.build` inside
 * a macro while it bundles, so this runs the CLI of the same Bun binary. The script reads its
 * configuration from a free `lcrPageReviewConfig` that `pageReviewScript` binds.
 */
export function pageOverlayBundle(): string {
  const entry = path.join(
    import.meta.dir,
    "../web/client/web-review/page-overlay-entry.ts",
  );
  const build = Bun.spawnSync(
    [
      process.execPath,
      "build",
      entry,
      "--target=browser",
      "--format=iife",
      "--minify",
    ],
    { stderr: "pipe" },
  );
  if (!build.success)
    throw new Error("Could not bundle the page overlay:\n" + build.stderr);
  return build.stdout.toString().trim();
}
