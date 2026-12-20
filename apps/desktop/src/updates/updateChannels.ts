import type { DesktopUpdateChannel } from "@cadsense/contracts";

const NIGHTLY_VERSION_PATTERN = /-nightly\.\d{8}\.\d+$/;

export function isNightlyDesktopVersion(version: string): boolean {
  return NIGHTLY_VERSION_PATTERN.test(version);
}

export function resolveDefaultDesktopUpdateChannel(appVersion: string): DesktopUpdateChannel {
  return isNightlyDesktopVersion(appVersion) ? "nightly" : "latest";
}

/** Whether `channel` takes `version`: stable takes only stable builds, nightly takes both. */
export function desktopUpdateChannelAccepts(
  channel: DesktopUpdateChannel,
  version: string,
): boolean {
  return channel === "nightly" || !isNightlyDesktopVersion(version);
}
