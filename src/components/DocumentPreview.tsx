import React, { useEffect, useRef } from "react";
import { getDocument, GlobalWorkerOptions, type RenderTask } from "pdfjs-dist/legacy/build/pdf";
import pdfWorker from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import { Loader2 } from "lucide-react";
import { useTranslation } from "@/lib/i18n";
import { getOptimalLayout } from "@/lib/utils";

GlobalWorkerOptions.workerSrc = pdfWorker;

const A4_PREVIEW_SIZE = { pageWidth: 595, pageHeight: 842 };

/* eslint-disable react-refresh/only-export-components */
export interface PageDimensions {
  pageWidth: number;
  pageHeight: number;
}

interface RenderedPreview {
  totalPages: number;
  images: string[];
  pageDimensions: PageDimensions[];
}

export const renderPdfToImages = async (
  blob: Blob,
  options?: {
    scale?: number;
    signal?: AbortSignal;
    onProgress?: (preview: RenderedPreview) => void;
    beforePage?: (page: number) => Promise<void>;
  },
): Promise<RenderedPreview> => {
  const data = await blob.arrayBuffer();
  const signal = options?.signal;
  signal?.throwIfAborted();
  const task = getDocument({ data });
  let render: RenderTask | undefined;
  const abort = () => {
    render?.cancel();
    void task.destroy().catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });

  try {
    const doc = await task.promise;
    const totalPages = doc.numPages;
    const images: string[] = [];
    const pageDimensions: PageDimensions[] = [];

    for (let pageNum = 1; pageNum <= totalPages; pageNum += 1) {
      await options?.beforePage?.(pageNum);
      signal?.throwIfAborted();
      const page = await doc.getPage(pageNum);
      signal?.throwIfAborted();
      const viewport = page.getViewport({ scale: options?.scale ?? 1.2 });
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Could not initialize PDF preview canvas");

      canvas.width = viewport.width;
      canvas.height = viewport.height;
      render = page.render({ canvas, canvasContext: context, viewport });
      await render.promise;
      render = undefined;
      signal?.throwIfAborted();
      images.push(canvas.toDataURL("image/png"));
      pageDimensions.push({
        pageWidth: viewport.width / viewport.scale,
        pageHeight: viewport.height / viewport.scale,
      });
      page.cleanup();
      if (pageNum < totalPages && (pageNum === 1 || pageNum % 4 === 0)) {
        options?.onProgress?.({ totalPages, images: [...images], pageDimensions: [...pageDimensions] });
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
    return { totalPages, images, pageDimensions };
  } finally {
    signal?.removeEventListener("abort", abort);
    if (!signal?.aborted) await task.destroy();
  }
};

export interface DocumentPreviewProps {
  images: string[];
  loading?: boolean;
  error?: string | null;
  loadingText?: string;
  fallbackNode?: React.ReactNode;
  nup?: 1 | 2 | 4 | 6;
  onMorePages?: () => void;
  nupDirection?: "horizontal" | "vertical";
  pageDimensions?: PageDimensions[];
  scale?: number;
}

function PreviewLoadMore({ onVisible, count }: { onVisible: () => void; count: number }) {
  const marker = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = marker.current;
    if (!element || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) onVisible();
    }, { root: element.parentElement, rootMargin: "0px 0px 240px 0px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [onVisible, count]);
  return <div ref={marker} className="h-px" aria-hidden="true" />;
}

export function DocumentPreview({
  images,
  loading,
  error,
  loadingText,
  fallbackNode,
  nup,
  onMorePages,
  nupDirection = "horizontal",
  pageDimensions,
  scale = 100,
}: DocumentPreviewProps) {
  const { t } = useTranslation();
  const previewScale = Number.isFinite(scale) && scale > 0 ? scale / 100 : 1;
  const scaledContentStyle = {
    transform: `scale(${previewScale})`,
    transformOrigin: "center",
  };

  const renderNupGrid = () => {
    if (!nup || nup === 1) return null;
    const layout = getOptimalLayout(
      pageDimensions?.[0]?.pageWidth ?? A4_PREVIEW_SIZE.pageWidth,
      pageDimensions?.[0]?.pageHeight ?? A4_PREVIEW_SIZE.pageHeight,
      nup,
    );
    const cols = layout.cols;
    const rows = layout.rows;
    const sheetWidth = layout.rotate
      ? A4_PREVIEW_SIZE.pageHeight
      : A4_PREVIEW_SIZE.pageWidth;
    const sheetHeight = layout.rotate
      ? A4_PREVIEW_SIZE.pageWidth
      : A4_PREVIEW_SIZE.pageHeight;
    const perSheet = nup;
    const sheetCount = Math.ceil(images.length / perSheet);
    const sheets: React.JSX.Element[] = [];

    for (let s = 0; s < sheetCount; s++) {
      const startPage = s * perSheet + 1;
      const endPage = Math.min((s + 1) * perSheet, images.length);

      sheets.push(
        <div
          key={`sheet-${s}`}
          className="bg-white rounded-lg border border-gray-200 shadow-sm p-2"
        >
          <p className="text-xs text-gray-500 mb-2">
            {t("printer.nupSheet", {
              sheet: s + 1,
              start: startPage,
              end: endPage,
            })}
          </p>
          <div
            data-testid="nup-sheet-paper"
            className="relative overflow-hidden rounded border border-gray-100 bg-white"
            style={{
              aspectRatio: `${sheetWidth} / ${sheetHeight}`,
            }}
          >
            <div
              data-testid="nup-sheet-content"
              className="absolute inset-0 grid gap-1"
              style={{
                ...scaledContentStyle,
                gridTemplateColumns: `repeat(${cols}, 1fr)`,
                gridTemplateRows: `repeat(${rows}, 1fr)`,
                gridAutoFlow: nupDirection === "vertical" ? "column" : "row",
              }}
            >
              {Array.from({ length: perSheet }).map((_, i) => {
                const pageIndex = s * perSheet + i;
                const src = images[pageIndex];

                return (
                  <div
                    key={`slot-${pageIndex}`}
                    data-testid="nup-slot"
                    className="min-h-0 min-w-0 overflow-hidden rounded border border-gray-100 bg-white"
                  >
                    {src && (
                      <img
                        src={src}
                        alt={t("printer.previewPage", { page: pageIndex + 1 })}
                        className="h-full w-full object-contain"
                      />
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>,
      );
    }
    return sheets;
  };

  const isNup = nup && nup > 1 && images.length > 0;

  return (
    <div className="w-full rounded-b-xl border-t border-gray-200 bg-gray-50 overflow-hidden flex flex-col flex-1 min-h-0">
      {loading ? (
        <div className="flex-1 flex items-center justify-center text-gray-600 text-sm">
          <Loader2 className="w-5 h-5 mr-2 animate-spin" />
          {loadingText || t("printer.previewGenerating")}
        </div>
      ) : error ? (
        <div className="flex-1 flex items-center justify-center px-6 text-center text-red-600 text-sm">
          {error}
        </div>
      ) : isNup ? (
        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4 bg-gray-100">
          {renderNupGrid()}
          {onMorePages && <PreviewLoadMore onVisible={onMorePages} count={images.length} />}
        </div>
      ) : images.length > 0 ? (
        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4 bg-gray-100">
          {images.map((image, index) => {
            const dimensions = pageDimensions?.[index] ?? A4_PREVIEW_SIZE;
            return (
              <div
                key={`preview-page-${index + 1}`}
                className="bg-white rounded-lg border border-gray-200 shadow-sm p-2"
              >
                <p className="text-xs text-gray-500 mb-2">
                  {t("printer.previewPage", { page: index + 1 })}
                </p>
                <div
                  data-testid="preview-page-paper"
                  className="relative overflow-hidden rounded bg-white"
                  style={{
                    aspectRatio: `${dimensions.pageWidth} / ${dimensions.pageHeight}`,
                  }}
                >
                  <img
                    data-testid="preview-page-image"
                    src={image}
                    alt={t("printer.previewPage", { page: index + 1 })}
                    className="absolute inset-0 h-full w-full object-contain"
                    style={scaledContentStyle}
                  />
                </div>
              </div>
            );
          })}
          {onMorePages && <PreviewLoadMore onVisible={onMorePages} count={images.length} />}
        </div>
      ) : (
        (fallbackNode ?? null)
      )}
    </div>
  );
}
