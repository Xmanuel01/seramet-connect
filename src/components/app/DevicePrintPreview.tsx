import { useEffect, useRef, useState } from "react";
import { useHubExecution } from "@/hooks/use-hub-execution";
import { isHubMode } from "@/lib/hybrid-hub-client";
import { emulateEscPos } from "../../../printing-core/escpos-preview.mjs";
import {
  SerametLocalPrintBridge,
  type DevicePreview,
  type PrintJob,
} from "@/lib/seramet-print-service";

/**
 * What this document will say. While the branch sells through its own PC that PC prints it, and
 * the cloud, which draws the exact proof, may not have the sale or be reachable: show the text.
 */
export function DevicePrintPreview(props: {
  job: PrintJob;
  endpoint: string;
  refreshKey?: unknown;
}) {
  const { execution } = useHubExecution();
  if (!execution || !isHubMode(execution.mode)) return <DeviceProof {...props} />;
  return (
    <pre
      data-testid="document-preview"
      aria-label="Print preview"
      className="mx-auto w-fit max-w-full overflow-x-auto border border-neutral-300 bg-white p-3 font-mono text-[11px] leading-tight text-black"
    >
      {props.job.content}
    </pre>
  );
}

/** A read-only device proof: same encoder bytes as the authorized print path. */
function DeviceProof({
  job,
  endpoint,
  refreshKey,
}: {
  job: PrintJob;
  endpoint: string;
  refreshKey?: unknown;
}) {
  const [preview, setPreview] = useState<DevicePreview>();
  const [error, setError] = useState("");
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    setPreview(undefined);
    setError("");
    void SerametLocalPrintBridge.previewDeviceDocument(job, endpoint, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setPreview(result);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setError(cause instanceof Error ? cause.message : "Couldn't load the printer preview.");
      });
    return () => controller.abort();
  }, [job, endpoint, refreshKey]);
  useEffect(() => {
    if (!preview || !canvas.current) return;
    try {
      const bytes = Uint8Array.from(atob(preview.bytes), (char) => char.charCodeAt(0));
      const image = emulateEscPos(bytes, { widthDots: preview.widthDots, maxHeightDots: 32768 });
      const element = canvas.current;
      const context = element.getContext("2d");
      if (!context) throw new Error("Preview canvas unavailable");
      element.width = image.widthDots;
      element.height = Math.max(1, image.heightDots);
      const pixels = context.createImageData(element.width, element.height);
      pixels.data.fill(255);
      for (let y = 0; y < image.rows.length; y++) {
        const row = image.rows[y];
        if (!row) continue;
        for (let x = 0; x < row.length; x++) {
          if (!row[x]) continue;
          const i = (y * element.width + x) * 4;
          pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = 0;
        }
      }
      context.putImageData(pixels, 0, 0);
    } catch {
      setError("This print is too large or could not be rendered on screen.");
    }
  }, [preview]);
  if (error)
    return (
      <p role="alert" className="p-3 text-sm text-warning">
        {error}
      </p>
    );
  if (!preview)
    return (
      <p role="status" className="p-3 text-sm text-muted-foreground">
        Preparing printer preview…
      </p>
    );
  return (
    <div className="min-w-0 w-full" data-testid="document-preview">
      <canvas
        ref={canvas}
        className="mx-auto block h-auto w-full max-w-[400px] border border-neutral-300 bg-white"
        aria-label="Print preview"
      />
      <p className="mt-2 text-center text-[11px] text-muted-foreground">
        {preview.printerName} / {preview.paper} / {preview.mode}
        {preview.columns ? ` / ${preview.columns} columns` : ""}
      </p>
      {preview.mode === "Text" && (
        <p className="text-center text-[11px] text-muted-foreground">
          Printer font is simulated; margins, line breaks, heading sizes and logo follow the print
          commands.
        </p>
      )}
      {preview.notes.map((note) => (
        <p key={note} className="mt-1 text-center text-xs text-warning">
          {note}
        </p>
      ))}
    </div>
  );
}
