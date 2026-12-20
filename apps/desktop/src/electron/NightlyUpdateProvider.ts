import type { DesktopUpdateChannel } from "@cadsense/contracts";
import type { AppUpdater, ResolvedUpdateFileInfo } from "electron-updater";
import { GitHubProvider } from "electron-updater/out/providers/GitHubProvider.js";
import { Provider, type ProviderRuntimeOptions } from "electron-updater/out/providers/Provider.js";

import type { ElectronUpdaterFeedUrl } from "./ElectronUpdater.ts";

export interface GitHubFeedOptions {
  readonly owner: string;
  readonly repo: string;
  readonly host?: string;
  readonly protocol?: "https" | "http";
}

type CustomFeedOptions = Extract<ElectronUpdaterFeedUrl, { readonly provider: "custom" }>;
type GitHubProviderOptions = ConstructorParameters<typeof GitHubProvider>[0];
type GitHubUpdateInfo = Awaited<ReturnType<GitHubProvider["getLatestVersion"]>>;
type RequestHeaders = Parameters<GitHubProvider["setRequestHeaders"]>[0];

const STABLE_VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
const VERSION_CORE = /^(\d+)\.(\d+)\.(\d+)/;

/**
 * Whether `stable` (like `0.1.0`) is newer than `nightly` (like `0.1.1-nightly.20261223.21`) by
 * semver: the higher core wins, and on an equal core the release beats the prerelease.
 */
function isStableNewerThanNightly(stable: string, nightly: string): boolean {
  const stableCore = STABLE_VERSION.exec(stable);
  const nightlyCore = VERSION_CORE.exec(nightly);
  if (!stableCore || !nightlyCore) return false;
  for (let part = 1; part <= 3; part += 1) {
    const difference = Number(stableCore[part]) - Number(nightlyCore[part]);
    if (difference !== 0) return difference > 0;
  }
  return true;
}

/**
 * The nightly channel's feed: the newer of the latest nightly and the latest stable release.
 *
 * electron-updater's GitHub provider only offers a custom channel its own tags, so it would never
 * offer a nightly build a stable release. This runs that provider twice, once as the nightly
 * channel and once as the stable channel, and keeps the higher version. The stable lookup is
 * optional: before the first stable release it fails, and any failure there falls back to the
 * nightly. A failed nightly lookup fails the check, because the nightly channel allows downgrades
 * and an older stable must never stand in for it.
 */
export class NightlyUpdateProvider extends Provider<GitHubUpdateInfo> {
  private readonly nightly: GitHubProvider;
  private readonly stable: GitHubProvider;

  constructor(
    options: CustomFeedOptions,
    updater: AppUpdater,
    runtimeOptions: ProviderRuntimeOptions,
  ) {
    // GitHub serves release assets from storage that rejects multi-range requests, which is why
    // electron-updater's own GitHub provider turns them off too.
    super({ ...runtimeOptions, isUseMultipleRangeRequest: false });
    const github = toGitHubProviderOptions(options);
    this.nightly = new GitHubProvider(github, updater, runtimeOptions);
    // The same updater, read as the stable channel: no prereleases, `latest` channel files.
    const stableUpdater = new Proxy(updater, {
      get: (target, key, receiver) => {
        if (key === "allowPrerelease") return false;
        if (key === "channel") return "latest";
        return Reflect.get(target, key, receiver);
      },
    });
    this.stable = new GitHubProvider(github, stableUpdater, runtimeOptions);
  }

  async getLatestVersion(): Promise<GitHubUpdateInfo> {
    const [nightly, stable] = await Promise.all([
      this.nightly.getLatestVersion(),
      this.stable.getLatestVersion().catch(() => null),
    ]);
    return stable !== null && isStableNewerThanNightly(stable.version, nightly.version)
      ? stable
      : nightly;
  }

  // electron-updater sets its headers (user agent, staging id) on the provider it holds, and the
  // two inner providers are the ones that send requests.
  override setRequestHeaders(value: RequestHeaders): void {
    super.setRequestHeaders(value);
    this.nightly.setRequestHeaders(value);
    this.stable.setRequestHeaders(value);
  }

  // Both providers build download URLs from the release tag in `updateInfo`.
  resolveFiles(updateInfo: GitHubUpdateInfo): Array<ResolvedUpdateFileInfo> {
    return this.nightly.resolveFiles(updateInfo);
  }
}

function toGitHubProviderOptions(options: CustomFeedOptions): GitHubProviderOptions {
  const { owner, repo, host, protocol } = options;
  if (typeof owner !== "string" || typeof repo !== "string") {
    throw new Error("The nightly update feed needs a GitHub owner and repo.");
  }
  return {
    provider: "github",
    owner,
    repo,
    ...(typeof host === "string" ? { host } : {}),
    ...(protocol === "http" || protocol === "https" ? { protocol } : {}),
  };
}

/**
 * The GitHub update feed for `channel`. The stable channel uses electron-updater's GitHub provider
 * as it is. The nightly channel uses `NightlyUpdateProvider`, so a stable release newer than the
 * latest nightly also reaches nightly builds.
 */
export function updateFeedForChannel(
  github: GitHubFeedOptions,
  channel: DesktopUpdateChannel,
): ElectronUpdaterFeedUrl {
  return channel === "nightly"
    ? { ...github, provider: "custom", updateProvider: NightlyUpdateProvider }
    : { ...github, provider: "github" };
}
