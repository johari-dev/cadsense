/**
 * PROTOTYPE. The words of the cards `desktop.html` shows when the handshake says which side to
 * update (`negotiate` in `protocol.ts`). They name the versions the handshake knows, and leave out
 * one it does not: a host from before the handshake says no desktop version.
 *
 *   const { title, line, getDesktop } = updateCard(failure);
 *
 * `getDesktop` says whether the card offers the desktop's download page.
 */
import type { Verdict } from "./protocol.ts";

/** The background's answer for a side to update, as far as the card reads it. */
type UpdateFailure =
  | ({ readonly reason: "desktop_too_old" } & Omit<
      Extract<Verdict, { kind: "update-desktop" }>,
      "kind"
    >)
  | ({ readonly reason: "extension_too_old" } & Omit<
      Extract<Verdict, { kind: "update-extension" }>,
      "kind"
    >);

export function updateCard(failure: UpdateFailure): {
  readonly title: string;
  readonly line: string;
  readonly getDesktop: boolean;
} {
  if (failure.reason === "desktop_too_old")
    return {
      title: "Cadsense desktop needs an update",
      line: [
        failure.needs === null
          ? "This extension needs a newer Cadsense desktop."
          : `This extension needs Cadsense desktop ${failure.needs} or later.`,
        ...(failure.found === null ? [] : [`This computer has ${failure.found}.`]),
        "Update it, then try again.",
      ].join(" "),
      getDesktop: true,
    };
  const desktop =
    failure.desktop === null ? "Cadsense desktop" : `Cadsense desktop ${failure.desktop}`;
  return {
    title: "The Cadsense extension needs an update",
    line: [
      failure.needs === null
        ? `${desktop} needs a newer extension.`
        : `${desktop} needs extension ${failure.needs} or later.`,
      ...(failure.found === null ? [] : [`This browser has ${failure.found}.`]),
      "Update it on your browser's extensions page, then try again.",
    ].join(" "),
    getDesktop: false,
  };
}
