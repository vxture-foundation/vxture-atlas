/**
 * Provider authentication and failure mapping across the real HTTP boundary.
 * @package @atlas/service
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-11-30
 */
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PlatformS2sTokenProvider } from "../platform/platform-s2s-token";
import { OperationsPlatformClient } from "./operations-platform.client";

// ============================================================================
// Bind a real ephemeral endpoint; never send credentials outside loopback.
// ============================================================================
let server: Server | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
});
async function endpoint(status: number, body: string): Promise<string> {
  server = createServer(async (req, res) => {
    for await (const _chunk of req) {
      /* Drain a real request. */
    }
    res.writeHead(status, { "content-type": "application/json" });
    res.end(body);
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing fixture address");
  return `http://127.0.0.1:${address.port}`;
}
function bearer(): void {
  vi.spyOn(PlatformS2sTokenProvider.prototype, "mode").mockReturnValue(
    "bearer",
  );
  vi.spyOn(PlatformS2sTokenProvider.prototype, "bearerToken").mockResolvedValue(
    "fixture-reporter",
  );
}
describe("operations platform HTTP", () => {
  it("requires an explicitly configured bearer profile", async () => {
    vi.stubEnv("PLATFORM_API_URL", "");
    await expect(
      new OperationsPlatformClient().request("begin", {}),
    ).rejects.toMatchObject({ response: { code: "PROVIDER_UNAVAILABLE" } });
    vi.stubEnv("PLATFORM_API_URL", "http://127.0.0.1");
    vi.spyOn(PlatformS2sTokenProvider.prototype, "mode").mockReturnValue(
      "header",
    );
    await expect(
      new OperationsPlatformClient().request("begin", {}),
    ).rejects.toThrow("configured delegated-reporter");
  });
  it("sends authenticated GET/POST requests and preserves command headers", async () => {
    bearer();
    let seen: unknown;
    server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += String(chunk);
      seen = {
        method: req.method,
        path: req.url,
        auth: req.headers.authorization,
        key: req.headers["idempotency-key"],
        body,
      };
      res.setHeader("content-type", "application/json");
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) =>
      server!.listen(0, "127.0.0.1", resolve),
    );
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Missing listener");
    vi.stubEnv("PLATFORM_API_URL", `http://127.0.0.1:${addr.port}/`);
    expect(await new OperationsPlatformClient().request("receipt")).toEqual({
      ok: true,
    });
    expect(seen).toMatchObject({
      method: "GET",
      path: "/usage/operations/receipt",
      auth: "Bearer fixture-reporter",
      body: "",
    });
    await new OperationsPlatformClient().request(
      "begin",
      { call: "bound" },
      { "idempotency-key": "stable-key" },
    );
    expect(seen).toMatchObject({
      method: "POST",
      key: "stable-key",
      body: '{"call":"bound"}',
    });
  });
  it.each([
    [409, '{"code":"OPS_QUOTA_EXHAUSTED"}', "QUOTA_EXCEEDED"],
    [403, '{"code":"OPS_POLICY_DENIED"}', "NOT_ENTITLED"],
    [400, "invalid-json", "NOT_ENTITLED"],
    [503, '{"code":"OPS_UNAVAILABLE"}', "PROVIDER_UNAVAILABLE"],
  ])(
    "maps HTTP %s without converting refusal into successful accounting",
    async (status, body, code) => {
      bearer();
      vi.stubEnv("PLATFORM_API_URL", await endpoint(status, body));
      await expect(
        new OperationsPlatformClient().request("begin", {}),
      ).rejects.toMatchObject({ response: { code } });
    },
  );
  it("fails closed when reporter minting or network fails", async () => {
    bearer();
    vi.stubEnv("PLATFORM_API_URL", await endpoint(200, "{}"));
    vi.spyOn(
      PlatformS2sTokenProvider.prototype,
      "bearerToken",
    ).mockRejectedValue(new Error("Mint unavailable"));
    await expect(
      new OperationsPlatformClient().request("begin", {}),
    ).rejects.toThrow("unreachable");
  });
});
