import type {
  EnvironmentId,
  ProviderInstanceId,
  ProviderSignInPrompt,
  ServerProviderSetupInput,
} from "@cadsense/contracts";
import { useEffect, useState } from "react";
import { isLoopbackHostname } from "../environments/primary";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { ArrowSquareOutIcon, CheckIcon, CopyIcon } from "@cadsense/ui/icons";
import { randomUUID } from "../lib/utils";
import { platform } from "../platform";
import { usePrimaryEnvironmentId } from "../state/environments";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { Button } from "@cadsense/ui/button";
import { Input } from "@cadsense/ui/input";

// Keep only an opaque attempt key across reloads. Neither a link nor a code goes into storage.
const pending = new Map<string, NonNullable<ServerProviderSetupInput["signIn"]>>();
function storageKey(environmentId: EnvironmentId, instanceId: ProviderInstanceId) {
  return `cadsense:sign-in:${environmentId}:${instanceId}`;
}

function readAttempt(name: string) {
  try {
    return pending.get(name)?.key ?? sessionStorage.getItem(name);
  } catch {
    return null;
  }
}

export function useProviderSetup(environmentId: EnvironmentId) {
  const primary = usePrimaryEnvironmentId();
  const run = useAtomCommand(serverEnvironment.runProviderSetup, { reportFailure: false });
  return (input: ServerProviderSetupInput) => {
    if (input.action !== "signIn") return run({ environmentId, input });
    // A desktop's secondary WSL backend and a web app on another host cannot rely
    // on the browser reaching a callback on the server's loopback interface.
    const local =
      environmentId === primary &&
      (platform.kind === "desktop" || isLoopbackHostname(window.location.hostname));
    const name = storageKey(environmentId, input.instanceId);
    const key = randomUUID();
    const signIn = { local, key };
    pending.set(name, signIn);
    try {
      sessionStorage.setItem(name, key);
    } catch {
      // Storage can be disabled. The current window still has its key.
    }
    return run({ environmentId, input: { ...input, signIn } });
  };
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [failed, setFailed] = useState(false);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: () => setFailed(true),
    onCopy: () => setFailed(false),
  });
  return (
    <Button variant="ghost" size="sm" onClick={() => copyToClipboard(value)}>
      {isCopied ? <CheckIcon /> : <CopyIcon />}
      {isCopied ? "Copied" : failed ? "Copy failed" : label}
    </Button>
  );
}

export function ProviderSignIn({
  environmentId,
  instanceId,
  account,
  ready,
  onRestart,
  onCancelled,
}: {
  environmentId: EnvironmentId;
  instanceId: ProviderInstanceId;
  account: "Claude" | "ChatGPT";
  ready: boolean;
  onRestart: () => void;
  /** Runs once the server has stopped the sign-in the user cancelled. */
  onCancelled?: () => void;
}) {
  const interact = useAtomCommand(serverEnvironment.providerSignIn, { reportFailure: false });
  const [prompt, setPrompt] = useState<ProviderSignInPrompt | null>();
  const [error, setError] = useState<string>();
  // The browser refused to open the sign-in page on its own (a popup blocker).
  const [autoOpenBlocked, setAutoOpenBlocked] = useState(false);
  const [code, setCode] = useState("");
  const [sending, setSending] = useState(false);
  const name = storageKey(environmentId, instanceId);
  const [key] = useState(() => readAttempt(name));

  useEffect(() => {
    if (!ready || !key) return;
    let current = true;
    void interact({ environmentId, input: { instanceId, key, action: "read" } }).then((result) => {
      if (!current) return;
      const next = result._tag === "Success" ? result.value : null;
      setPrompt(next);
      // Claude's helper captured the browser launch. Codex already opened its own. A browser tab
      // may block this open, as it was not a click: then the button and the link below are the
      // way in.
      const attempt = pending.get(name);
      if (
        attempt?.local &&
        attempt.key === key &&
        next?.kind === "browser" &&
        account === "Claude"
      ) {
        pending.delete(name);
        void platform.shell.openExternal(next.url).catch(() => setAutoOpenBlocked(true));
      }
    });
    return () => {
      current = false;
    };
  }, [ready, key, interact, instanceId, environmentId, account, name]);

  if (!key || prompt === null) {
    return (
      <div className="space-y-2">
        <p>Finish sign-in in the original window or start again here.</p>
        <Button size="sm" variant="outline" onClick={onRestart}>
          Restart sign-in
        </Button>
      </div>
    );
  }
  if (!prompt) return <p role="status">Preparing {account} sign-in…</p>;

  const respond = async (action: "cancel" | { code: string }) => {
    setSending(true);
    setError(undefined);
    const result = await interact({ environmentId, input: { instanceId, key, action } });
    setSending(false);
    if (result._tag === "Failure") {
      setError(
        action === "cancel"
          ? "Could not cancel sign-in. Try again."
          : "Could not send the code. Check it and try again.",
      );
    } else if (action !== "cancel") {
      setCode("");
      setPrompt(result.value);
    } else {
      onCancelled?.();
    }
  };
  const cancel = (
    <Button
      size="sm"
      variant="ghost-muted"
      disabled={sending}
      onClick={() => void respond("cancel")}
    >
      Cancel
    </Button>
  );
  if (prompt.kind === "verifying")
    return (
      <div className="flex flex-wrap items-center gap-2" role="status">
        {error ?? "Checking your Claude account…"}
        {cancel}
      </div>
    );
  const browser = prompt.kind === "browser";
  // Where the page already opened itself, the button is a retry. A browser tab always offers the
  // link too: it can't tell whether its own open reached the user.
  const openedAutomatically = browser && !autoOpenBlocked;
  const showLink =
    !openedAutomatically || error !== undefined || platform.shell.openExternalNeedsUserGesture;
  return (
    <div className="max-w-sm text-sm">
      <p>
        Sign in to {account}
        {browser ? " in your browser" : ""}
      </p>
      <p className="mt-1 text-xs text-muted-foreground">
        {browser
          ? "Once you sign in, Cadsense will continue automatically."
          : prompt.kind === "pasteCode"
            ? "After you sign in, copy the code from Claude and paste it here."
            : "Enter this code on the ChatGPT sign-in page. Cadsense will check for approval."}
      </p>
      {prompt.kind === "deviceCode" ? (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background px-3 py-1.5">
          <code className="select-all break-all font-mono tracking-wider">{prompt.code}</code>
          <CopyButton value={prompt.code} label="Copy code" />
        </div>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant={openedAutomatically ? "outline" : "default"}
          onClick={() => {
            void platform.shell
              .openExternal(prompt.url)
              .catch(() => setError("Could not open the page. Copy the link into your browser."));
          }}
        >
          <ArrowSquareOutIcon className="size-3.5" aria-hidden />
          {browser ? "Open sign-in page" : `Open ${account}`}
        </Button>
        {showLink ? <CopyButton value={prompt.url} label="Copy link" /> : null}
        {cancel}
      </div>
      {prompt.kind === "pasteCode" ? (
        <form
          className="mt-3 flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!sending && code.trim()) void respond({ code: code.trim() });
          }}
        >
          <Input
            type="password"
            autoComplete="one-time-code"
            aria-label="Code from Claude"
            placeholder="Paste code from Claude"
            className="min-w-0 flex-1"
            value={code}
            onChange={(event) => setCode(event.target.value)}
          />
          <Button size="sm" type="submit" disabled={sending || !code.trim()}>
            Verify
          </Button>
        </form>
      ) : null}
      {error ? (
        <p role="alert" className="mt-2 text-xs text-destructive-foreground">
          {error}
        </p>
      ) : null}
    </div>
  );
}
