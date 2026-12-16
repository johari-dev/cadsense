import { describe, expect, it } from "vite-plus/test";

import {
  resolveInitialThreadSidebarWidth,
  resolveThreadSidebarMaximumWidth,
  THREAD_MAIN_CONTENT_MIN_WIDTH,
  THREAD_SIDEBAR_DEFAULT_WIDTH,
  THREAD_SIDEBAR_MIN_WIDTH,
} from "./threadSidebarWidth";

describe("resolveThreadSidebarMaximumWidth", () => {
  it("leaves the main content its minimum width", () => {
    expect(resolveThreadSidebarMaximumWidth(1440)).toBe(1440 - THREAD_MAIN_CONTENT_MIN_WIDTH);
    expect(resolveThreadSidebarMaximumWidth(1440.9)).toBe(1440 - THREAD_MAIN_CONTENT_MIN_WIDTH);
  });

  it("never drops below the sidebar's own minimum on a narrow window", () => {
    expect(resolveThreadSidebarMaximumWidth(THREAD_MAIN_CONTENT_MIN_WIDTH)).toBe(
      THREAD_SIDEBAR_MIN_WIDTH,
    );
    expect(resolveThreadSidebarMaximumWidth(0)).toBe(THREAD_SIDEBAR_MIN_WIDTH);
  });
});

describe("resolveInitialThreadSidebarWidth", () => {
  it("uses the default width when nothing is stored", () => {
    expect(resolveInitialThreadSidebarWidth(null, 1440)).toBe(THREAD_SIDEBAR_DEFAULT_WIDTH);
  });

  it("keeps a stored width that fits", () => {
    expect(resolveInitialThreadSidebarWidth(300, 1440)).toBe(300);
  });

  it("raises a stored width below the minimum", () => {
    expect(resolveInitialThreadSidebarWidth(40, 1440)).toBe(THREAD_SIDEBAR_MIN_WIDTH);
    expect(resolveInitialThreadSidebarWidth(-5, 1440)).toBe(THREAD_SIDEBAR_MIN_WIDTH);
  });

  it("caps a stored width from a wider window to what this window allows", () => {
    expect(resolveInitialThreadSidebarWidth(700, 1000)).toBe(1000 - THREAD_MAIN_CONTENT_MIN_WIDTH);
  });

  it("caps the default too, down to the minimum on a narrow window", () => {
    expect(resolveInitialThreadSidebarWidth(null, 700)).toBe(THREAD_SIDEBAR_MIN_WIDTH);
  });
});
