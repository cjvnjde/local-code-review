import {
  uiSettingsPatchSchema,
  type UiSettings,
} from "../../shared/settings.ts";
import type { Theme, ThemeDraft } from "../../shared/themes.ts";
import { RequestInputError, readJsonRequest } from "../request.ts";
import {
  JSON_LIMITS,
  parserSetupRequestSchema,
  themeRequestSchema,
} from "../request-schemas.ts";
import type { Route } from "../router.ts";
import type { RouteDeps } from "./support.ts";

const noStore = { "cache-control": "no-store" };

/** Persistent preferences: UI settings, themes, and optional parser setup. */
export function preferenceRoutes(deps: RouteDeps): Route[] {
  const { options, prefs } = deps;
  let settingsWrites = Promise.resolve();
  const invalid = (error: unknown) =>
    Response.json(
      { error: (error as Error).message },
      { status: error instanceof RequestInputError ? error.status : 400 },
    );

  return [
    {
      path: "/api/tree-sitter",
      sameOrigin: "Access parser setup from the review origin.",
      unavailable: () =>
        options.treeSitter
          ? undefined
          : Response.json(
              { error: "Parser setup is unavailable." },
              { status: 503 },
            ),
      json: ["POST"],
      // `unavailable` has confirmed parser setup exists before either method runs.
      methods: {
        GET: async () =>
          Response.json(await options.treeSitter!.status(), {
            headers: noStore,
          }),
        POST: async ({ request }) => {
          const setup = options.treeSitter!;
          const { action } = await readJsonRequest(
            request,
            parserSetupRequestSchema,
            1024,
          );
          if (action === "refresh")
            return Response.json(await setup.refresh(), { headers: noStore });
          setup.startInstall(
            action === "install-detected" ? "detected" : "recommended",
          );
          return Response.json(await setup.status(), {
            status: 202,
            headers: noStore,
          });
        },
      },
    },
    {
      path: "/api/themes",
      sameOrigin: "Access themes from the review origin.",
      json: ["POST"],
      methods: {
        GET: async () =>
          Response.json(await deps.getThemes(), { headers: noStore }),
        POST: async ({ request }) => {
          let draft: ThemeDraft;
          try {
            draft = await readJsonRequest(
              request,
              themeRequestSchema,
              JSON_LIMITS.theme,
            );
          } catch (error) {
            return invalid(error);
          }
          if (!options.saveTheme)
            return Response.json(
              { error: "Theme storage is not configured for this server." },
              { status: 503 },
            );
          const saved = await options.saveTheme(draft);
          options.hub.emit({ type: "settings" });
          return Response.json(saved, { status: 201, headers: noStore });
        },
      },
    },
    {
      path: "/api/settings",
      sameOrigin: "Access settings from the review origin.",
      json: ["PUT"],
      methods: {
        GET: () =>
          Response.json(
            {
              runId: deps.runId,
              defaults: deps.defaults,
              settings: prefs.settings,
              contextToken: deps.contextToken,
            },
            { headers: noStore },
          ),
        PUT: async ({ request }) => {
          let patch: Partial<UiSettings>;
          let selectedTheme: Theme | undefined;
          try {
            patch = await readJsonRequest(
              request,
              uiSettingsPatchSchema,
              JSON_LIMITS.settings,
            );
            if (patch.theme !== undefined) {
              selectedTheme = (await deps.getThemes()).themes.find(
                (theme) => theme.id === patch.theme,
              );
              if (!selectedTheme)
                throw new Error(`Unknown theme ID: ${patch.theme}`);
            }
          } catch (error) {
            return invalid(error);
          }
          const write = settingsWrites.then(async () => {
            await options.saveUiSettings?.(patch);
            prefs.settings = { ...prefs.settings, ...patch };
            options.web?.configureContext(prefs.settings);
            if (selectedTheme) options.web?.configureTheme?.(selectedTheme);
            options.agent?.contextMode?.(prefs.settings.aiContext);
            options.hub.emit({ type: "settings" });
          });
          settingsWrites = write.catch(() => {});
          await write;
          return Response.json(
            { ok: true, settings: prefs.settings },
            { headers: noStore },
          );
        },
      },
    },
  ];
}
