import { describe, expect, it } from "vite-plus/test";

import { isDevProxiedPath } from "./devProxy.ts";

describe("isDevProxiedPath", () => {
  it.each(["/api", "/api/projects", "/ws", "/oauth/callback", "/.well-known/x"])(
    "%s goes to the backend",
    (pathname) => {
      expect(isDevProxiedPath(pathname)).toBe(true);
    },
  );

  it.each(["/", "/apiary", "/wsx", "/app/api", "/oauthx/y", "api"])(
    "%s stays with the web dev server",
    (pathname) => {
      expect(isDevProxiedPath(pathname)).toBe(false);
    },
  );
});
