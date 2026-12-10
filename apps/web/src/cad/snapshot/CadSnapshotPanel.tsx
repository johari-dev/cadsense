import { type RefObject, useEffect, useRef, useState } from "react";
import { cn } from "~/lib/utils";
import { Button } from "../../components/ui/button";
import type { CadSceneRenderer } from "../CadSceneRenderer";
import type { CadSnapshotJob } from "./cadSnapshotRender";

/**
 * Output sizes. Both are 16:9 for slides and video; the camera widens or heightens the viewer's
 * frame to fit, so nothing the viewer showed is cut off.
 */
const SIZES = [
  { label: "1920×1080", width: 1920, height: 1080 },
  { label: "4K", width: 3840, height: 2160 },
] as const;
/** Samples per pixel at which a snapshot is final. 64 already looks close; 512 is clean. */
const SAMPLES = 512;

type Status =
  | { readonly kind: "starting" }
  | { readonly kind: "rendering"; readonly samples: number }
  | { readonly kind: "done"; readonly samples: number; readonly stopped: boolean }
  | { readonly kind: "failed"; readonly message: string };

/**
 * The Snapshot popover above the CAD toolbar. Opening it path traces what the viewer shows right
 * now with Studio lighting; the preview is the output itself, refining in place. Retake renders
 * the viewer's current view again. Closing it frees the GPU.
 */
export function CadSnapshotPanel({ renderer }: { renderer: RefObject<CadSceneRenderer | null> }) {
  const [size, setSize] = useState<(typeof SIZES)[number]>(SIZES[0]);
  const [take, setTake] = useState(0);
  const [status, setStatus] = useState<Status>({ kind: "starting" });
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  const preview = useRef<HTMLDivElement>(null);
  const job = useRef<CadSnapshotJob | null>(null);

  useEffect(() => {
    const host = preview.current;
    const source = renderer.current?.snapshotSource() ?? null;
    if (!host) return;
    if (!source) {
      setStatus({
        kind: "failed",
        message: "The model is still loading. Try again once it shows.",
      });
      return;
    }
    setStatus({ kind: "starting" });
    setCopied(null);
    const canvas = document.createElement("canvas");
    canvas.className = "block h-full w-full";
    host.replaceChildren(canvas);
    let cancelled = false;
    let started: CadSnapshotJob | null = null;
    void import("./cadSnapshotRender")
      .then(({ startCadSnapshot }) =>
        startCadSnapshot({
          source,
          canvas,
          width: size.width,
          height: size.height,
          samples: SAMPLES,
          onSamples: (samples) => {
            if (!cancelled) setStatus({ kind: "rendering", samples });
          },
          onLost: () => {
            if (!cancelled)
              setStatus({
                kind: "failed",
                message: "The GPU stopped this snapshot. Try Retake, or the smaller size.",
              });
          },
        }),
      )
      .then((next) => {
        started = next;
        if (cancelled) return next.dispose();
        job.current = next;
        void next.done.then(() => {
          if (cancelled) return;
          setStatus((current) =>
            current.kind === "failed"
              ? current
              : {
                  kind: "done",
                  samples: current.kind === "rendering" ? current.samples : SAMPLES,
                  stopped: current.kind === "rendering" && current.samples < SAMPLES,
                },
          );
        });
      })
      .catch((error: unknown) => {
        if (!cancelled)
          setStatus({
            kind: "failed",
            message: error instanceof Error ? error.message : "The snapshot could not render.",
          });
      });
    return () => {
      cancelled = true;
      started?.dispose();
      job.current = null;
    };
  }, [renderer, size, take]);

  const png = () => job.current?.toPng() ?? Promise.reject(new Error("No snapshot yet."));
  const ready = status.kind === "rendering" || status.kind === "done";
  const label =
    status.kind === "starting"
      ? "Preparing the scene…"
      : status.kind === "rendering"
        ? `${Math.floor(status.samples)} / ${SAMPLES} samples`
        : status.kind === "done"
          ? status.stopped
            ? `Stopped at ${Math.floor(status.samples)} samples`
            : `Done · ${SAMPLES} samples`
          : status.message;

  return (
    <div
      role="dialog"
      aria-label="Snapshot"
      className="absolute bottom-full left-1/2 mb-2 flex w-[22rem] max-w-[calc(100vw-2rem)] -translate-x-1/2 flex-col gap-3 rounded-lg border bg-popover p-3 text-[13px] text-popover-foreground shadow-lg"
    >
      <div className="flex flex-col gap-1">
        <p className="font-medium">Snapshot</p>
        <p className="text-xs text-muted-foreground">
          This view with studio lighting and finishes from the part materials.
        </p>
      </div>
      <div
        ref={preview}
        data-testid="cad-snapshot-preview"
        className="w-full overflow-hidden rounded-md bg-muted"
        style={{ aspectRatio: `${size.width} / ${size.height}` }}
      />
      <div className="flex items-center justify-between gap-2 text-xs">
        <span
          role="status"
          data-state={status.kind}
          className={cn(
            "tabular-nums",
            status.kind === "failed" ? "text-destructive-foreground" : "text-muted-foreground",
          )}
        >
          {label}
        </span>
        <span className="text-muted-foreground tabular-nums">{`${size.width}×${size.height}`}</span>
      </div>
      <div className="flex items-center justify-between gap-2">
        <div role="group" aria-label="Snapshot size" className="flex gap-1">
          {SIZES.map((option) => (
            <Button
              key={option.label}
              size="xs"
              variant={option === size ? "default" : "outline"}
              aria-pressed={option === size}
              onClick={() => setSize(option)}
            >
              {option.label}
            </Button>
          ))}
        </div>
        {status.kind === "rendering" ? (
          <Button size="xs" variant="outline" onClick={() => job.current?.stop()}>
            Stop
          </Button>
        ) : (
          <Button size="xs" variant="outline" onClick={() => setTake(take + 1)}>
            Retake
          </Button>
        )}
      </div>
      <div className="flex justify-end gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={!ready}
          onClick={() =>
            void png()
              .then((blob) => navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]))
              .then(
                () => setCopied("copied"),
                () => setCopied("failed"),
              )
          }
        >
          {copied === "copied" ? "Copied" : copied === "failed" ? "Copy failed" : "Copy"}
        </Button>
        <Button
          size="sm"
          disabled={!ready}
          onClick={() =>
            void png().then((blob) => {
              const url = URL.createObjectURL(blob);
              const anchor = document.createElement("a");
              anchor.href = url;
              anchor.download = "cadsense-snapshot.png";
              anchor.click();
              window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
            })
          }
        >
          Save PNG
        </Button>
      </div>
    </div>
  );
}
