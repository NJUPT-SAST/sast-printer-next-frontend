import {
  useEffect,
  useEffectEvent,
  useState,
  useRef,
  useMemo,
  useCallback,
  Suspense,
} from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import api from "@/lib/api";
import { useTranslation } from "@/lib/i18n";
import { useUi } from "@/components/ui-context";
import {
  ChevronLeft,
  PrinterIcon,
  UploadCloud,
  FileText,
  Loader2,
  RefreshCw,
  Download,
  ClipboardList,
  FolderOpen,
  Settings,
  Upload,
  SquareCenterlineDashedHorizontal,
  SquareCenterlineDashedVertical,
  ArrowLeftRight,
  ArrowUpDown,
  File as FileIcon,
} from "lucide-react";
import Select from "@/components/Select";
import { Link } from "react-router-dom";
import PrinterList from "@/components/PrinterList";
import {
  DocumentPreview,
  renderPdfToImages,
} from "@/components/DocumentPreview";
import JobsModal from "@/components/JobsModal";
import BatchFileList from "@/components/BatchFileList";
import {
  getFileExtension,
  apiErrMsg,
  parseGMTDate,
  downloadFile,
  imagesToPdf,
  createNupPdf,
  prepareImageFile,
} from "@/lib/utils";
import {
  isInFeishu,
  openDocPicker,
  enableLeaveConfirm,
  disableLeaveConfirm,
} from "@/lib/feishu";
import { MAX_IMAGES, MAX_BATCH_FILES, type BatchType } from "@/lib/constants";
import { track } from "@/lib/analytics";

const PREVIEW_REQUEST_TIMEOUT_MS = 120_000;
const PREVIEW_PAGE_BATCH = 8;
const BASIC_FILE_TYPES = ["pdf", "jpg", "jpeg", "png"];

interface ActiveJobWarning {
  type: string;
  message?: string;
  job_id?: string;
  printer_id?: string;
  file_name?: string;
  status?: string;
  user_name?: string;
  submitted_at?: string;
  hook_expires_at?: string;
}

interface PrinterInfo {
  id: string;
  name: string;
  description: string;
  status: string;
  model: string;
  location: string;
  duplex_mode: string;
  note?: string;
  active_job_warning?: ActiveJobWarning;
}

const activeJobWarningKey = (
  printerID: string | null,
  warning: ActiveJobWarning,
) =>
  [
    printerID || warning.printer_id || "",
    warning.type || "",
    warning.job_id || "",
    warning.hook_expires_at || warning.submitted_at || warning.status || "",
  ].join(":");

const activeJobWarningUser = (warning: ActiveJobWarning) =>
  warning.user_name?.trim() || "";

function renderBoldMarkup(text: string) {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, idx) =>
    part.startsWith("**") && part.endsWith("**") && part.length > 4 ? (
      <strong key={idx} className="font-semibold text-gray-900">
        {part.slice(2, -2)}
      </strong>
    ) : (
      part
    ),
  );
}

interface SupportedFileTypesResponse {
  supported_file_types: string[];
  count: number;
  office_conversion_enabled: boolean;
}

type PageSet = "all" | "odd" | "even" | "custom";

const DEFAULT_SCALE = 100;
const FEISHU_DEFAULT_SCALE = 90;
const MIN_SCALE = 10;
const MAX_SCALE = 400;

function PrinterContent({ id }: { id: string | null }) {
  const { t } = useTranslation();
  const { toast, confirm } = useUi();
  const router = useNavigate();
  const printErrorMessage = (err: unknown, fallback = t("error.submit")) =>
    apiErrMsg(err, fallback, (code) => {
      switch (code) {
        case "manual_duplex_busy":
          return t("printer.duplexBusy");
        case "manual_duplex_review_required":
          return t("printer.duplexReviewRequired");
        case "duplex_first_side_pending":
          return t("printer.duplexFirstSidePending");
      }
    });

  const [printer, setPrinter] = useState<PrinterInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retryVersion, setRetryVersion] = useState(0);
  const [jobWarning, setJobWarning] = useState<ActiveJobWarning | null>(null);
  const [warningLoading, setWarningLoading] = useState(Boolean(id));
  const [checkingBeforeSubmit, setCheckingBeforeSubmit] = useState(false);
  const printerLoading = !printer && !error;
  const activeJobWarning = jobWarning ?? printer?.active_job_warning;
  const [file, setFile] = useState<File | null>(null);
  const [supportedFileTypes, setSupportedFileTypes] = useState(BASIC_FILE_TYPES);
  const [previewPdfUrl, setPreviewPdfUrl] = useState<string | null>(null);
  const [previewImages, setPreviewImages] = useState<string[]>([]);
  const [pageDimensions, setPageDimensions] = useState<
    { pageWidth: number; pageHeight: number }[]
  >([]);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewPageCount, setPreviewPageCount] = useState<number | null>(null);
  const [previewVersion, setPreviewVersion] = useState(0);
  const previewPageDemand = useRef<((through?: number) => void) | null>(null);
  const feishuPreview = useRef<{ id: string; url: string; version: number } | null>(null);
  const [copies, setCopies] = useState(1);
  const [scale, setScale] = useState(DEFAULT_SCALE);
  const [duplex, setDuplex] = useState("");
  const [collate, setCollate] = useState("true");
  const [pageSet, setPageSet] = useState<PageSet>("all");
  const [pages, setPages] = useState("");
  const validatePageRange = useCallback(
    (input: string, maxPage?: number | null, strictBounds = false) => {
      if (!input.trim()) {
        return { valid: true, error: "" };
      }

      if (strictBounds && !maxPage) {
        return { valid: false, error: t("printer.pageCountUnavailable") };
      }

      const trimmed = input.trim();
      const parts = trimmed.split(",").map((p) => p.trim());

      for (const part of parts) {
        if (!part) {
          return { valid: false, error: t("printer.pageRangeEmpty") };
        }

        if (part.includes("-")) {
          const rangeParts = part.split("-").map((s) => s.trim());
          if (rangeParts.length !== 2) {
            return { valid: false, error: t("printer.pageRangeInvalid") };
          }

          const [startStr, endStr] = rangeParts;

          if (!startStr || !endStr) {
            return { valid: false, error: t("printer.pageRangeInvalid") };
          }

          if (!/^\d+$/.test(startStr) || !/^\d+$/.test(endStr)) {
            return { valid: false, error: t("printer.pageRangeInvalid") };
          }

          const start = parseInt(startStr, 10);
          const end = parseInt(endStr, 10);

          if (isNaN(start) || isNaN(end) || start <= 0 || end <= 0) {
            return { valid: false, error: t("printer.pageRangeInvalid") };
          }

          if (start > end) {
            return { valid: false, error: t("printer.pageRangeInvalid") };
          }

          if (maxPage && (start > maxPage || end > maxPage)) {
            return {
              valid: false,
              error: t("printer.pageRangeOutOfBounds", { max: maxPage }),
            };
          }
        } else {
          if (!/^\d+$/.test(part)) {
            return { valid: false, error: t("printer.pageRangeInvalid") };
          }

          const page = parseInt(part, 10);

          if (isNaN(page) || page <= 0) {
            return { valid: false, error: t("printer.pageRangeInvalid") };
          }

          if (maxPage && page > maxPage) {
            return {
              valid: false,
              error: t("printer.pageRangeOutOfBounds", { max: maxPage }),
            };
          }
        }
      }

      return { valid: true, error: "" };
    },
    [t],
  );

  const pagesError = useMemo(
    () =>
      pageSet === "custom" && pages.trim()
        ? validatePageRange(pages, previewPageCount).error
        : "",
    [pageSet, pages, previewPageCount, validatePageRange],
  );
  const [nup, setNup] = useState<1 | 2 | 4 | 6>(1);
  const [nupDirection, setNupDirection] = useState<"horizontal" | "vertical">(
    "horizontal",
  );

  const [sourceTab, setSourceTab] = useState<"file" | "feishu">("file");
  const scaleError = useMemo(
    () =>
      Number.isInteger(scale) && scale >= MIN_SCALE && scale <= MAX_SCALE
        ? ""
        : t("printer.scaleInvalid"),
    [scale, t],
  );
  const [feishuUrl, setFeishuUrl] = useState("");
  const [feishuUrlError, setFeishuUrlError] = useState("");
  const [pickerLoading, setPickerLoading] = useState(false);
  const [showDocPickerGuide, setShowDocPickerGuide] = useState(
    () => isInFeishu() && !localStorage.getItem("feishu_doc_picker_guide_seen"),
  );

  const [submitting, setSubmitting] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [imageFiles, setImageFiles] = useState<File[]>([]);
  const [batchMode, setBatchMode] = useState(false);
  const [batchType, setBatchType] = useState<BatchType | null>(null);
  const [batchFiles, setBatchFiles] = useState<File[]>([]);
  const [batchProgress, setBatchProgress] = useState<{
    current: number;
    total: number;
  } | null>(null);
  const [previewIndex, setPreviewIndex] = useState(0);
  const [merging, setMerging] = useState(false);
  const [isJobsModalOpen, setIsJobsModalOpen] = useState(false);
  const [manualDuplexHook, setManualDuplexHook] = useState<{
    url: string;
    expiresAt: string;
    extendWindowSeconds?: number;
  } | null>(null);
  const [timeLeft, setTimeLeft] = useState<number | null>(null);
  const [submittingDuplex, setSubmittingDuplex] = useState(false);
  const [extendingDuplex, setExtendingDuplex] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragCounter = useRef(0);
  const REFRESH_COOLDOWN = 1000;
  const lastRefreshRef = useRef(0);
  const acknowledgedPrinterWarningsRef = useRef<Set<string>>(new Set());

  const acceptValue = supportedFileTypes.map((ext) => `.${ext}`).join(",");
  const supportedTypesText = supportedFileTypes
    .map((ext) => `.${ext}`)
    .join(", ");

  const isSupportedFile = (targetFile: File) => {
    const ext = getFileExtension(targetFile.name);
    return supportedFileTypes.includes(ext);
  };

  const FEISHU_URL_RE =
    /^https:\/\/[^/]+\.feishu\.cn\/(docx|doc|sheets|bitable|mindnotes|wiki)\/[A-Za-z0-9_-]{27}([?#].*)?$/;
  const isValidFeishuUrl = (url: string) => FEISHU_URL_RE.test(url.trim());

  const IMAGE_EXTS = new Set(["jpg", "jpeg", "png", "gif", "webp", "bmp"]);
  const isImageFile = (f: File) => IMAGE_EXTS.has(getFileExtension(f.name));

  const rejectUnsupportedFile = () => {
    toast({
      message: t("printer.unsupportedFileType", { types: supportedTypesText }),
      type: "error",
    });
  };

  const getSelectedPageCount = (input: string, maxPage?: number | null) => {
    const { valid } = validatePageRange(input, maxPage);
    if (!valid || !input.trim()) {
      return null;
    }

    const selectedPages = new Set<number>();
    const parts = input
      .trim()
      .split(",")
      .map((part) => part.trim());

    for (const part of parts) {
      if (part.includes("-")) {
        const [startStr, endStr] = part
          .split("-")
          .map((segment) => segment.trim());
        const start = parseInt(startStr, 10);
        const end = parseInt(endStr, 10);

        for (let page = start; page <= end; page += 1) {
          selectedPages.add(page);
        }
      } else {
        selectedPages.add(parseInt(part, 10));
      }
    }

    return selectedPages.size;
  };

  const parsePageRangeToList = (input: string): number[] => {
    const selected = new Set<number>();
    const parts = input
      .trim()
      .split(",")
      .map((p) => p.trim());

    for (const part of parts) {
      if (part.includes("-")) {
        const [start, end] = part.split("-").map(Number);
        for (let i = start; i <= end; i++) selected.add(i);
      } else if (part) {
        selected.add(Number(part));
      }
    }

    return Array.from(selected).sort((a, b) => a - b);
  };

  const selectedPages = useMemo(() => {
    if (pageSet === "all") return null;

    if (pageSet === "custom") {
      if (!pages.trim()) return null;
      const { valid } = validatePageRange(pages, previewPageCount);
      return valid ? parsePageRangeToList(pages) : null;
    }

    if (!previewPageCount) return null;

    const pageList = Array.from(
      { length: previewPageCount },
      (_, i) => i + 1,
    ).filter((p) => (pageSet === "odd" ? p % 2 !== 0 : p % 2 === 0));

    return pageList.length > 0 ? pageList : null;
  }, [pageSet, pages, previewPageCount, validatePageRange]);
  const selectedPageCount = selectedPages?.length ?? null;
  // Physical sheets after N-up imposition (ceil of the printed source pages ÷
  // nup). Duplex only makes sense with ≥2 sheets, so it's disabled otherwise —
  // e.g. a 4-page document with 4-up still yields a single sheet.
  const printedSourcePages = selectedPageCount ?? previewPageCount;
  const effectiveSheetCount =
    printedSourcePages == null
      ? null
      : nup > 1
        ? Math.ceil(printedSourcePages / nup)
        : printedSourcePages;
  const isDuplexDisabled =
    effectiveSheetCount !== null && effectiveSheetCount <= 1;
  const cannotUseDuplex = !printer || printer.duplex_mode === "off" || isDuplexDisabled;
  const isNupDisabled =
    (previewPageCount !== null && previewPageCount <= 1) ||
    (selectedPageCount !== null && selectedPageCount <= 1);

  const handlePagesChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value;
    setPages(value);

    if (value.trim() === "") {
      return;
    }

    if (
      (previewPageCount !== null && previewPageCount <= 1) ||
      getSelectedPageCount(value, previewPageCount) === 1
    ) {
      setDuplex("off");
    }
  };

  const getFinalPagesParam = (): {
    valid: boolean;
    pages: string;
    error?: string;
  } => {
    if (pageSet === "all") {
      return { valid: true, pages: "" };
    }

    if (pageSet === "custom") {
      const finalPages = pages.trim();
      if (!finalPages) {
        return {
          valid: false,
          pages: "",
          error: t("printer.pageRangeRequired"),
        };
      }

      const { valid, error } = validatePageRange(
        finalPages,
        previewPageCount,
        true,
      );
      return valid
        ? { valid: true, pages: finalPages }
        : { valid: false, pages: "", error };
    }

    if (!previewPageCount) {
      return {
        valid: false,
        pages: "",
        error: t("printer.pageCountUnavailable"),
      };
    }

    const finalPages =
      selectedPages?.filter((page) =>
        pageSet === "odd" ? page % 2 !== 0 : page % 2 === 0,
      ) ?? [];

    if (!finalPages.length) {
      return {
        valid: false,
        pages: "",
        error: t("printer.pageRangeInvalid"),
      };
    }

    return { valid: true, pages: finalPages.join(",") };
  };

  const getScaleParam = (): {
    valid: boolean;
    scale: string;
    error?: string;
  } => {
    if (!Number.isInteger(scale) || scale < MIN_SCALE || scale > MAX_SCALE) {
      return { valid: false, scale: "", error: t("printer.scaleInvalid") };
    }

    return { valid: true, scale: scale.toString() };
  };

  useEffect(() => {
    setIsJobsModalOpen(false); // eslint-disable-line react-hooks/set-state-in-effect -- close modal on printer switch
  }, [id]);

  useEffect(() => {
    if (manualDuplexHook?.expiresAt) {
      let hasTrackedExtendAvailable = false;
      const updateTimer = () => {
        const remaining = Math.max(
          0,
          parseGMTDate(manualDuplexHook.expiresAt).getTime() - Date.now(),
        );
        setTimeLeft(remaining);

        const extendWindow = (manualDuplexHook.extendWindowSeconds ?? 180) * 1000;
        if (!hasTrackedExtendAvailable && remaining > 0 && remaining <= extendWindow) {
          track.manualDuplexExtendAvailable(id || '');
          hasTrackedExtendAvailable = true;
        }

        if (remaining === 0) {
          track.manualDuplexExpiredClient(id || '');
          setManualDuplexHook(null);
          setIsJobsModalOpen(true);
        }
      };
      updateTimer();
      const interval = setInterval(updateTimer, 1000);
      return () => clearInterval(interval);
    } else {
      setTimeLeft(null); // eslint-disable-line react-hooks/set-state-in-effect -- reset derived timer
    }
  }, [manualDuplexHook, id]);

  const duplexActionInProgress = submittingDuplex || extendingDuplex;
  const canExtendManualDuplex =
    !!manualDuplexHook &&
    timeLeft !== null &&
    timeLeft > 0 &&
    timeLeft <= (manualDuplexHook.extendWindowSeconds ?? 180) * 1000;

  const hasDocument =
    sourceTab === "file"
      ? batchMode
        ? batchType !== null
        : !!file
      : isValidFeishuUrl(feishuUrl);

  const previewFile = sourceTab === "file"
    ? (batchMode && batchType === "doc" ? batchFiles[Math.min(previewIndex, batchFiles.length - 1)] : file)
    : null;
  const previewImageFiles = sourceTab === "file" && batchMode && batchType === "image" && !previewFile
    ? imageFiles
    : null;
  const previewLink = sourceTab === "feishu" && isValidFeishuUrl(feishuUrl) ? feishuUrl.trim() : "";
  const loadMorePreview = useCallback(() => previewPageDemand.current?.(), []);
  const selectedPreviewPage = selectedPages?.length ? Math.max(...selectedPages) : 0;
  const initialPreviewPages = useEffectEvent(() => Math.max(PREVIEW_PAGE_BATCH, selectedPreviewPage));
  const trackPreview = useEffectEvent((result: {
    success: boolean;
    durationMs?: number;
    pageCount?: number;
    errorType?: string;
  }) => {
    track.previewCompleted({
      source: sourceTab,
      batch: batchMode,
      duplex: duplex as "off" | "auto" | "manual",
      nup,
      ...result,
    });
  });
  const previewErrorMessage = useEffectEvent(async (err: unknown) => {
    const response = (err as { response?: { status?: number; data?: unknown }; code?: string }) ?? {};
    if (response.response?.status === 403) return { message: t("printer.feishuForbidden"), type: "network" };
    if (response.code === "ECONNABORTED") return { message: apiErrMsg(err, t("printer.previewLoadFailed")), type: "timeout" };
    const data = response.response?.data;
    if (data instanceof Blob) {
      try {
        const body = JSON.parse(await data.text()) as { error?: string };
        if (body.error) return { message: body.error, type: "conversion" };
      } catch { /* fall back to the normal request error */ }
    }
    return { message: apiErrMsg(err, t("printer.previewLoadFailed")), type: "unknown" };
  });

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const startTime = performance.now();
    let requestedThrough = initialPreviewPages();
    let resume: (() => void) | undefined;
    let displayed = false;
    previewPageDemand.current = (through) => {
      requestedThrough = through === undefined
        ? requestedThrough + PREVIEW_PAGE_BATCH
        : Math.max(requestedThrough, through);
      resume?.();
    };
    const beforePage = async (page: number) => {
      while (!signal.aborted && page > requestedThrough && typeof IntersectionObserver !== "undefined") {
        await new Promise<void>((resolve) => { resume = resolve; });
        resume = undefined;
      }
    };
    feishuPreview.current = null;

    const reset = () => {
      setPreviewError(null);
      setPreviewPageCount(null);
      setPreviewPdfUrl(null);
      setPreviewImages([]);
      setPageDimensions([]);
    };
    const showPreview = ({ totalPages, images, pageDimensions }: Awaited<ReturnType<typeof renderPdfToImages>>) => {
      if (signal.aborted) return;
      setPreviewPageCount(totalPages);
      setPreviewImages(images);
      setPageDimensions(pageDimensions);
      setPreviewLoading(false);
      if (!displayed) {
        displayed = true;
        trackPreview({ success: true, durationMs: Math.round(performance.now() - startTime), pageCount: totalPages });
      }
    };

    const fetchPreview = async () => {
      reset();
      if (!previewFile && !previewImageFiles?.length && !previewLink) {
        setPreviewLoading(false);
        return;
      }
      setPreviewLoading(true);
      try {
        const request = { responseType: "blob" as const, signal, timeout: PREVIEW_REQUEST_TIMEOUT_MS };
        let response;
        if (previewLink) {
          response = await api.post("/jobs/preview/feishu", { url: previewLink }, request);
        } else {
          const upload = previewFile ?? new File([await imagesToPdf(previewImageFiles!)], "preview.pdf", {
            type: "application/pdf",
          });
          signal.throwIfAborted();
          const formData = new FormData();
          formData.append("file", upload);
          response = await api.post("/jobs/preview", formData, request);
        }
        signal.throwIfAborted();
        const blob = response.data as Blob;
        setPreviewPdfUrl(URL.createObjectURL(blob));
        const previewID = response.headers["x-goprint-preview-id"];
        if (previewLink && typeof previewID === "string" && previewID) {
          feishuPreview.current = { id: previewID, url: previewLink, version: previewVersion };
        }
        const result = await renderPdfToImages(blob, { signal, onProgress: showPreview, beforePage });
        signal.throwIfAborted();
        showPreview(result);
      } catch (err) {
        if (signal.aborted) return;
        const { message, type } = await previewErrorMessage(err);
        if (signal.aborted) return;
        reset();
        feishuPreview.current = null;
        setPreviewError(message);
        trackPreview({ success: false, errorType: type });
      } finally {
        if (!signal.aborted) setPreviewLoading(false);
      }
    };

    void fetchPreview();
    return () => {
      controller.abort();
      resume?.();
      previewPageDemand.current = null;
    };
  }, [previewFile, previewImageFiles, previewLink, previewVersion]);

  useEffect(() => {
    if (selectedPreviewPage) previewPageDemand.current?.(selectedPreviewPage);
  }, [selectedPreviewPage]);

  useEffect(() => {
    return () => {
      if (previewPdfUrl) URL.revokeObjectURL(previewPdfUrl);
    };
  }, [previewPdfUrl]);

  useEffect(() => {
    if (imageFiles.length === 0 || batchMode) return;
    let cancelled = false;
    const merge = async () => {
      setMerging(true);
      try {
        if (!cancelled) {
          if (imageFiles.length === 1) {
            // Single image: pass the image through unchanged (the backend
            // renders it onto A4), so the original filename/extension is
            // preserved instead of becoming *.pdf. Unsupported image types
            // are normalized to JPEG first.
            setFile(await prepareImageFile(imageFiles[0]));
          } else {
            const blob = await imagesToPdf(imageFiles);
            setFile(new File([blob], "images.pdf", { type: "application/pdf" }));
          }
        }
      } catch (err: unknown) {
        if (!cancelled) {
          toast({ message: apiErrMsg(err, t("error.submit")), type: "error" });
        }
      } finally {
        if (!cancelled) setMerging(false);
      }
    };
    merge();
    return () => {
      cancelled = true;
    };
  }, [imageFiles, batchMode, toast, t]);

  useEffect(() => {
    if (isDuplexDisabled && (duplex === "true" || duplex === "long-edge" || duplex === "short-edge")) {
      setDuplex("off"); // eslint-disable-line react-hooks/set-state-in-effect -- auto-correct duplex for single page
    }
  }, [duplex, isDuplexDisabled]);

  useEffect(() => {
    if (duplex !== "" && !isDuplexDisabled && printer?.duplex_mode !== "off") {
      localStorage.setItem("duplex_preference", duplex);
    }
  }, [duplex, isDuplexDisabled, printer?.duplex_mode]);

  useEffect(() => {
    if (isNupDisabled && nup !== 1) {
      setNup(1); // eslint-disable-line react-hooks/set-state-in-effect -- auto-correct nup for single page
    }
  }, [isNupDisabled, nup]);

  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    const { signal } = controller;
    void api.get<SupportedFileTypesResponse>("/jobs/supported-file-types", { signal, timeout: 10_000 })
      .then(({ data }) => {
        if (signal.aborted) return;
        const types = (data.supported_file_types ?? [])
          .map((type) => type.trim().toLowerCase())
          .filter(Boolean);
        if (types.length > 0) setSupportedFileTypes([...new Set(types)]);
      })
      .catch(() => {}); // PDF and common images remain available.
    return () => controller.abort();
  }, [id]);

  const applyPrinter = useEffectEvent((info: PrinterInfo) => {
    const saved = localStorage.getItem("duplex_preference");
    const preferred = saved === "true" ? "long-edge" : saved;
    setDuplex((current) =>
      info.duplex_mode === "off" || isDuplexDisabled ? "off" : current || preferred || "long-edge",
    );
    setPrinter(info);
  });

  const showPrinterError = useEffectEvent((err: unknown) => {
    setError(apiErrMsg(err, t("printer.detailsFailed")));
  });

  const trackPrinterView = useEffectEvent((info: PrinterInfo, warning: ActiveJobWarning | null) => {
    track.printerViewed(info.id, info.duplex_mode, !!(warning ?? info.active_job_warning));
  });

  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    const { signal } = controller;
    const path = `/printers/${encodeURIComponent(id)}`;
    const details = api.get<PrinterInfo>(path, {
      params: { include_active_job_warning: false },
      signal,
      timeout: 12_000,
    }).then(({ data }) => {
      if (!signal.aborted) applyPrinter(data);
      return data;
    }).catch((err: unknown) => {
      if (!signal.aborted) showPrinterError(err);
      return null;
    });

    const warning = api.get<{ active_job_warning: ActiveJobWarning | null }>(
      `${path}/active-job-warning`,
      { signal, timeout: 12_000 },
    ).then(({ data }) => data.active_job_warning ?? null)
      .catch(() => null)
      .then((value) => {
        if (!signal.aborted) {
          setJobWarning(value);
          setWarningLoading(false);
        }
        return value;
      });

    void Promise.all([details, warning]).then(([info, active]) => {
      if (!signal.aborted && info) trackPrinterView(info, active);
    });
    return () => controller.abort();
  }, [id, retryVersion]);

  const handleAddImages = (incoming: File[]) => {
    const valid = incoming.filter(isImageFile);
    if (valid.length === 0) {
      if (incoming.length > 0)
        toast({ message: t("printer.imageOnly"), type: "error" });
      return;
    }
    if (valid.length < incoming.length) {
      toast({ message: t("printer.imageOnly"), type: "error" });
    }
    setImageFiles((prev) => {
      const available = MAX_IMAGES - prev.length;
      if (available <= 0) {
        toast({ message: t("printer.imageLimitReached"), type: "error" });
        return prev;
      }
      const toAdd = valid.slice(0, available);
      if (valid.length > available) {
        toast({ message: t("printer.imageLimitReached"), type: "error" });
      }
      const newTotal = prev.length + toAdd.length;
      if (toAdd.length > 0) {
        track.batchFileAdded("image", newTotal);
      }
      return [...prev, ...toAdd];
    });
    if (batchMode) setBatchType("image");
  };

  const toggleBatchMode = () => {
    if (batchMode) {
      if (batchFiles.length > 0) {
        setFile(batchFiles[0]);
        setBatchFiles([]);
      }
      if (imageFiles.length > 0) {
        setImageFiles([]);
      }
      setPreviewIndex(0);
      setBatchType(null);
      setBatchProgress(null);
      setBatchMode(false);
    } else {
      if (file) {
        setBatchFiles([file]);
        setPreviewIndex(0);
        setBatchType("doc");
        setFile(null);
      }
      setBatchMode(true);
    }
  };

  const handleAddBatchFiles = (incoming: File[]) => {
    const docs = incoming.filter(isSupportedFile);
    if (docs.length === 0) {
      rejectUnsupportedFile();
      return;
    }
    if (docs.length < incoming.length) {
      toast({ message: t("printer.docOnlyBatch"), type: "error" });
    }
    setBatchFiles((prev) => {
      const available = MAX_BATCH_FILES - prev.length;
      if (available <= 0) {
        toast({ message: t("printer.batchFileLimitReached"), type: "error" });
        return prev;
      }
      const toAdd = docs.slice(0, available);
      if (docs.length > available) {
        toast({ message: t("printer.batchFileLimitReached"), type: "error" });
      }
      const newTotal = prev.length + toAdd.length;
      if (toAdd.length > 0) {
        track.batchFileAdded("doc", newTotal);
      }
      return [...prev, ...toAdd];
    });
    if (batchMode) setBatchType("doc");
  };

  const handleReplaceBatchFile = (index: number, newFile: File) => {
    if (isImageFile(newFile)) {
      toast({ message: t("printer.docOnlyBatch"), type: "error" });
      return;
    }
    if (!isSupportedFile(newFile)) {
      rejectUnsupportedFile();
      return;
    }
    setBatchFiles((prev) => prev.map((f, i) => (i === index ? newFile : f)));
  };

  const handleDeleteBatchFile = (index: number) => {
    setBatchFiles((prev) => {
      const next = prev.filter((_, i) => i !== index);
      if (next.length === 0) setBatchType(null);
      setPreviewIndex((current) =>
        current >= next.length ? Math.max(0, next.length - 1) : current,
      );
      return next;
    });
  };

  const clearBatchFiles = () => {
    setImageFiles([]);
    setBatchFiles([]);
    setBatchType(null);
    setPreviewIndex(0);
  };

  const handleBatchAdd = (incoming: File[]) => {
    if (incoming.length === 0) return;
    if (isImageFile(incoming[0])) {
      handleAddImages(incoming);
      if (!batchType) setBatchType("image");
    } else if (isSupportedFile(incoming[0])) {
      handleAddBatchFiles(incoming);
    } else {
      rejectUnsupportedFile();
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;

    const images = files.filter(isImageFile);
    const docs = files.filter((f) => !isImageFile(f) && isSupportedFile(f));
    const unsupported = files.filter(
      (f) => !isImageFile(f) && !isSupportedFile(f),
    );

    if (unsupported.length > 0) {
      rejectUnsupportedFile();
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }

    const hasImages = images.length > 0;
    const hasDocs = docs.length > 0;

    if (hasImages && hasDocs) {
      toast({ message: t("printer.mixedTypesRejected"), type: "error" });
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }

    if (hasImages) {
      if (batchMode && batchType === "doc") {
        toast({ message: t("printer.docOnlyBatch"), type: "error" });
        if (fileInputRef.current) fileInputRef.current.value = "";
        return;
      }
      if (batchMode) {
        handleAddImages(images);
      } else if (images.length > 1) {
        setFile(null);
        handleAddImages(images);
        setBatchType("image");
        setBatchMode(true);
        track.batchEnabled("image");
      } else {
        // Single image outside batch mode replaces any previously selected
        // image rather than appending to it (appending is batch-only).
        setImageFiles([]);
        handleAddImages(images);
      }
    } else {
      if (batchMode && batchType === "image") {
        toast({ message: t("printer.imageOnlyBatch"), type: "error" });
        if (fileInputRef.current) fileInputRef.current.value = "";
        return;
      }
      if (batchMode) {
        handleAddBatchFiles(docs);
      } else if (docs.length > 1) {
        setImageFiles([]);
        setFile(null);
        setBatchFiles(docs.slice(0, MAX_BATCH_FILES));
        setPreviewIndex(0);
        setBatchType("doc");
        if (docs.length > MAX_BATCH_FILES) {
          toast({
            message: t("printer.batchFileLimitReached"),
            type: "error",
          });
        }
        setBatchMode(true);
        track.batchEnabled("doc");
      } else {
        setImageFiles([]);
        setBatchFiles([]);
        setBatchMode(false);
        setFile(docs[0]);
      }
    }
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const handleReplaceImage = (index: number, newFile: File) => {
    if (!isImageFile(newFile)) {
      if (imageFiles.length === 1 && isSupportedFile(newFile) && !batchMode) {
        setImageFiles([]);
        setFile(newFile);
        return;
      }
      toast({ message: t("printer.imageOnly"), type: "error" });
      return;
    }
    setImageFiles((prev) => prev.map((f, i) => (i === index ? newFile : f)));
  };

  const handleDeleteImage = (index: number) => {
    setImageFiles((prev) => {
      const next = prev.filter((_, i) => i !== index);
      if (next.length === 0) {
        setFile(null);
        if (batchMode) setBatchType(null);
      }
      return next;
    });
  };

  const handleDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounter.current += 1;
    if (dragCounter.current === 1) {
      setIsDragging(true);
    }
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
  };

  const handleFeishuUrlChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value;
    setFeishuUrl(value);
    if (value.trim() && !isValidFeishuUrl(value)) {
      setFeishuUrlError(t("printer.feishuUrlInvalid"));
    } else {
      setFeishuUrlError("");
    }
  };

  const dismissDocPickerGuide = () => {
    setShowDocPickerGuide(false);
    localStorage.setItem("feishu_doc_picker_guide_seen", "1");
  };

  const handleRefreshPreview = () => {
    const now = Date.now();
    if (now - lastRefreshRef.current < REFRESH_COOLDOWN) return;
    lastRefreshRef.current = now;
    setPreviewVersion((v) => v + 1);
  };

  const handleOpenDocPicker = () => {
    dismissDocPickerGuide();
    setPickerLoading(true);
    track.feishuPickerOpened();
    openDocPicker({
      success(files) {
        if (files.length === 0) return;
        const url = files[0].filePath;
        setFeishuUrl(url);
        if (!isValidFeishuUrl(url)) {
          setFeishuUrlError(t("printer.feishuUrlInvalid"));
        } else {
          setFeishuUrlError("");
        }
        track.feishuPickerCompleted(true);
      },
      fail(err) {
        if (!/(cancel|denied|internal.?error)/i.test(err)) {
          toast({ message: err, type: "error" });
        }
        const errorType = /(cancel|denied)/i.test(err) ? 'cancel' : /internal/i.test(err) ? 'internal' : 'unknown';
        track.feishuPickerCompleted(false, errorType);
      },
      complete() {
        setPickerLoading(false);
      },
    });
  };

  const handleTabSwitch = (tab: "file" | "feishu") => {
    setSourceTab(tab);
    setScale(tab === "feishu" ? FEISHU_DEFAULT_SCALE : DEFAULT_SCALE);
    if (tab === "feishu") {
      setFile(null);
      setImageFiles([]);
      setBatchFiles([]);
      setPreviewIndex(0);
      setBatchMode(false);
    } else {
      setFeishuUrl("");
      setFeishuUrlError("");
      dismissDocPickerGuide();
    }
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounter.current -= 1;
    if (dragCounter.current === 0) {
      setIsDragging(false);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounter.current = 0;
    setIsDragging(false);
    if (!e.dataTransfer.files?.length) return;

    const files = Array.from(e.dataTransfer.files);
    const images = files.filter(isImageFile);
    const docs = files.filter((f) => !isImageFile(f) && isSupportedFile(f));
    const unsupported = files.filter(
      (f) => !isImageFile(f) && !isSupportedFile(f),
    );

    if (unsupported.length > 0) {
      rejectUnsupportedFile();
      return;
    }

    const hasImages = images.length > 0;
    const hasDocs = docs.length > 0;

    if (hasImages && hasDocs) {
      toast({ message: t("printer.mixedTypesRejected"), type: "error" });
      return;
    }

    if (hasImages) {
      if (batchMode && batchType === "doc") {
        toast({ message: t("printer.docOnlyBatch"), type: "error" });
        return;
      }
      if (batchMode) {
        handleAddImages(images);
      } else if (images.length > 1) {
        setFile(null);
        handleAddImages(images);
        setBatchType("image");
        setBatchMode(true);
      } else {
        // Single image outside batch mode replaces any previously selected
        // image rather than appending to it (appending is batch-only).
        setImageFiles([]);
        handleAddImages(images);
      }
    } else {
      if (batchMode && batchType === "image") {
        toast({ message: t("printer.imageOnlyBatch"), type: "error" });
        return;
      }
      if (batchMode) {
        handleAddBatchFiles(docs);
      } else if (docs.length > 1) {
        setImageFiles([]);
        setFile(null);
        setBatchFiles(docs.slice(0, MAX_BATCH_FILES));
        setPreviewIndex(0);
        setBatchType("doc");
        if (docs.length > MAX_BATCH_FILES) {
          toast({
            message: t("printer.batchFileLimitReached"),
            type: "error",
          });
        }
        setBatchMode(true);
      } else {
        setImageFiles([]);
        setFile(docs[0]);
      }
    }
  };

  const submitPrint = async () => {
    if (!hasDocument) {
      toast({ message: t("printer.tapToSelect"), type: "error" });
      return;
    }

    if (sourceTab === "feishu" && !feishuUrl.trim()) {
      toast({ message: t("printer.feishuUrlInvalid"), type: "error" });
      return;
    }

    if (batchMode) {
      if (batchType === "image") {
        await handleImageBatchSubmit();
      } else {
        await handleBatchSubmit();
      }
      return;
    }

    setSubmitting(true);
    if (isInFeishu()) enableLeaveConfirm();
    try {
      const {
        valid,
        pages: finalPages,
        error: validationError,
      } = getFinalPagesParam();
      if (!valid) {
        toast({
          message: validationError || t("printer.pageRangeInvalid"),
          type: "error",
        });
        setSubmitting(false);
        return;
      }

      const {
        valid: scaleValid,
        scale: scaleParam,
        error: scaleValidationError,
      } = getScaleParam();
      if (!scaleValid) {
        toast({
          message: scaleValidationError || t("printer.scaleInvalid"),
          type: "error",
        });
        setSubmitting(false);
        return;
      }

      if (sourceTab === "file" && file) {
        let fileToSubmit = file;
        const selectedForNup = nup > 1 ? selectedPages : null;
        if (nup > 1) {
          try {
            fileToSubmit = new File(
              [
                await createNupPdf(
                  file,
                  nup,
                  nupDirection,
                  selectedForNup ?? undefined,
                  pageDimensions[0],
                ),
              ],
              file.name.replace(/\.[^.]+$/, "") + "_nup.pdf",
              { type: "application/pdf" },
            );
          } catch {
            toast({
              message: t("printer.nupTransforming") + " " + t("error.submit"),
              type: "error",
            });
            setSubmitting(false);
            return;
          }
        }

        const formData = new FormData();
        formData.append("printer_id", id || "");
        formData.append("file", fileToSubmit);
        formData.append("scale", scaleParam);

        const queryParams = new URLSearchParams();
        queryParams.append("copies", copies.toString());
        if (duplex !== "off") {
          queryParams.append("duplex", duplex);
        }
        queryParams.append("collate", collate);
        if (finalPages && nup === 1) {
          queryParams.append("pages", finalPages);
        }

        const response = await api.post(
          `/jobs?${queryParams.toString()}`,
          formData,
          {
            headers: {
              "Content-Type": "multipart/form-data",
            },
          },
        );

        if (response.data.hook_url) {
          setManualDuplexHook({
            url: response.data.hook_url,
            expiresAt: response.data.hook_expires_at,
            extendWindowSeconds: response.data.hook_extend_window_seconds,
          });
          toast({ message: t("printer.manualDuplexWait"), type: "success" });
          track.manualDuplexWaitShown(id || '', response.data.hook_extend_window_seconds);
        } else {
          toast({ message: t("printer.success"), type: "success" });
          setIsJobsModalOpen(true);
        }

        const getPageRange = (): 'all' | 'odd' | 'even' | 'custom' => {
          if (pageSet === 'custom') return 'custom';
          return pageSet;
        };

        track.printSubmitted({
          source: sourceTab,
          batch: false,
          batchType: 'none',
          fileType: file ? getFileExtension(file.name) : 'feishu',
          copies,
          duplex: duplex as 'off' | 'auto' | 'manual',
          nup,
          pageRange: getPageRange(),
          scale,
          success: true,
          manualDuplex: !!response.data.hook_url,
        });
      } else {
        const body: Record<string, unknown> = {
          url: feishuUrl.trim(),
          printer_id: id || "",
          copies,
          scale: scaleParam,
          collate: collate === "true",
        };
        const snapshot = feishuPreview.current;
        if (snapshot && snapshot.url === body.url && snapshot.version === previewVersion) {
          body.preview_id = snapshot.id;
        }
        if (duplex !== "off") {
          body.duplex = true; // 飞书打印只需要传递boolean
        }
        if (finalPages) {
          body.pages = finalPages;
        }
        if (nup > 1) {
          body.nup = nup;
          body.nup_direction = nupDirection;
        }

        const response = await api.post("/jobs/feishu", body);

        if (response.data.hook_url) {
          setManualDuplexHook({
            url: response.data.hook_url,
            expiresAt: response.data.hook_expires_at,
            extendWindowSeconds: response.data.hook_extend_window_seconds,
          });
          toast({ message: t("printer.manualDuplexWait"), type: "success" });
          track.manualDuplexWaitShown(id || '', response.data.hook_extend_window_seconds);
        } else {
          toast({ message: t("printer.success"), type: "success" });
          setIsJobsModalOpen(true);
        }

        const getPageRange = (): 'all' | 'odd' | 'even' | 'custom' => {
          if (pageSet === 'custom') return 'custom';
          return pageSet;
        };

        track.printSubmitted({
          source: sourceTab,
          batch: false,
          batchType: 'none',
          fileType: 'feishu',
          copies,
          duplex: duplex as 'off' | 'auto' | 'manual',
          nup,
          pageRange: getPageRange(),
          scale,
          success: true,
          manualDuplex: !!response.data.hook_url,
        });
      }
    } catch (err: unknown) {
      const errStatus = (err as { response?: { status?: number } }).response
        ?.status;
      const fallback =
        errStatus === 403 ? t("printer.feishuForbidden") : t("error.submit");
      toast({
        message: `${t("error.submit")}: ${printErrorMessage(err, fallback)}`,
        type: "error",
      });

      const getPageRange = (): 'all' | 'odd' | 'even' | 'custom' => {
        if (pageSet === 'custom') return 'custom';
        return pageSet;
      };

      track.printSubmitted({
        source: sourceTab,
        batch: false,
        batchType: 'none',
        fileType: sourceTab === 'file' && file ? getFileExtension(file.name) : 'feishu',
        copies,
        duplex: duplex as 'off' | 'auto' | 'manual',
        nup,
        pageRange: getPageRange(),
        scale,
        success: false,
        errorType: errStatus === 403 ? 'forbidden' : 'network',
      });
    } finally {
      setSubmitting(false);
      if (isInFeishu()) disableLeaveConfirm();
    }
  };

  const handleImageBatchSubmit = async () => {
    if (imageFiles.length === 0) {
      toast({ message: t("printer.tapToSelect"), type: "error" });
      return;
    }

    const {
      valid,
      pages: finalPages,
      error: validationError,
    } = getFinalPagesParam();
    if (!valid) {
      toast({
        message: validationError || t("printer.pageRangeInvalid"),
        type: "error",
      });
      return;
    }

    const {
      valid: scaleValid,
      scale: scaleParam,
      error: scaleValidationError,
    } = getScaleParam();
    if (!scaleValid) {
      toast({
        message: scaleValidationError || t("printer.scaleInvalid"),
        type: "error",
      });
      return;
    }

    setSubmitting(true);
    if (isInFeishu()) enableLeaveConfirm();
    try {
      const blob = await imagesToPdf(imageFiles);
      let fileToSubmit = new File([blob], "images.pdf", {
        type: "application/pdf",
      });

      if (nup > 1) {
        fileToSubmit = new File(
          [
            await createNupPdf(
              fileToSubmit,
              nup,
              nupDirection,
              selectedPages ?? undefined,
              pageDimensions[0],
            ),
          ],
          "images_nup.pdf",
          { type: "application/pdf" },
        );
      }

      const formData = new FormData();
      formData.append("printer_id", id || "");
      formData.append("file", fileToSubmit);
      formData.append("scale", scaleParam);

      const queryParams = new URLSearchParams();
      queryParams.append("copies", copies.toString());
      if (duplex !== "off") {
        queryParams.append("duplex", duplex);
      }
      queryParams.append("collate", collate);
      if (finalPages && nup === 1) {
        queryParams.append("pages", finalPages);
      }

      await api.post(`/jobs?${queryParams.toString()}`, formData, {
        headers: { "Content-Type": "multipart/form-data" },
      });

      toast({ message: t("printer.success"), type: "success" });
      setIsJobsModalOpen(true);
      track.batchCompleted("image", imageFiles.length, 1, 0);
    } catch (err: unknown) {
      toast({
        message: `${t("error.submit")}: ${printErrorMessage(err)}`,
        type: "error",
      });
      track.batchCompleted("image", imageFiles.length, 0, 1);
    } finally {
      setSubmitting(false);
      if (isInFeishu()) disableLeaveConfirm();
    }
  };

  const handleBatchSubmit = async () => {
    if (batchFiles.length === 0) {
      toast({ message: t("printer.tapToSelect"), type: "error" });
      return;
    }

    const {
      valid,
      pages: finalPages,
      error: validationError,
    } = getFinalPagesParam();
    if (!valid) {
      toast({
        message: validationError || t("printer.pageRangeInvalid"),
        type: "error",
      });
      return;
    }

    const {
      valid: scaleValid,
      scale: scaleParam,
      error: scaleValidationError,
    } = getScaleParam();
    if (!scaleValid) {
      toast({
        message: scaleValidationError || t("printer.scaleInvalid"),
        type: "error",
      });
      return;
    }

    setSubmitting(true);
    if (isInFeishu()) enableLeaveConfirm();

    let successCount = 0;
    let failCount = 0;

    let filesToSubmit: File[] = batchFiles;
    if (nup > 1) {
      const nupBlobs = await Promise.all(
        batchFiles.map((f) =>
          createNupPdf(f, nup, nupDirection, selectedPages ?? undefined),
        ),
      );
      filesToSubmit = nupBlobs.map(
        (blob, i) =>
          new File(
            [blob],
            batchFiles[i].name.replace(/\.[^.]+$/, "") + "_nup.pdf",
            { type: "application/pdf" },
          ),
      );
    }

    for (let i = 0; i < batchFiles.length; i++) {
      setBatchProgress({ current: i + 1, total: batchFiles.length });

      try {
        const fileToSubmit = filesToSubmit[i];

        const formData = new FormData();
        formData.append("printer_id", id || "");
        formData.append("file", fileToSubmit);
        formData.append("scale", scaleParam);

        const queryParams = new URLSearchParams();
        queryParams.append("copies", copies.toString());
        if (duplex !== "off") {
          queryParams.append("duplex", duplex);
        }
        queryParams.append("collate", collate);
        if (finalPages && nup === 1) {
          queryParams.append("pages", finalPages);
        }

        await api.post(`/jobs?${queryParams.toString()}`, formData, {
          headers: { "Content-Type": "multipart/form-data" },
        });

        successCount++;
      } catch {
        failCount++;
      }
    }

    setSubmitting(false);
    setBatchProgress(null);
    if (isInFeishu()) disableLeaveConfirm();

    track.batchCompleted("doc", batchFiles.length, successCount, failCount);

    if (failCount === 0) {
      toast({
        message: t("printer.batchSuccess", { count: successCount }),
        type: "success",
      });
      setIsJobsModalOpen(true);
    } else if (successCount === 0) {
      toast({ message: t("printer.batchAllFailed"), type: "error" });
    } else {
      toast({
        message: t("printer.batchPartialSuccess", {
          success: successCount,
          total: batchFiles.length,
          failed: failCount,
        }),
        type: "error",
      });
    }
  };

  const handleContinueDuplex = async () => {
    if (!manualDuplexHook) return;
    track.manualDuplexContinue(id || '');
    setSubmittingDuplex(true);
    if (isInFeishu()) enableLeaveConfirm();
    try {
      await api.post(manualDuplexHook.url);
      toast({ message: t("printer.success"), type: "success" });
      setManualDuplexHook(null);
      setIsJobsModalOpen(true);
    } catch (err: unknown) {
      toast({
        message: `${t("error.submit")}: ${printErrorMessage(err)}`,
        type: "error",
      });
    } finally {
      setSubmittingDuplex(false);
      if (isInFeishu()) disableLeaveConfirm();
    }
  };

  const handleCancelDuplex = async () => {
    if (!manualDuplexHook) return;
    track.manualDuplexCancel(id || '');
    setSubmittingDuplex(true);
    try {
      await api.post(manualDuplexHook.url.replace("/continue", "/cancel"));
      toast({ message: t("printer.duplexCancelled"), type: "success" });
    } catch {
      // Ignored
    } finally {
      setManualDuplexHook(null);
      setSubmittingDuplex(false);
      setIsJobsModalOpen(true);
    }
  };

  const handleExtendDuplex = () => {
    if (!manualDuplexHook || !canExtendManualDuplex) return;

    confirm({
      title: t("printer.extendDuplexConfirmTitle"),
      message: t("printer.extendDuplexConfirmMsg"),
      confirmText: t("printer.extendDuplex"),
      onConfirm: async () => {
        if (!manualDuplexHook) return;
        setExtendingDuplex(true);
        try {
          const response = await api.post(
            manualDuplexHook.url.replace("/continue", "/extend"),
          );
          setManualDuplexHook({
            url: manualDuplexHook.url,
            expiresAt: response.data.hook_expires_at,
            extendWindowSeconds: response.data.hook_extend_window_seconds,
          });
          toast({ message: t("printer.duplexExtended"), type: "success" });
          track.manualDuplexExtend(id || '', true);
        } catch (err: unknown) {
          toast({
            message: `${t("error.submit")}: ${printErrorMessage(err)}`,
            type: "error",
          });
          track.manualDuplexExtend(id || '', false, 'network');
        } finally {
          setExtendingDuplex(false);
        }
      },
    });
  };

  const handleDownloadPreview = () => {
    if (!previewPdfUrl) return;
    const selectedIdx = Math.min(previewIndex, batchFiles.length - 1);
    const filename =
      batchMode && batchFiles[selectedIdx]
        ? `${batchFiles[selectedIdx].name.replace(/\.[^.]+$/, "")}.pdf`
        : file
          ? `${file.name.replace(/\.[^.]+$/, "")}.pdf`
          : "feishu-document.pdf";
    downloadFile(previewPdfUrl, filename);
  };

  const fetchLatestActiveJobWarning = async (printerId: string): Promise<ActiveJobWarning | null> => {
    const path = `/printers/${encodeURIComponent(printerId)}/active-job-warning`;
    try {
      const { data } = await api.get<{ active_job_warning: ActiveJobWarning | null }>(path, {
        timeout: 12_000,
      });
      const value = data.active_job_warning ?? null;
      setJobWarning(value);
      return value;
    } catch {
      return activeJobWarning ?? null;
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!printer || !id || submitBtnDisabled) return;

    setCheckingBeforeSubmit(true);
    const warning = await fetchLatestActiveJobWarning(id);
    setCheckingBeforeSubmit(false);

    const warningKey = warning && activeJobWarningKey(id, warning);
    if (!warning || !warningKey || acknowledgedPrinterWarningsRef.current.has(warningKey)) {
      void submitPrint();
      return;
    }

    const warningType = warning.type === "manual_duplex_hook" || warning.type === "manual_duplex"
      ? "manual_duplex" : "printing";
    const detailKey = warningType === "manual_duplex"
      ? "printer.activeJobWarningManualDuplexDetail"
      : "printer.activeJobWarningPrintingDetail";
    track.printerActiveWarningShown(printer.id, warningType);
    confirm({
      title: t("printer.activeJobWarningTitle"),
      message: (
        <div className="space-y-2">
          <p className="text-gray-900">
            {renderBoldMarkup(
              t("printer.activeJobWarningLead", {
                user: activeJobWarningUser(warning) || t("printer.activeJobWarningSomeone"),
              }),
            )}
          </p>
          <p>{renderBoldMarkup(t(detailKey))}</p>
          <p>{t("printer.activeJobWarningFalsePositive")}</p>
          <p>{t("printer.activeJobWarningInstruction")}</p>
        </div>
      ),
      confirmText: t("printer.ignoreAndPrint"),
      cancelText: t("printer.warningBack"),
      onConfirm: () => {
        acknowledgedPrinterWarningsRef.current.add(warningKey);
        track.printerActiveWarningIgnored(printer.id, warningType);
        void submitPrint();
      },
      onCancel: () => {
        track.printerActiveWarningBack(printer.id, warningType);
        router("/printers");
      },
    });
  };

  if (!id) {
    return (
      <>
        {isJobsModalOpen && (
          <JobsModal onClose={() => setIsJobsModalOpen(false)} />
        )}
        <PrinterList onJobsClick={() => setIsJobsModalOpen(true)} />
      </>
    );
  }

  const checkingPrinter = printerLoading || (!!printer && (warningLoading || checkingBeforeSubmit));
  const submitBtnDisabled =
    !printer ||
    warningLoading ||
    checkingBeforeSubmit ||
    !hasDocument ||
    submitting ||
    duplex === "" ||
    (batchMode ? false : merging) ||
    (batchMode ? false : previewLoading);
  const submitBtnClass = `w-full flex justify-center items-center py-3.5 px-4 border border-transparent rounded-xl shadow-sm text-base font-medium text-white transition-all ${
    submitBtnDisabled
      ? "bg-blue-300 cursor-not-allowed"
      : "bg-blue-600 hover:bg-blue-700 active:bg-blue-800 hover:shadow"
  }`;

  const submitBtnContent = submitting ? (
    batchType === "doc" && batchProgress ? (
      <>
        <Loader2 className="w-5 h-5 mr-2 animate-spin" />
        {t("printer.submittingBatch", {
          current: batchProgress.current,
          total: batchProgress.total,
        })}
      </>
    ) : (
      <>
        <Loader2 className="w-5 h-5 mr-2 animate-spin" />
        {t("printer.submitting")}
      </>
    )
  ) : checkingPrinter ? (
    <>
      <Loader2 aria-hidden="true" className="w-5 h-5 mr-2 animate-spin" />
      {t(printerLoading ? "printer.loadingDetails" : "printer.checkingActiveJobs")}
    </>
  ) : (
    <>
      <PrinterIcon className="w-5 h-5 mr-2" />
      {t("printer.submit")}
    </>
  );

  return (
    <div className="min-h-[calc(100vh-5rem)] flex flex-col">
      <div className="max-w-6xl mx-auto px-4 sm:px-6 w-full pt-4 sm:pt-6 pb-24 lg:pb-4 flex flex-col">
        {manualDuplexHook && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
            <div className="bg-white rounded-2xl w-full max-w-md p-6 shadow-xl border border-gray-100 flex flex-col items-center">
              <div className="w-12 h-12 bg-blue-100 rounded-full flex items-center justify-center mb-4">
                <PrinterIcon className="w-6 h-6 text-blue-600" />
              </div>
              <h3 className="text-xl font-bold text-gray-900 mb-2">
                {t("printer.manualDuplexTitle")}
              </h3>
              <p className="text-gray-600 text-center mb-4">
                {t("printer.manualDuplexDesc")}
              </p>
              {timeLeft !== null && (
                <div className="text-sm font-medium text-orange-600 mb-6 bg-orange-50 px-3 py-1 rounded-full text-center flex items-center justify-center space-x-2">
                  <span>{t("printer.timeLeft")}</span>
                  <span>
                    {Math.max(0, Math.floor(timeLeft / 1000 / 60))}:
                    {Math.max(0, Math.floor((timeLeft / 1000) % 60))
                      .toString()
                      .padStart(2, "0")}
                  </span>
                </div>
              )}
              <div
                className={
                  canExtendManualDuplex
                    ? "grid w-full grid-cols-1 gap-3 sm:grid-cols-3"
                    : "grid w-full grid-cols-1 gap-3 sm:grid-cols-2"
                }
              >
                <button
                  onClick={handleCancelDuplex}
                  disabled={duplexActionInProgress}
                  className="py-3 px-4 rounded-xl border border-gray-300 font-medium text-gray-700 hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-gray-200 transition-colors disabled:opacity-50"
                >
                  {t("common.cancel")}
                </button>
                {canExtendManualDuplex && (
                  <button
                    onClick={handleExtendDuplex}
                    disabled={duplexActionInProgress}
                    className="py-3 px-4 rounded-xl border border-blue-200 bg-blue-50 text-blue-700 font-medium hover:bg-blue-100 focus:outline-none focus:ring-2 focus:ring-blue-200 transition-colors disabled:opacity-50 flex items-center justify-center"
                  >
                    {extendingDuplex ? (
                      <Loader2 className="w-5 h-5 animate-spin" />
                    ) : (
                      t("printer.extendDuplex")
                    )}
                  </button>
                )}
                <button
                  onClick={handleContinueDuplex}
                  disabled={duplexActionInProgress}
                  className="py-3 px-4 rounded-xl bg-blue-600 text-white font-medium hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500 transition-colors disabled:opacity-50 flex items-center justify-center"
                >
                  {submittingDuplex ? (
                    <Loader2 className="w-5 h-5 animate-spin" />
                  ) : (
                    t("common.continue")
                  )}
                </button>
              </div>
            </div>
          </div>
        )}
        {isJobsModalOpen && (
          <JobsModal onClose={() => setIsJobsModalOpen(false)} />
        )}
        <div className="flex justify-between items-center mb-4 shrink-0">
          <Link
            to="/printers"
            className="inline-flex items-center text-sm font-medium text-gray-500 hover:text-gray-900 transition-colors"
          >
            <ChevronLeft className="w-4 h-4 mr-1" />
            {t("printer.back")}
          </Link>
          <button
            onClick={() => setIsJobsModalOpen(true)}
            className="inline-flex items-center text-sm font-medium text-gray-700 bg-white border border-gray-200 shadow-sm hover:text-blue-600 hover:border-blue-300 hover:bg-blue-50 px-4 py-2 rounded-lg transition-all"
          >
            <ClipboardList className="w-4 h-4 mr-2" />
            {t("nav.history")}
          </button>
        </div>

        <div className="bg-white p-6 rounded-2xl border border-gray-200 shadow-sm mb-4 shrink-0">
          <div className="flex items-start space-x-4">
            <div className="p-3 bg-blue-50 rounded-xl">
              <PrinterIcon className="w-8 h-8 text-blue-600" />
            </div>
            <div>
              <h1 className="text-2xl font-bold text-gray-900">
                {printer?.name || id}
              </h1>
              {printerLoading && (
                <p role="status" className="mt-1 flex items-center gap-2 text-sm text-gray-500">
                  <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" />
                  {t("printer.loadingDetails")}
                </p>
              )}
              {error && (
                <div className="mt-1 text-sm text-red-700">
                  <p role="alert">{error}</p>
                  <button
                    type="button"
                    className="mt-1 font-medium underline"
                    onClick={() => {
                      setError(null);
                      setWarningLoading(true);
                      setRetryVersion((value) => value + 1);
                    }}
                  >
                    {t("common.retry")}
                  </button>
                </div>
              )}
              {printer && (printer.location || printer.model) && (
                <p className="text-gray-500 mt-1">
                  {[printer.location, printer.model].filter(Boolean).join(" • ")}
                </p>
              )}
              {printer?.description && (
                <p className="text-sm text-gray-400 mt-2">
                  {printer.description}
                </p>
              )}
            </div>
          </div>
        </div>

        <form
          id="print-form"
          onSubmit={handleSubmit}
          className="flex flex-col lg:flex-row gap-6 items-start"
        >
          <div className="w-full lg:w-1/2 flex flex-col">
            <div className="bg-white p-6 rounded-2xl border border-gray-200 shadow-sm flex flex-col">
              <h2 className="text-lg font-semibold text-gray-900 mb-4 shrink-0 flex items-center gap-2">
                <Settings className="w-5 h-5 text-gray-400" />
                {t("printer.document")}
              </h2>

              <div className="flex flex-col flex-1 min-h-0">
                <div className="flex border-b border-gray-200 mb-4 shrink-0">
                  <button
                    type="button"
                    onClick={() => handleTabSwitch("file")}
                    className={`flex-1 py-2.5 text-sm font-medium text-center border-b-2 transition-colors flex items-center justify-center gap-1.5 ${
                      sourceTab === "file"
                        ? "border-blue-600 text-blue-600"
                        : "border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300"
                    }`}
                  >
                    <Upload className="w-4 h-4" />
                    {t("printer.tabUploadFile")}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleTabSwitch("feishu")}
                    className={`flex-1 py-2.5 text-sm font-medium text-center border-b-2 transition-colors flex items-center justify-center gap-1.5 ${
                      sourceTab === "feishu"
                        ? "border-blue-600 text-blue-600"
                        : "border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300"
                    }`}
                  >
                    <span className="w-4 h-4 bg-current [mask-image:url(/feishu-logo.svg)] [mask-size:contain] [mask-repeat:no-repeat] [mask-position:center]" />
                    {t("printer.tabFeishu")}
                  </button>
                </div>

                {sourceTab === "file" ? (
                  <>
                    <div className="flex items-center justify-between mb-2 shrink-0">
                      <label className="text-sm font-medium text-gray-700">
                        {t("printer.selectFile")}{" "}
                        <span className="text-red-500">*</span>
                      </label>
                      <div className="flex items-center gap-3">
                        {batchMode && (
                          <button
                            type="button"
                            onClick={clearBatchFiles}
                            className="text-xs text-gray-400 hover:text-red-500 transition-colors"
                          >
                            {t("common.clear")}
                          </button>
                        )}
                        <label className="flex items-center gap-1.5 cursor-pointer select-none">
                          <span className="text-xs text-gray-500">
                            {t("printer.batchToggle")}
                          </span>
                          <input
                            type="checkbox"
                            checked={batchMode}
                            onChange={toggleBatchMode}
                            className="w-4 h-4 text-blue-600 rounded border-gray-300 focus:ring-blue-500"
                          />
                        </label>
                      </div>
                    </div>

                    {batchType === "image" ? (
                      <BatchFileList
                        batchType="image"
                        files={imageFiles}
                        onReorder={setImageFiles}
                        onReplace={handleReplaceImage}
                        onDelete={handleDeleteImage}
                        onAdd={handleAddImages}
                        limitReached={imageFiles.length >= MAX_IMAGES}
                        allowDocReplace={imageFiles.length === 1}
                      />
                    ) : batchType === "doc" ? (
                      <BatchFileList
                        batchType="doc"
                        files={batchFiles}
                        onReorder={setBatchFiles}
                        onReplace={handleReplaceBatchFile}
                        onDelete={handleDeleteBatchFile}
                        onAdd={handleAddBatchFiles}
                        limitReached={batchFiles.length >= MAX_BATCH_FILES}
                        accept={acceptValue}
                        supportedExts={supportedFileTypes}
                        selectedIndex={previewIndex}
                        onSelect={setPreviewIndex}
                      />
                    ) : batchMode ? (
                      <BatchFileList
                        batchType={null}
                        files={[]}
                        onReorder={() => {}}
                        onReplace={() => {}}
                        onDelete={() => {}}
                        onAdd={handleBatchAdd}
                        limitReached={false}
                        accept={acceptValue}
                        supportedExts={supportedFileTypes}
                      />
                    ) : (
                      <div
                        className={`group border-2 border-dashed rounded-xl p-8 text-center transition-colors cursor-pointer
                        ${isDragging ? "border-blue-500 bg-blue-50" : file ? "border-green-300 bg-green-50 hover:border-blue-400 hover:bg-blue-50" : "border-gray-300 hover:border-blue-400 hover:bg-blue-50 bg-gray-50"}`}
                        onClick={() => fileInputRef.current?.click()}
                        onDragEnter={handleDragEnter}
                        onDragOver={handleDragOver}
                        onDragLeave={handleDragLeave}
                        onDrop={handleDrop}
                      >
                        <input
                          type="file"
                          aria-label={t("printer.tabUploadFile")}
                          accept={acceptValue}
                          multiple
                          className="hidden"
                          ref={fileInputRef}
                          onChange={handleFileChange}
                        />
                        {file ? (
                          <div className="flex flex-col items-center pointer-events-none">
                            <FileText
                              className={`w-10 h-10 mb-3 transition-colors ${isDragging ? "text-blue-500" : "text-green-600 group-hover:text-blue-500"}`}
                            />
                            <span
                              className={`font-medium transition-colors ${isDragging ? "text-blue-700" : "text-green-800 group-hover:text-blue-700"}`}
                            >
                              {file.name}
                            </span>
                            <span
                              className={`text-xs mt-1 transition-colors ${isDragging ? "text-blue-600" : "text-green-600 group-hover:text-blue-600"}`}
                            >
                              {(file.size / 1024 / 1024).toFixed(2)} MB
                            </span>
                            <button
                              type="button"
                              className={`mt-3 text-xs underline pointer-events-auto transition-colors ${isDragging ? "text-blue-600" : "text-green-600 group-hover:text-blue-600"}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setFile(null);
                                setPreviewVersion(0);
                                if (fileInputRef.current)
                                  fileInputRef.current.value = "";
                              }}
                            >
                              {t("printer.changeFile")}
                            </button>
                          </div>
                        ) : (
                          <div className="flex flex-col items-center pointer-events-none">
                            <UploadCloud
                              className={`w-10 h-10 mb-3 transition-colors ${isDragging ? "text-blue-500" : "text-gray-400 group-hover:text-blue-500"}`}
                            />
                            <span
                              className={`font-medium transition-colors ${isDragging ? "text-blue-600" : "text-gray-600 group-hover:text-blue-600"}`}
                            >
                              {t("printer.tapToSelectWithTypes")}
                            </span>
                            <span className="text-xs text-gray-400 mt-1">
                              {supportedTypesText}
                            </span>
                          </div>
                        )}
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    <div className="flex items-center gap-2 mb-2 shrink-0">
                      <label className="text-sm font-medium text-gray-700">
                        {t("printer.feishuUrlLabel")}{" "}
                        <span className="text-red-500">*</span>
                      </label>
                      {feishuUrl && (
                        <button
                          type="button"
                          onClick={handleRefreshPreview}
                          disabled={previewLoading}
                          aria-label={t("printer.refreshPreview")}
                          className="ml-auto inline-flex items-center justify-center w-8 h-8 rounded-full text-gray-400 hover:text-blue-600 hover:bg-blue-50 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          <RefreshCw
                            className={`w-4 h-4 ${previewLoading ? "animate-spin" : ""}`}
                          />
                        </button>
                      )}
                    </div>
                    <div className="relative">
                      <input
                        type="url"
                        value={feishuUrl}
                        onChange={handleFeishuUrlChange}
                        placeholder={t("printer.feishuUrlPlaceholder")}
                        className={`w-full px-4 py-2 border rounded-xl focus:ring-2 focus:outline-none transition-shadow ${isInFeishu() && feishuUrl ? "pr-20" : "pr-12"} ${
                          feishuUrlError
                            ? "border-red-300 focus:ring-red-500 focus:border-red-500 bg-red-50"
                            : "border-gray-300 focus:ring-blue-500 focus:border-blue-500"
                        }`}
                      />
                      {isInFeishu() && showDocPickerGuide && (
                        <div
                          className={`absolute z-10 animate-fade-in flex items-center ${feishuUrl ? "right-20" : "right-12"}`}
                          style={{ top: "50%", transform: "translateY(-50%)" }}
                        >
                          <div className="bg-gray-800 text-white text-xs px-3 py-1.5 rounded-lg shadow-lg whitespace-nowrap flex items-center gap-2">
                            {t("printer.feishuDocPickerGuide")}
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                dismissDocPickerGuide();
                              }}
                              className="text-gray-400 hover:text-white transition-colors"
                              aria-label="Close"
                            >
                              <svg
                                width="12"
                                height="12"
                                viewBox="0 0 16 16"
                                fill="none"
                              >
                                <path
                                  d="M4.22 4.22a.75.75 0 0 1 1.06 0L8 6.94l2.72-2.72a.75.75 0 1 1 1.06 1.06L9.06 8l2.72 2.72a.75.75 0 1 1-1.06 1.06L8 9.06l-2.72 2.72a.75.75 0 1 1-1.06-1.06L6.94 8 4.22 5.28a.75.75 0 0 1 0-1.06z"
                                  fill="currentColor"
                                />
                              </svg>
                            </button>
                          </div>
                          <div className="w-0 h-0 border-t-4 border-b-4 border-l-4 border-t-transparent border-b-transparent border-l-gray-800" />
                        </div>
                      )}
                      {isInFeishu() && (
                        <button
                          type="button"
                          onClick={handleOpenDocPicker}
                          disabled={pickerLoading || previewLoading}
                          aria-label={t("printer.feishuPickDoc")}
                          className={`absolute flex items-center justify-center w-7 h-7 rounded-full transition-colors text-blue-500 hover:bg-blue-50 disabled:opacity-50 disabled:cursor-not-allowed ${feishuUrl ? "right-10" : "right-2"}`}
                          style={{ top: "50%", transform: "translateY(-50%)" }}
                        >
                          {pickerLoading ? (
                            <Loader2 className="w-4 h-4 animate-spin" />
                          ) : (
                            <FolderOpen className="w-4 h-4" />
                          )}
                        </button>
                      )}
                      {feishuUrl && (
                        <button
                          type="button"
                          aria-label={t("common.clear") || "Clear"}
                          className="absolute right-2 flex items-center justify-center w-7 h-7 rounded-full transition-colors text-gray-400 hover:bg-red-500/70 hover:text-white"
                          style={{ top: "50%", transform: "translateY(-50%)" }}
                          onClick={() => setFeishuUrl("")}
                          tabIndex={-1}
                        >
                          <svg
                            width="16"
                            height="16"
                            viewBox="0 0 16 16"
                            fill="none"
                            xmlns="http://www.w3.org/2000/svg"
                          >
                            <path
                              d="M4.22 4.22a.75.75 0 0 1 1.06 0L8 6.94l2.72-2.72a.75.75 0 1 1 1.06 1.06L9.06 8l2.72 2.72a.75.75 0 1 1-1.06 1.06L8 9.06l-2.72 2.72a.75.75 0 1 1-1.06-1.06L6.94 8 4.22 5.28a.75.75 0 0 1 0-1.06z"
                              fill="currentColor"
                            />
                          </svg>
                        </button>
                      )}
                    </div>
                    {feishuUrlError && (
                      <p className="mt-1 text-xs text-red-600">
                        {feishuUrlError}
                      </p>
                    )}
                    {previewLoading && sourceTab === "feishu" && (
                      <p className="mt-2 text-xs text-gray-500 flex items-center">
                        <Loader2 className="w-3 h-3 mr-1 animate-spin" />
                        {t("printer.feishuPreviewLoading")}
                      </p>
                    )}
                  </>
                )}
              </div>

              <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 mt-6 shrink-0">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">
                    {t("printer.copies")}
                  </label>
                  <input
                    type="number"
                    min="1"
                    max="100"
                    value={copies}
                    onChange={(e) => setCopies(parseInt(e.target.value) || 1)}
                    className="w-full px-4 py-2 border border-gray-300 rounded-xl focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none transition-shadow"
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">
                    {t("printer.scale")}
                  </label>
                  <div className="relative">
                    <input
                      type="number"
                      min={MIN_SCALE}
                      max={MAX_SCALE}
                      value={Number.isNaN(scale) ? "" : scale}
                      onChange={(e) => {
                        const value = e.target.value.trim();
                        setScale(value ? parseInt(value, 10) : NaN);
                      }}
                      className={`w-full px-4 py-2 pr-10 border rounded-xl focus:ring-2 focus:outline-none transition-shadow ${
                        scaleError
                          ? "border-red-300 focus:ring-red-500 focus:border-red-500 bg-red-50"
                          : "border-gray-300 focus:ring-blue-500 focus:border-blue-500"
                      }`}
                    />
                    <span className="absolute right-4 top-1/2 -translate-y-1/2 text-sm text-gray-400">
                      %
                    </span>
                  </div>
                  {scaleError && (
                    <p className="mt-1 text-xs text-red-600">{scaleError}</p>
                  )}
                </div>

                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">
                    {t("printer.collate")}
                  </label>
                  <Select
                    options={[
                      {
                        value: "true",
                        label: `${t("printer.yes")} (1,2,3...1,2,3)`,
                      },
                      {
                        value: "false",
                        label: `${t("printer.no")} (1,1...2,2...)`,
                      },
                    ]}
                    value={collate}
                    onChange={setCollate}
                    className="w-full px-4 py-2.5 rounded-xl"
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">
                    {t("printer.pageSet") || "Page Set"}
                  </label>
                  <Select
                    options={[
                      {
                        value: "all",
                        label: t("printer.pageSetAll") || "All Pages",
                      },
                      {
                        value: "odd",
                        label: t("printer.pageSetOdd") || "Odd Pages",
                      },
                      {
                        value: "even",
                        label: t("printer.pageSetEven") || "Even Pages",
                      },
                      {
                        value: "custom",
                        label: t("printer.pageSetCustom") || "Custom",
                      },
                    ]}
                    value={pageSet}
                    onChange={(value) => setPageSet(value as PageSet)}
                    className="w-full px-4 py-2.5 rounded-xl"
                  />
                </div>
              </div>

              {pageSet === "custom" && (
                <div className="mt-6">
                  <label className="block text-sm font-medium text-gray-700 mb-2">
                    {t("printer.pageRange")}
                  </label>
                  <input
                    type="text"
                    value={pages}
                    onChange={handlePagesChange}
                    placeholder={t("printer.pageRangePlaceholder")}
                    className={`w-full px-4 py-2 border rounded-xl focus:ring-2 focus:outline-none transition-shadow ${
                      pagesError
                        ? "border-red-300 focus:ring-red-500 focus:border-red-500 bg-red-50"
                        : "border-gray-300 focus:ring-blue-500 focus:border-blue-500"
                    }`}
                  />
                  {pagesError && (
                    <p className="mt-1 text-xs text-red-600">{pagesError}</p>
                  )}
                  {previewPageCount && (
                    <p className="mt-1 text-xs text-gray-500">
                      {t("printer.totalPages", { count: previewPageCount })}
                    </p>
                  )}
                  <p className="mt-1 text-xs text-gray-500">
                    {t("printer.pageRangeHelp")}
                  </p>
                </div>
              )}

              <div className="mt-6">
                <label className="block text-sm font-medium text-gray-700 mb-2">
                  {t("printer.nup")}
                </label>
                <div className="flex gap-3">
                  {([1, 2, 4, 6] as const).map((val) => {
                    const cols = val === 6 ? 3 : val === 1 ? 1 : 2;
                    const rows = val === 2 ? 1 : 2;
                    const selected = nup === val;
                    return (
                      <label
                        key={val}
                        className={`flex-1 flex flex-col items-center py-3 px-2 border rounded-xl cursor-pointer transition-all ${
                          isNupDisabled ? "opacity-50 cursor-not-allowed" : ""
                        } ${selected ? "border-blue-500 bg-blue-50 shadow-sm" : "border-gray-200 hover:bg-gray-50 hover:border-gray-300"}`}
                      >
                        <input
                          type="radio"
                          name="nup"
                          value={val}
                          checked={selected}
                          onChange={() => !isNupDisabled && setNup(val)}
                          disabled={isNupDisabled}
                          className="sr-only"
                        />
                        <svg
                          width="40"
                          height="52"
                          viewBox="0 0 40 52"
                          className="mb-1.5"
                        >
                          <rect
                            x="1"
                            y="1"
                            width="38"
                            height="50"
                            rx="2.5"
                            fill="white"
                            stroke={selected ? "#3b82f6" : "#d1d5db"}
                            strokeWidth="1.2"
                          />
                          {val === 1 ? (
                            <rect
                              x="4"
                              y="4"
                              width="32"
                              height="44"
                              rx="1"
                              fill={selected ? "#dbeafe" : "#f3f4f6"}
                            />
                          ) : (
                            <>
                              {cols > 1 &&
                                Array.from({ length: cols - 1 }).map((_, i) => (
                                  <line
                                    key={`v-${i}`}
                                    x1={1 + ((i + 1) * 38) / cols}
                                    y1="1"
                                    x2={1 + ((i + 1) * 38) / cols}
                                    y2="51"
                                    stroke={selected ? "#93c5fd" : "#e5e7eb"}
                                    strokeWidth="0.6"
                                  />
                                ))}
                              {rows > 1 &&
                                Array.from({ length: rows - 1 }).map((_, i) => (
                                  <line
                                    key={`h-${i}`}
                                    x1="1"
                                    y1={1 + ((i + 1) * 50) / rows}
                                    x2="39"
                                    y2={1 + ((i + 1) * 50) / rows}
                                    stroke={selected ? "#93c5fd" : "#e5e7eb"}
                                    strokeWidth="0.6"
                                  />
                                ))}
                              <rect
                                x="1.5"
                                y="1.5"
                                width={38 / cols - 2}
                                height={50 / rows - 2}
                                rx="1"
                                fill={selected ? "#dbeafe" : "#f3f4f6"}
                              />
                            </>
                          )}
                        </svg>
                        <span
                          className={`text-xs font-medium ${selected ? "text-blue-700" : "text-gray-500"}`}
                        >
                          {val === 1
                            ? t("printer.nupOff")
                            : t("printer.nupValue", { n: val })}
                        </span>
                      </label>
                    );
                  })}
                </div>

                {nup > 1 && (
                  <div className="mt-6">
                    <label className="block text-sm font-medium text-gray-700 mb-2">
                      {t("printer.nupDirection")}
                    </label>
                    <div className="flex gap-4">
                      <label
                        className={`flex-1 flex items-center py-2 px-3 border rounded-xl cursor-pointer transition-colors ${nupDirection === "horizontal" ? "border-blue-500 bg-blue-50" : "border-gray-200 hover:bg-gray-50"}`}
                      >
                        <input
                          type="radio"
                          name="nupDirection"
                          value="horizontal"
                          checked={nupDirection === "horizontal"}
                          onChange={() => setNupDirection("horizontal")}
                          className="w-4 h-4 text-blue-600 border-gray-300 focus:ring-blue-500"
                        />
                        <ArrowLeftRight className="w-4 h-4 ml-2 text-gray-400" />
                        <span className="ml-2 text-sm font-medium text-gray-900">
                          {t("printer.nupHorizontal")}
                        </span>
                      </label>
                      <label
                        className={`flex-1 flex items-center py-2 px-3 border rounded-xl cursor-pointer transition-colors ${nupDirection === "vertical" ? "border-blue-500 bg-blue-50" : "border-gray-200 hover:bg-gray-50"}`}
                      >
                        <input
                          type="radio"
                          name="nupDirection"
                          value="vertical"
                          checked={nupDirection === "vertical"}
                          onChange={() => setNupDirection("vertical")}
                          className="w-4 h-4 text-blue-600 border-gray-300 focus:ring-blue-500"
                        />
                        <ArrowUpDown className="w-4 h-4 ml-2 text-gray-400" />
                        <span className="ml-2 text-sm font-medium text-gray-900">
                          {t("printer.nupVertical")}
                        </span>
                      </label>
                    </div>
                  </div>
                )}
              </div>

              <div className="mt-6">
                <label className="block text-sm font-medium text-gray-700 mb-2">
                  {t("common.duplex")} <span className="text-red-500">*</span>
                </label>
                <div className="grid grid-cols-3 gap-3">
                  <label
                    className={`flex flex-col items-center justify-center py-3 px-3 border rounded-xl cursor-pointer transition-colors ${duplex === "off" ? "border-blue-500 bg-blue-50" : "border-gray-200 hover:bg-gray-50"}`}
                  >
                    <input
                      type="radio"
                      name="duplex"
                      value="off"
                      checked={duplex === "off"}
                      onChange={() => setDuplex("off")}
                      className="sr-only"
                    />
                    <FileIcon className="w-5 h-5 text-gray-400 mb-1" />
                    <span className="text-sm font-medium text-gray-900">
                      {t("printer.simplex")}
                    </span>
                  </label>

                  <label
                    className={`flex flex-col items-center justify-center py-3 px-3 border rounded-xl cursor-pointer transition-colors ${duplex === "long-edge" ? "border-blue-500 bg-blue-50" : "border-gray-200 hover:bg-gray-50"} ${cannotUseDuplex ? "opacity-50 cursor-not-allowed" : ""}`}
                  >
                    <input
                      type="radio"
                      name="duplex"
                      value="long-edge"
                      checked={duplex === "long-edge"}
                      onChange={() => setDuplex("long-edge")}
                      disabled={
                        cannotUseDuplex
                      }
                      className="sr-only"
                    />
                    <SquareCenterlineDashedHorizontal className="w-5 h-5 text-gray-400 mb-1" />
                    <span className="text-sm font-medium text-gray-900">
                      {t("printer.longEdge")}
                    </span>
                    {printer && printer.duplex_mode !== "off" && (
                      <span className="text-xs text-gray-500 mt-0.5">
                        {t(printer.duplex_mode === "auto" ? "printer.auto" : "printer.manual")}
                      </span>
                    )}
                  </label>

                  <label
                    className={`flex flex-col items-center justify-center py-3 px-3 border rounded-xl cursor-pointer transition-colors ${duplex === "short-edge" ? "border-blue-500 bg-blue-50" : "border-gray-200 hover:bg-gray-50"} ${cannotUseDuplex ? "opacity-50 cursor-not-allowed" : ""}`}
                  >
                    <input
                      type="radio"
                      name="duplex"
                      value="short-edge"
                      checked={duplex === "short-edge"}
                      onChange={() => setDuplex("short-edge")}
                      disabled={
                        cannotUseDuplex
                      }
                      className="sr-only"
                    />
                    <SquareCenterlineDashedVertical className="w-5 h-5 text-gray-400 mb-1" />
                    <span className="text-sm font-medium text-gray-900">
                      {t("printer.shortEdge")}
                    </span>
                    {printer && printer.duplex_mode !== "off" && (
                      <span className="text-xs text-gray-500 mt-0.5">
                        {t(printer.duplex_mode === "auto" ? "printer.auto" : "printer.manual")}
                      </span>
                    )}
                  </label>
                </div>
                {isDuplexDisabled && (
                  <p className="mt-2 text-xs text-gray-500">
                    {t("printer.duplexDisabledForSinglePage")}
                  </p>
                )}
              </div>

              <div className="hidden lg:block mt-auto">
                <div className="mt-6 pt-4 border-t border-gray-200">
                  <button
                    type="submit"
                    disabled={submitBtnDisabled}
                    className={submitBtnClass}
                  >
                    {submitBtnContent}
                  </button>
                </div>
              </div>
            </div>
          </div>

          {/* Right Column */}
          <div
            className={`w-full lg:w-1/2 flex flex-col ${!hasDocument ? "hidden lg:flex" : ""}`}
          >
            <div className="bg-white rounded-2xl border border-gray-200 shadow-sm flex flex-col h-[calc(100vh-21rem)] min-h-[400px] overflow-hidden">
              <div className="flex items-center justify-between px-6 pt-6 pb-4 shrink-0">
                <h2 className="text-lg font-semibold text-gray-900 flex items-center gap-2">
                  <FileText className="w-5 h-5 text-gray-400" />
                  {merging ? t("printer.merging") : t("printer.preview")}
                </h2>
                {hasDocument && previewError && (
                  <button
                    type="button"
                    onClick={() => setPreviewVersion((v) => v + 1)}
                    className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-gray-200 text-gray-600 transition-colors hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700"
                    aria-label={t("printer.retryPreview")}
                    title={t("printer.retryPreview")}
                  >
                    <RefreshCw className="h-4 w-4" />
                  </button>
                )}
                {hasDocument &&
                  !previewError &&
                  previewPdfUrl &&
                  !previewLoading && (
                    <button
                      type="button"
                      onClick={handleDownloadPreview}
                      className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-gray-200 text-gray-600 transition-colors hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700"
                      aria-label={t("printer.downloadFile")}
                      title={t("printer.downloadFile")}
                    >
                      <Download className="h-4 w-4" />
                    </button>
                  )}
              </div>

              {batchType === "doc" && (
                <div className="px-6 py-2 bg-blue-50 border-b border-blue-100 shrink-0">
                  <p className="text-xs text-blue-600">
                    {t("printer.batchFilesTitle")}:{" "}
                    {t("printer.fileCount", { count: batchFiles.length })}
                  </p>
                </div>
              )}

              <DocumentPreview
                images={
                  !hasDocument
                    ? []
                    : selectedPages
                      ? selectedPages
                          .map((p) => previewImages[p - 1])
                          .filter(Boolean)
                      : previewImages
                }
                loading={previewLoading || merging}
                error={previewError}
                onMorePages={!selectedPages && previewImages.length < (previewPageCount ?? 0) ? loadMorePreview : undefined}
                nup={nup === 1 ? undefined : nup}
                nupDirection={nupDirection}
                pageDimensions={selectedPages
                  ? selectedPages.filter((p) => previewImages[p - 1]).map((p) => pageDimensions[p - 1])
                  : pageDimensions}
                scale={scale}
                fallbackNode={
                  <div className="flex-1 flex flex-col items-center justify-center text-gray-400 gap-2">
                    <FileText className="w-12 h-12 opacity-20" />
                    <p className="text-sm">{t("printer.previewEmpty")}</p>
                  </div>
                }
              />
            </div>
          </div>
        </form>

        {/* Mobile floating submit button */}
        <div className="lg:hidden fixed bottom-0 left-0 right-0 z-30 p-4 bg-white border-t border-gray-200 shadow-lg">
          <button
            form="print-form"
            type="submit"
            disabled={submitBtnDisabled}
            className={submitBtnClass}
          >
            {submitBtnContent}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function PrinterPage() {
  const [searchParams] = useSearchParams();
  const id = searchParams.get("id");
  return (
    <Suspense
      fallback={
        <div className="flex justify-center p-12">
          <Loader2 className="w-8 h-8 animate-spin text-blue-500" />
        </div>
      }
    >
      <PrinterContent key={id ?? ""} id={id} />
    </Suspense>
  );
}
