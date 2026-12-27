import { useEffect, useRef, useState, type ReactNode } from "react";
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy, type RenderTask } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { Button } from "@/components/ui/button";
import { SurfaceState } from "@/components/ui/SurfaceState";
import { WithTooltip } from "@/components/ui/tooltip";
import { ChevronLeft, ChevronRight, ZoomIn, ZoomOut } from "@/icons";

GlobalWorkerOptions.workerSrc = workerUrl;

/** Why it cannot be shown, without the reader library's own error names. */
function reason(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  if (name === "InvalidPDFException") return "The file is damaged, or is not a PDF.";
  return error instanceof Error ? error.message : String(error);
}

/** Rasterize one page at a time. Never embed a PDF document or execute its
 * actions, JavaScript, attachments or links in the application origin. */
export default function PdfSurface({ data, name }: { data: string; name: string }) {
  const [document, setDocument] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [zoom, setZoom] = useState<number | null>(null);
  const [width, setWidth] = useState(0);
  const [rendering, setRendering] = useState(true);
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const renderedScale = useRef(1);
  useEffect(() => {
    setDocument(null); setError(null); setPage(1); setZoom(null);
    let disposed = false;
    let task: ReturnType<typeof getDocument> | undefined;
    try {
      const assets = new URL(`${import.meta.env.BASE_URL}pdfjs/`, window.location.href).href;
      task = getDocument({
        data: Uint8Array.from(atob(data), (c) => c.charCodeAt(0)),
        cMapUrl: `${assets}cmaps/`, standardFontDataUrl: `${assets}standard_fonts/`,
        wasmUrl: `${assets}wasm/`, iccUrl: `${assets}iccs/`,
        maxImageSize: 32_000_000, canvasMaxAreaInBytes: 32_000_000,
      });
      task.onPassword = () => { if (!disposed) setError("It is locked with a password. Open it in another app to read it."); void task?.destroy().catch(() => {}); };
      void task.promise.then((doc) => { if (!disposed) setDocument(doc); }).catch((e) => { if (!disposed) setError(reason(e)); });
    } catch (e) { setError(reason(e)); }
    return () => { disposed = true; void task?.destroy().catch(() => {}); };
  }, [data]);
  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    setWidth(element.clientWidth);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!document || !canvas.current || !width) return;
    let cancelled = false;
    let render: RenderTask | undefined;
    setRendering(true);
    void document.getPage(page).then(async (pdfPage) => {
      if (cancelled || !canvas.current) return;
      const natural = pdfPage.getViewport({ scale: 1 });
      const scale = zoom ?? Math.max(0.05, Math.min(4, (width - 32) / natural.width));
      renderedScale.current = scale;
      const viewport = pdfPage.getViewport({ scale });
      // Bound raster memory even for enormous page dimensions and high zoom.
      const ratio = Math.min(window.devicePixelRatio || 1, Math.sqrt(8_000_000 / (viewport.width * viewport.height)), 8192 / Math.max(viewport.width, viewport.height));
      const element = canvas.current;
      element.width = Math.max(1, Math.floor(viewport.width * ratio));
      element.height = Math.max(1, Math.floor(viewport.height * ratio));
      element.style.width = `${viewport.width}px`;
      element.style.height = `${viewport.height}px`;
      render = pdfPage.render({ canvas: element, viewport, transform: [ratio, 0, 0, ratio, 0, 0] });
      await render.promise;
      if (!cancelled) setRendering(false);
    }).catch((e) => { if (!cancelled) setError(reason(e)); });
    return () => { cancelled = true; render?.cancel(); };
  }, [document, page, zoom, width]);
  if (error) return <div className="flex min-h-0 flex-1 items-center justify-center">
    <SurfaceState status="error" title={`${name} can’t be shown`} description={error} />
  </div>;
  const pages = document?.numPages ?? 0;
  const step = (label: string, off: boolean, go: () => void, icon: ReactNode) => <WithTooltip label={label}>
    <Button size="icon-xs" variant="ghost" aria-label={label} disabled={off} onClick={go}>{icon}</Button>
  </WithTooltip>;
  return <>
    <div className="flex min-h-9 shrink-0 flex-wrap items-center gap-1 border-b border-hairline px-2 py-1 text-xs text-muted-foreground">
      {pages > 1 && <>
        {step("Previous page", page <= 1, () => setPage((p) => p - 1), <ChevronLeft />)}
        <span className="tabular-nums">Page {page} of {pages}</span>
        {step("Next page", page >= pages, () => setPage((p) => p + 1), <ChevronRight />)}
      </>}
      <div className="ml-auto flex items-center gap-1">
        {step("Zoom out", !document, () => setZoom((z) => Math.max(0.05, (z ?? renderedScale.current) / 1.25)), <ZoomOut />)}
        {step("Zoom in", !document, () => setZoom((z) => Math.min(4, (z ?? renderedScale.current) * 1.25)), <ZoomIn />)}
        <Button size="xs" variant={zoom === null ? "secondary" : "ghost"} aria-pressed={zoom === null} disabled={!document} onClick={() => setZoom(null)}>Fit width</Button>
        <Button size="xs" variant={zoom === null ? "ghost" : "secondary"} aria-pressed={zoom === 1} disabled={!document} title="Actual size" onClick={() => setZoom(1)}>{zoom === null ? "100%" : `${Math.round(zoom * 100)}%`}</Button>
      </div>
    </div>
    <div ref={host} className="min-h-0 flex-1 overflow-auto p-4" aria-busy={rendering}>
      {!document && <SurfaceState status="loading" title="" description={`Opening ${name}…`} />}
      <canvas ref={canvas} role="img" aria-label={`${name}, page ${page}`} className="mx-auto block rounded-sm bg-white ring-1 ring-hairline-strong" style={{ visibility: rendering ? "hidden" : "visible" }} />
    </div>
  </>;
}
