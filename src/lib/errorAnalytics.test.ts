// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import MockAdapter from "axios-mock-adapter";
import { createApiClient } from "./utils";

afterEach(() => { delete window.umami; });

it("reports the API JSON including nested values and request ID", async () => {
  const track = vi.fn();
  window.umami = { track };
  const client = createApiClient("/api");
  const mock = new MockAdapter(client);
  const body = { error: "export failed", error_code: "feishu_export_failed", details: "upstream code=123", diagnostic: { retry: false } };
  const requestID = "ab".repeat(16);
  mock.onPost("/jobs/preview/feishu").reply(503, body, { "x-request-id": requestID });
  await expect(client.post("/jobs/preview/feishu")).rejects.toBeDefined();
  expect(track).toHaveBeenCalledOnce();
  expect(track).toHaveBeenCalledWith("api:error", expect.objectContaining({
    route: "/api/jobs/preview/feishu", method: "POST", http_status: 503,
    request_id: requestID, response_json: JSON.stringify(body), error_code: body.error_code,
  }));
});

it("reports a JSON blob and removes credentials", async () => {
  const track = vi.fn();
  window.umami = { track };
  const client = createApiClient("/api");
  const mock = new MockAdapter(client);
  const body = { error: "bad request", access_token: "fake-value", details: "Bearer fake-credential" };
  const blob = new Blob([JSON.stringify(body)], { type: "application/json" });
  mock.onPost("/jobs/preview").reply(400, blob);
  await expect(client.post("/jobs/preview", {}, { responseType: "blob" })).rejects.toBeDefined();
  await vi.waitFor(() => expect(track).toHaveBeenCalledOnce());
  const event = track.mock.calls[0][1];
  expect(JSON.parse(event.response_json)).toEqual({
    error: "bad request", access_token: "[redacted]", details: "[redacted-authorization]",
  });
});

it("ignores the initial unauthenticated session probe and successful retry", async () => {
  const track = vi.fn();
  window.umami = { track };
  const client = createApiClient("/api");
  const mock = new MockAdapter(client);
  mock.onGet("/auth/session").reply(401, { error: "unauthenticated" });
  await expect(client.get("/auth/session")).rejects.toBeDefined();
  mock.onGet("/printers").replyOnce(401).onGet("/printers").reply(200, {});
  await expect(client.get("/printers")).resolves.toBeDefined();
  expect(track).not.toHaveBeenCalled();
});
