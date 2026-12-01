// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import PrinterPage from "./Printers";

const { get, confirm } = vi.hoisted(() => ({ get: vi.fn(), confirm: vi.fn() }));
vi.mock("@/lib/api", () => ({ default: { get } }));
vi.mock("@/components/ui-context", () => ({ useUi: () => ({ confirm, toast: vi.fn() }) }));
vi.mock("@/components/DocumentPreview", () => ({
  DocumentPreview: () => null,
  renderPdfToImages: vi.fn().mockResolvedValue({
    images: [], dimensions: [], pageCount: 2, loadMore: vi.fn(),
  }),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  const items = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => items.set(key, value),
  });
});

it("keeps the selected document available while details are retried and checks warnings before submitting", async () => {
  const initial = deferred<never>();
  const details = deferred<{ data: { id: string; name: string; duplex_mode: string } }>();
  const warning = deferred<{ data: { active_job_warning: { type: string; job_id: string } } }>();
  get.mockImplementation((path: string) => {
    if (path === "/jobs/supported-file-types") {
      return Promise.resolve({ data: { supported_file_types: ["pdf", "docx"] } });
    }
    if (path.endsWith("/active-job-warning")) return warning.promise;
    return get.mock.calls.filter(([url]) => url === path).length === 1
      ? initial.promise
      : details.promise;
  });
  render(<MemoryRouter initialEntries={["/printers?id=queue"]}><PrinterPage /></MemoryRouter>);

  const input = screen.getByLabelText("printer.tabUploadFile");
  await waitFor(() => expect(input).toHaveAttribute("accept", ".pdf,.docx"));
  fireEvent.change(input, { target: { files: [new File(["pdf"], "example.pdf", { type: "application/pdf" })] } });
  expect(screen.getByText("example.pdf")).toBeInTheDocument();
  expect(screen.getByRole("radio", { name: "printer.longEdge" })).toBeDisabled();
  expect(screen.getAllByRole("button", { name: "printer.loadingDetails" })[0]).toBeDisabled();

  await act(async () => initial.reject(new Error("temporary error")));
  fireEvent.click(screen.getByRole("button", { name: "common.retry" }));
  expect(screen.getByText("example.pdf")).toBeInTheDocument();
  await act(async () => details.resolve({ data: { id: "queue", name: "Office queue", duplex_mode: "auto" } }));
  expect(screen.getByRole("heading", { name: "Office queue" })).toBeInTheDocument();
  expect(screen.getByRole("radio", { name: /printer.longEdge/ })).toBeEnabled();
  expect(screen.getAllByRole("button", { name: "printer.checkingActiveJobs" })[0]).toBeDisabled();
  expect(confirm).not.toHaveBeenCalled();

  await act(async () => warning.resolve({ data: { active_job_warning: { type: "printing", job_id: "42" } } }));
  const print = screen.getAllByRole("button", { name: "printer.submit" })[0];
  await waitFor(() => expect(print).toBeEnabled());
  expect(confirm).not.toHaveBeenCalled();
  fireEvent.click(print);
  expect(confirm).toHaveBeenCalledOnce();
});
