// Transitional names for the platform module. Import `platform` from "./platform" instead.
import { platform, type Platform } from "./platform";

export function readLocalApi(): Platform | undefined {
  return typeof window === "undefined" ? undefined : platform;
}

export function ensureLocalApi(): Platform {
  return platform;
}
