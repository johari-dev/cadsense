import { describe, expect, it } from "vite-plus/test";

import { projectRemovalConfirmation, threadDeleteConfirmation } from "./confirmations";

describe("projectRemovalConfirmation", () => {
  const project = { title: "Gearbox", location: "/home/me/gearbox", threadCount: 0 };

  it("only promises to keep files when the project has no threads", () => {
    const request = projectRemovalConfirmation(project);
    expect(request.title).toBe("Remove Gearbox");
    expect(request.location).toBe("/home/me/gearbox");
    expect(request.rows).toEqual([
      { label: "Files on disk", status: { label: "Kept", tone: "neutral" } },
    ]);
    expect(request).not.toHaveProperty("description");
  });

  it("lists the threads removal deletes, before the kept files", () => {
    expect(
      projectRemovalConfirmation({ ...project, threadCount: 1 }).rows?.map((row) => row.label),
    ).toEqual(["1 thread", "Files on disk"]);
    const [threads] = projectRemovalConfirmation({ ...project, threadCount: 12 }).rows ?? [];
    expect(threads).toMatchObject({
      label: "12 threads",
      status: { label: "Deleted", tone: "destructive" },
    });
  });

  it("names the device only when it has a label", () => {
    expect(
      projectRemovalConfirmation({ ...project, environmentLabel: "Studio Mac" }),
    ).toMatchObject({ description: "On Studio Mac." });
    for (const environmentLabel of [null, undefined, ""]) {
      expect(projectRemovalConfirmation({ ...project, environmentLabel })).not.toHaveProperty(
        "description",
      );
    }
  });
});

describe("threadDeleteConfirmation", () => {
  it("names a single thread by its title", () => {
    expect(threadDeleteConfirmation({ title: "Motor mount review" })).toMatchObject({
      title: 'Delete "Motor mount review"?',
      description: "Its history can't be recovered.",
      confirmLabel: "Delete thread",
      variant: "destructive",
    });
  });

  it("counts several threads in the plural", () => {
    expect(threadDeleteConfirmation({ count: 3 })).toMatchObject({
      title: "Delete 3 threads?",
      description: "Their history can't be recovered.",
      confirmLabel: "Delete threads",
    });
  });

  it("uses the singular for a count of one", () => {
    expect(threadDeleteConfirmation({ count: 1 })).toMatchObject({
      title: "Delete 1 thread?",
      description: "Its history can't be recovered.",
      confirmLabel: "Delete thread",
    });
  });
});
