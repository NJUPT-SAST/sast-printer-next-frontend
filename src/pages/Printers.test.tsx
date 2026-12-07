// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LanguageProvider } from "@/lib/i18n";
import PrinterPage from "./Printers";

const { get, post, confirm, toast } = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), confirm: vi.fn(), toast: vi.fn(),
}));
vi.mock("@/lib/api", () => ({ default: { get, post } }));
vi.mock("@/components/ui-context", () => ({ useUi: () => ({ confirm, toast }) }));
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
  post.mockReset();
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
  await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
});

it("re-checks active job warnings on submit and renders bold username and manual-duplex detail", async () => {
  let warningCalls = 0;
  const submitCheck = deferred<{
    data: { active_job_warning: { type: string; job_id: string; user_name: string } };
  }>();
  get.mockImplementation((path: string) => {
    if (path === "/jobs/supported-file-types") {
      return Promise.resolve({ data: { supported_file_types: ["pdf"] } });
    }
    if (path.endsWith("/active-job-warning")) {
      warningCalls += 1;
      return warningCalls === 1
        ? Promise.resolve({ data: { active_job_warning: null } })
        : submitCheck.promise;
    }
    return Promise.resolve({ data: { id: "queue", name: "Office queue", duplex_mode: "manual" } });
  });
  localStorage.setItem("lang", "zh");
  render(
    <LanguageProvider>
      <MemoryRouter initialEntries={["/printers?id=queue"]}><PrinterPage /></MemoryRouter>
    </LanguageProvider>,
  );

  const input = await screen.findByLabelText("上传文件");
  fireEvent.change(input, { target: { files: [new File(["pdf"], "example.pdf", { type: "application/pdf" })] } });
  const print = screen.getAllByRole("button", { name: "提交打印任务" })[0];
  await waitFor(() => expect(print).toBeEnabled());

  fireEvent.click(print);
  await waitFor(() => expect(warningCalls).toBe(2));
  expect(confirm).not.toHaveBeenCalled();

  await act(async () =>
    submitCheck.resolve({
      data: { active_job_warning: { type: "manual_duplex", job_id: "99", user_name: "张三" } },
    }),
  );
  await waitFor(() => expect(confirm).toHaveBeenCalledOnce());

  const messageNode = confirm.mock.calls[0][0].message;
  const { container } = render(messageNode);
  const strongs = Array.from(container.querySelectorAll("strong")).map((el) => el.textContent);
  expect(strongs).toEqual(["张三", "手动双面翻面"]);
  expect(container.textContent).toContain("查询到 张三 正在使用这台打印机。");
  expect(container.textContent).toContain("对方貌似正在手动双面翻面，不建议插入任务，否则纸张会混叠。");
  expect(post.mock.calls.filter(([url]) => String(url).startsWith("/jobs?"))).toHaveLength(0);
});

it("renders printing detail copy when active warning is a normal printing job", async () => {
  get.mockImplementation((path: string) => {
    if (path === "/jobs/supported-file-types") {
      return Promise.resolve({ data: { supported_file_types: ["pdf"] } });
    }
    if (path.endsWith("/active-job-warning")) {
      return Promise.resolve({
        data: { active_job_warning: { type: "printing", job_id: "100", user_name: "李四" } },
      });
    }
    return Promise.resolve({ data: { id: "queue", name: "Office queue", duplex_mode: "auto" } });
  });
  localStorage.setItem("lang", "zh");
  render(
    <LanguageProvider>
      <MemoryRouter initialEntries={["/printers?id=queue"]}><PrinterPage /></MemoryRouter>
    </LanguageProvider>,
  );

  const input = await screen.findByLabelText("上传文件");
  fireEvent.change(input, { target: { files: [new File(["pdf"], "example.pdf", { type: "application/pdf" })] } });
  const print = screen.getAllByRole("button", { name: "提交打印任务" })[0];
  await waitFor(() => expect(print).toBeEnabled());

  fireEvent.click(print);
  await waitFor(() => expect(confirm).toHaveBeenCalledOnce());

  const { container } = render(confirm.mock.calls[0][0].message);
  const strongs = Array.from(container.querySelectorAll("strong")).map((el) => el.textContent);
  expect(strongs).toEqual(["李四", "正在打印中"]);
  expect(container.textContent).toContain("查询到 李四 正在使用这台打印机。");
  expect(container.textContent).toContain("对方的任务貌似正在打印中，或是对方的任务打印时缺纸/卡纸导致任务阻塞，不建议插入任务。");
});

it.each([
  [409, "manual_duplex_busy", "这台打印机正在处理另一项手动双面任务，请稍后重试。"],
  [503, "manual_duplex_review_required", "无法确认双面打印结果，请联系运维核查后再试。"],
])("shows a localized print submission error for HTTP %s (%s)", async (status, error, message) => {
  get.mockImplementation((path: string) => {
    if (path === "/jobs/supported-file-types") {
      return Promise.resolve({ data: { supported_file_types: ["pdf"] } });
    }
    if (path.endsWith("/active-job-warning")) {
      return Promise.resolve({ data: { active_job_warning: null } });
    }
    return Promise.resolve({ data: { id: "queue", name: "Office queue", duplex_mode: "manual" } });
  });
  post.mockImplementation((path: string) =>
    path.startsWith("/jobs?")
      ? Promise.reject({ response: { status, data: { error } } })
      : Promise.resolve({ data: new Blob(), headers: {} }),
  );
  localStorage.setItem("lang", "zh");
  render(
    <LanguageProvider>
      <MemoryRouter initialEntries={["/printers?id=queue"]}><PrinterPage /></MemoryRouter>
    </LanguageProvider>,
  );

  const input = await screen.findByLabelText("上传文件");
  fireEvent.change(input, { target: { files: [new File(["pdf"], "example.pdf", { type: "application/pdf" })] } });
  const print = screen.getAllByRole("button", { name: "提交打印任务" })[0];
  await waitFor(() => expect(print).toBeEnabled());
  fireEvent.click(print);

  await waitFor(() => expect(toast).toHaveBeenCalledWith({
    message: `任务提交失败: ${message}`,
    type: "error",
  }));
});
