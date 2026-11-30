// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { renderPdfToImages } from "./DocumentPreview";

const pdf = vi.hoisted(() => ({ getDocument: vi.fn() }));
vi.mock("pdfjs-dist/legacy/build/pdf", () => ({
  GlobalWorkerOptions: {},
  getDocument: pdf.getDocument,
}));

afterEach(() => vi.restoreAllMocks());

it("renders the first thumbnail immediately and stops at the page budget", async () => {
  const controller = new AbortController();
  const getPage = vi.fn().mockResolvedValue({
    getViewport: () => ({ width: 100, height: 100, scale: 1 }),
    render: () => ({ promise: Promise.resolve() }),
    cleanup: vi.fn(),
  });
  const destroy = vi.fn().mockResolvedValue(undefined);
  pdf.getDocument.mockReturnValue({
    promise: Promise.resolve({ numPages: 3, getPage }),
    destroy,
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({} as CanvasRenderingContext2D));
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;test");
  const blob = { arrayBuffer: async () => new ArrayBuffer(0) } as Blob;
  let continueRendering!: () => void;
  const nextPage = new Promise<void>((resolve) => { continueRendering = resolve; });
  let reachedBudget!: () => void;
  const paused = new Promise<void>((resolve) => { reachedBudget = resolve; });
  const onProgress = vi.fn();

  const rendering = renderPdfToImages(blob, {
    signal: controller.signal,
    onProgress,
    beforePage: async (page) => {
      if (page === 2) {
        reachedBudget();
        await nextPage;
      }
    },
  });
  await paused;
  expect(getPage.mock.calls).toEqual([[1]]);
  expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ totalPages: 3, images: ["data:image/png;test"] }));

  // Changing the document releases the page gate and aborts the old worker.
  controller.abort();
  continueRendering();
  await expect(rendering).rejects.toMatchObject({ name: "AbortError" });
  expect(getPage.mock.calls).toEqual([[1]]);
  expect(destroy).toHaveBeenCalledOnce();
});
