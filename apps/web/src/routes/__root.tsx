import { type ServerLifecycleWelcomePayload } from "@cadsense/contracts";
import { squashAtomCommandFailure } from "@cadsense/client-runtime/state/runtime";
import {
  Outlet,
  createRootRoute,
  type ErrorComponentProps,
  useLocation,
  useNavigate,
  useSearch,
} from "@tanstack/react-router";
import { Suspense, useEffect, useEffectEvent, useRef, useState } from "react";

import { APP_BASE_NAME, APP_DISPLAY_NAME, APP_STAGE_LABEL } from "../branding";
import { resolveServerBackedAppDisplayName } from "../branding.logic";
import { AppSidebarLayout } from "../components/AppSidebarLayout";
import { CommandPalette } from "../components/CommandPalette";
import { AddProjectDialog } from "../components/AddProjectDialog";
import { parseSettingsSearch } from "../components/settings/settingsLocation";
import { ConfirmDialogHost } from "../components/ConfirmDialogHost";
import { ChunkLoadBoundary, lazyChunk } from "../components/ChunkLoadBoundary";
import { SlowRpcRequestToastCoordinator } from "../components/SlowRpcRequestToastCoordinator";
import { Button } from "@cadsense/ui/button";
import {
  AnchoredToastProvider,
  stackedThreadToast,
  ToastProvider,
  toastManager,
} from "../components/ui/toast";
import { applyAppearanceFontVariables } from "~/appearanceFonts";
import { useClientSettings } from "../hooks/useSettings";
import { configureClientTracing } from "../observability/clientTracing";
import { resolveInitialPrimaryEnvironmentDescriptor } from "../environments/primary";
import { shellEnvironment } from "../state/shell";
import { useAtomValue } from "@effect/atom-react";
import { useAtomCommand } from "../state/use-atom-command";
import { usePrimaryEnvironment } from "../state/environments";
import {
  primaryServerConfigAtom,
  primaryServerConfigEventAtom,
  primaryServerWelcomeAtom,
} from "../state/server";
import { setActiveEnvironmentId } from "../state/entities";
import {
  createKeybindingsUpdateToastController,
  type KeybindingsUpdateToastController,
} from "../components/KeybindingsUpdateToast.logic";

// Every settings panel sits behind this import, so it loads the first time settings opens.
const SettingsOverlay = lazyChunk(() =>
  import("../components/settings/SettingsModal").then((module) => module.SettingsOverlay),
);
import { isSidebarEmbed } from "../embed/embedMode";
// Both are light, and must stay so: they are in the startup code of the desktop too. They tell
// the browser extension's page, when one frames this app, how the server connection is doing.
import { framedByExtension } from "../embed/embedHost";
import { EmbedServerReport } from "../embed/EmbedServerReport";
// Only the browser extension's sidebar shows this shell. It brings the CAD comments list and
// with it the 3D renderer, so the desktop must not load it at startup.
const SidebarEmbedShell = lazyChunk(() =>
  import("../embed/SidebarEmbedShell").then((module) => module.SidebarEmbedShell),
);
import { platform } from "../platform";

export const Route = createRootRoute({
  beforeLoad: async () => {
    await resolveInitialPrimaryEnvironmentDescriptor();
    return {};
  },
  validateSearch: parseSettingsSearch,
  component: RootRouteView,
  errorComponent: RootRouteErrorView,
  head: () => ({
    meta: [{ name: "title", content: APP_DISPLAY_NAME }],
  }),
});

function RootRouteView() {
  const appShell = (
    <CommandPalette>
      <AddProjectDialog />
      <AppSidebarLayout>
        {isSidebarEmbed ? (
          // If the shell's chunk fails to load, the chat still shows, without the tabs.
          <ChunkLoadBoundary fallback={<Outlet />}>
            <Suspense fallback={null}>
              <SidebarEmbedShell>
                <Outlet />
              </SidebarEmbedShell>
            </Suspense>
          </ChunkLoadBoundary>
        ) : (
          <Outlet />
        )}
      </AppSidebarLayout>
      <LazySettingsOverlay />
    </CommandPalette>
  );

  return (
    <ToastProvider>
      <AnchoredToastProvider>
        <DocumentTitleSync />
        <FontAppearanceSync />
        <AuthenticatedTracingBootstrap />
        <ConfirmDialogHost />
        <SlowRpcRequestToastCoordinator />
        <EventRouter />
        {framedByExtension ? <EmbedServerReport /> : null}
        {appShell}
      </AnchoredToastProvider>
    </ToastProvider>
  );
}

/**
 * Mounts the settings modal, and so fetches its code, when settings first opens or once the
 * browser goes idle after startup, whichever comes first. It then stays mounted and renders
 * nothing while closed, as it did in the startup bundle, so a later open shows it in the same
 * frame and keys typed while it opens never reach the composer.
 */
function LazySettingsOverlay() {
  const open = useSearch({ from: "__root__", select: (search) => search.settings !== undefined });
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    if (typeof window.requestIdleCallback === "function") {
      const handle = window.requestIdleCallback(() => setIdle(true), { timeout: 5_000 });
      return () => window.cancelIdleCallback(handle);
    }
    const handle = window.setTimeout(() => setIdle(true), 2_000);
    return () => window.clearTimeout(handle);
  }, []);
  if (!open && !idle) return null;
  return (
    // A chunk that fails to load (offline, replaced by a deploy, desktop backend restarting)
    // must not take down the app. Other errors still reach the root error view.
    <ChunkLoadBoundary fallback={<SettingsLoadFailed />}>
      <Suspense fallback={null}>
        <SettingsOverlay />
      </Suspense>
    </ChunkLoadBoundary>
  );
}

/**
 * Shown in place of settings, only while it is open, when its code failed to load. Reload keeps
 * the `settings` param, so settings opens once the app is back.
 */
function SettingsLoadFailed() {
  const open = useSearch({ from: "__root__", select: (search) => search.settings !== undefined });
  if (!open) return null;
  return (
    <div
      role="alert"
      className="fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 items-center gap-3 rounded-lg border border-border bg-card px-4 py-2 text-sm shadow-xl"
    >
      Settings didn't load.
      <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
        Reload
      </Button>
    </div>
  );
}

function FontAppearanceSync() {
  const fontFamilySans = useClientSettings((settings) => settings.fontFamilySans);
  const fontFamilyCode = useClientSettings((settings) => settings.fontFamilyCode);
  const fontSizeInterface = useClientSettings((settings) => settings.fontSizeInterface);
  const fontSizeCode = useClientSettings((settings) => settings.fontSizeCode);
  const fontSmoothing = useClientSettings((settings) => settings.fontSmoothing);

  useEffect(() => {
    applyAppearanceFontVariables(document.documentElement, {
      sans: fontFamilySans,
      code: fontFamilyCode,
      sizeInterface: fontSizeInterface,
      sizeCode: fontSizeCode,
      smoothing: fontSmoothing,
    });
  }, [fontFamilyCode, fontFamilySans, fontSizeCode, fontSizeInterface, fontSmoothing]);

  return null;
}

function DocumentTitleSync() {
  const primaryServerVersion =
    useAtomValue(primaryServerConfigAtom)?.environment.serverVersion ?? null;
  const title = resolveServerBackedAppDisplayName({
    baseName: APP_BASE_NAME,
    fallbackDisplayName: APP_DISPLAY_NAME,
    fallbackStageLabel: APP_STAGE_LABEL,
    primaryServerVersion,
  });

  useEffect(() => {
    document.title = title;
  }, [title]);

  return null;
}

function RootRouteErrorView({ error, reset }: ErrorComponentProps) {
  const message = errorMessage(error);
  const details = errorDetails(error);

  return (
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden bg-background px-4 py-10 text-foreground sm:px-6">
      <div className="pointer-events-none absolute inset-0 opacity-80">
        <div className="absolute inset-x-0 top-0 h-44 bg-[radial-gradient(44rem_16rem_at_top,color-mix(in_srgb,var(--color-red-500)_16%,transparent),transparent)]" />
        <div className="absolute inset-0 bg-[linear-gradient(145deg,color-mix(in_srgb,var(--background)_90%,var(--color-black))_0%,var(--background)_55%)]" />
      </div>

      <section className="relative w-full max-w-xl rounded-2xl border border-border/80 bg-card/90 p-6 shadow-2xl shadow-black/20 backdrop-blur-md sm:p-8">
        <p className="text-[11px] font-semibold tracking-[0.18em] text-muted-foreground uppercase">
          {APP_DISPLAY_NAME}
        </p>
        <h1 className="mt-3 text-2xl font-semibold tracking-tight sm:text-3xl">
          Something went wrong.
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{message}</p>

        <div className="mt-5 flex flex-wrap gap-2">
          <Button size="sm" onClick={() => reset()}>
            Try again
          </Button>
          <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
            Reload app
          </Button>
        </div>

        <details className="group mt-5 overflow-hidden rounded-lg border border-border/70 bg-background/55">
          <summary className="cursor-pointer list-none px-3 py-2 text-xs font-medium text-muted-foreground">
            <span className="group-open:hidden">Show error details</span>
            <span className="hidden group-open:inline">Hide error details</span>
          </summary>
          <pre className="max-h-56 overflow-auto border-t border-border/70 bg-background/80 px-3 py-2 text-xs text-foreground/85">
            {details}
          </pre>
        </details>
      </section>
    </div>
  );
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }

  if (typeof error === "string" && error.trim().length > 0) {
    return error;
  }

  return "An unexpected router error occurred.";
}

function errorDetails(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ?? error.message;
  }

  if (typeof error === "string") {
    return error;
  }

  try {
    return JSON.stringify(error, null, 2);
  } catch {
    return "No additional error details are available.";
  }
}

function AuthenticatedTracingBootstrap() {
  useEffect(() => {
    void configureClientTracing();
  }, []);

  return null;
}

function EventRouter() {
  const navigate = useNavigate();
  const pathname = useLocation({ select: (loc) => loc.pathname });
  const primaryEnvironment = usePrimaryEnvironment();
  const openInFileManager = useAtomCommand(shellEnvironment.openInFileManager, {
    reportFailure: false,
  });
  const serverConfig = useAtomValue(primaryServerConfigAtom);
  const serverConfigEvent = useAtomValue(primaryServerConfigEventAtom);
  const serverWelcome = useAtomValue(primaryServerWelcomeAtom);
  const readPathname = useEffectEvent(() => pathname);
  const handledBootstrapThreadIdRef = useRef<string | null>(null);
  const handledConfigEventRef = useRef(serverConfigEvent);
  const [keybindingsToastController] = useState<KeybindingsUpdateToastController>(() =>
    createKeybindingsUpdateToastController({}),
  );

  const handleWelcome = useEffectEvent((payload: ServerLifecycleWelcomePayload | null) => {
    if (!payload) return;

    setActiveEnvironmentId(payload.environment.environmentId);
    void (async () => {
      if (!payload.bootstrapProjectId || !payload.bootstrapThreadId) {
        return;
      }
      if (readPathname() !== "/") {
        return;
      }
      if (handledBootstrapThreadIdRef.current === payload.bootstrapThreadId) {
        return;
      }
      await navigate({
        to: "/$environmentId/$threadId",
        params: {
          environmentId: payload.environment.environmentId,
          threadId: payload.bootstrapThreadId,
        },
        replace: true,
      });
      handledBootstrapThreadIdRef.current = payload.bootstrapThreadId;
    })().catch(() => undefined);
  });

  const handleServerConfigUpdated = useEffectEvent(() => {
    const decision = keybindingsToastController.handle(serverConfigEvent);
    if (!decision) {
      return;
    }

    if (decision._tag === "Success") {
      toastManager.add({
        type: "success",
        title: "Keybindings updated",
        description: "Keybindings configuration reloaded successfully.",
      });
      return;
    }

    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: "Invalid keybindings configuration",
        description: decision.message,
        // Showing the file opens a window on the server's machine, which only a desktop shell shares.
        ...(platform.shell.canOpenPaths
          ? {
              actionVariant: "outline",
              actionProps: {
                children: "Show keybindings.json in Explorer",
                onClick: () => {
                  if (!serverConfig || !primaryEnvironment) {
                    return;
                  }

                  void (async () => {
                    const result = await openInFileManager({
                      environmentId: primaryEnvironment.environmentId,
                      input: {
                        cwd: serverConfig.keybindingsConfigPath,
                        reveal: true,
                      },
                    });
                    if (result._tag === "Success") {
                      return;
                    }
                    const error = squashAtomCommandFailure(result);
                    toastManager.add(
                      stackedThreadToast({
                        type: "error",
                        title: "Unable to show keybindings file",
                        description:
                          error instanceof Error ? error.message : "Unknown error opening file.",
                      }),
                    );
                  })();
                },
              },
            }
          : {}),
      }),
    );
  });

  useEffect(() => {
    if (!serverConfig) {
      return;
    }

    setActiveEnvironmentId(serverConfig.environment.environmentId);
  }, [serverConfig]);

  useEffect(() => {
    handleWelcome(serverWelcome);
  }, [serverWelcome]);

  useEffect(() => {
    if (serverConfigEvent === null || handledConfigEventRef.current === serverConfigEvent) {
      return;
    }
    handledConfigEventRef.current = serverConfigEvent;
    handleServerConfigUpdated();
  }, [serverConfigEvent]);

  return null;
}
