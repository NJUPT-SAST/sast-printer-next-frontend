import axios from "axios";
import "./analytics";

const secretKey = /^(?:authorization|cookie|setcookie|password|secret|appsecret|clientsecret|accesstoken|refreshtoken|useraccesstoken|tenantaccesstoken|appaccesstoken|token|codeverifier|previewid|duplexhook|hookurl|openid|userid|unionid|filename|filepath|filecontent|email|phone)$/i;
const maxPartLength = 400;
const maxParts = 20;

function redactText(value: string): string {
  return value
    .replace(/https?:\/\/[^\s"'<>]+/gi, (url) => {
      try {
        const parsed = new URL(url);
        return parsed.origin + "/[redacted]";
      } catch {
        return "[redacted-url]";
      }
    })
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;"']+/gi, "[redacted-authorization]")
    .replace(/\b(?:access[_-]?token|refresh[_-]?token|client[_-]?secret|app[_-]?secret|password|cookie|code[_-]?verifier)\s*[:=]\s*["']?[^\s,;"']+/gi, "[redacted-credential]")
    .replace(/\b(?:u|t|a|ou|on)_[A-Za-z0-9_-]{12,}\b/g, "[redacted-id]")
    .replace(/\/manual-duplex-hooks\/[^/\s"'<>]+/gi, "/manual-duplex-hooks/[redacted]");
}

function errorRoute(baseURL: string, url: string): string {
  const path = url.split(/[?#]/, 1)[0];
  if (baseURL.startsWith("/sane-api")) {
    if (/^\/files\//.test(path)) return "/sane-api/files/:name";
    return /^\/(?:files|context|scan)$/.test(path) ? "/sane-api" + path : "/sane-api/other";
  }
  if (/^\/printers\/[^/]+\/active-job-warning$/.test(path)) return "/api/printers/:id/active-job-warning";
  if (/^\/printers\/[^/]+$/.test(path)) return "/api/printers/:id";
  if (/^\/manual-duplex-hooks\/[^/]+\/(continue|cancel|extend)$/.test(path)) {
    return "/api/manual-duplex-hooks/:token/" + path.split("/").pop();
  }
  if (/^\/jobs\/(?:preview(?:\/feishu)?|feishu|supported-file-types)$/.test(path)) return "/api" + path;
  if (/^\/jobs\/[^/]+$/.test(path)) return "/api/jobs/:id";
  if (/^\/(?:printers|jobs|auth\/session|auth\/config(?:\/(?:authorize-url|code-login|jssdk-config))?)$/.test(path)) return "/api" + path;
  return "/api/other";
}

export async function reportApiError(error: unknown): Promise<void> {
  try {
    if (typeof window === "undefined" || !window.umami || !axios.isAxiosError(error) || axios.isCancel(error)) return;
    const status = error.response?.status;
    const route = errorRoute(error.config?.baseURL ?? "", error.config?.url ?? "");
    if (status === 401 && route === "/api/auth/session") return;
    const event: Record<string, string | number | boolean> = {
      route,
      method: error.config?.method?.toUpperCase() ?? "UNKNOWN",
      http_status: status ?? 0,
      error_type: status ? "http" : error.code === "ECONNABORTED" || error.code === "ETIMEDOUT" ? "timeout" : "network",
    };
    const id = error.response?.headers?.["x-request-id"];
    if (typeof id === "string" && /^[a-f0-9]{32}$/i.test(id)) event.request_id = id;
    let body: unknown = error.response?.data;
    if (typeof Blob !== "undefined" && body instanceof Blob) {
      if (body.size <= 64 * 1024) body = await body.text();
      else { body = undefined; event.response_omitted = true; }
    }
    if (typeof body === "string") {
      try { body = JSON.parse(body); } catch { body = undefined; }
    }
    if (body !== null && typeof body === "object") {
      const json = JSON.stringify(body, (key, value) => {
        if (secretKey.test(key.replace(/[_-]/g, ""))) return "[redacted]";
        return typeof value === "string" ? redactText(value) : value;
      });
      const parts = Array.from(json);
      event.response_truncated = parts.length > maxPartLength * maxParts;
      for (let i = 0; i < Math.min(parts.length, maxPartLength * maxParts); i += maxPartLength) {
        const key = i === 0 ? "response_json" : "response_json_" + String(i / maxPartLength + 1).padStart(2, "0");
        event[key] = parts.slice(i, i + maxPartLength).join("");
      }
      const code = (body as Record<string, unknown>).error_code;
      if (typeof code === "string" && /^[a-z0-9_]{1,80}$/.test(code)) event.error_code = code;
    }
    await Promise.resolve(window.umami.track("api:error", event));
  } catch {
    // Telemetry is best-effort and must not change API behavior.
  }
}
