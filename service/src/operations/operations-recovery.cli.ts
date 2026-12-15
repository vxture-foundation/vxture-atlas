/**
 * Explicit plan/apply entry point for original operations facts, separate from HTTP.
 * @package @atlas/service
 * @layer Domain
 * @category cli
 * @author AI-Generated
 * @date 2026-12-15
 */
import { readFile, stat } from "node:fs/promises";
import {
  OperationsRecovery,
  parseRecoveryReferences,
} from "./operations-recovery";

// ============================================================================
// Default mode is read-only. Apply requires the exact independently reviewed hash.
// ============================================================================
export async function runOperationsRecovery(args: string[]): Promise<void> {
  if (args.length === 1 && args[0] === "--help") {
    console.log(
      "Usage: node dist/operations-recovery.cjs --manifest FILE [--apply --expected-plan-sha256 SHA256]",
    );
    return;
  }
  let manifest: string | undefined,
    expected: string | undefined,
    apply = false;
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (seen.has(flag)) throw new Error("Duplicate argument");
    seen.add(flag);
    if (flag === "--apply") {
      apply = true;
      continue;
    }
    if (
      !["--manifest", "--expected-plan-sha256"].includes(flag) ||
      !args[i + 1] ||
      args[i + 1]!.startsWith("--")
    )
      throw new Error("Invalid argument");
    const value = args[++i]!;
    if (flag === "--manifest") manifest = value;
    else expected = value;
  }
  if (
    !manifest ||
    (apply
      ? !expected || !/^[0-9a-f]{64}$/.test(expected)
      : expected !== undefined)
  )
    throw new Error("Manifest and explicit apply hash required");
  const info = await stat(manifest);
  if (!info.isFile() || info.size > 65536)
    throw new Error("Manifest must be a bounded regular JSON file");
  const references = parseRecoveryReferences(
    JSON.parse(await readFile(manifest, "utf8")) as unknown,
  );
  const connection = new URL(process.env["DATABASE_URL"] ?? "");
  if (!["postgres:", "postgresql:"].includes(connection.protocol))
    throw new Error("Explicit Atlas PostgreSQL URL required");
  const options = `${connection.searchParams.get("options") ?? ""} -c statement_timeout=5000 -c lock_timeout=1000${apply ? "" : " -c default_transaction_read_only=on"}`;
  connection.searchParams.set("options", options.trim());
  connection.searchParams.set(
    "application_name",
    "atlas-original-attempt-recovery",
  );
  process.env["DATABASE_URL"] = connection.toString();
  if (apply) {
    const { PlatformS2sTokenProvider } =
      await import("../platform/platform-s2s-token");
    const tokens = new PlatformS2sTokenProvider();
    if (
      process.env["OPERATIONS_EXECUTION_ENABLED"] !== "true" ||
      tokens.mode() !== "bearer" ||
      !tokens.isConfigured() ||
      !process.env["PLATFORM_API_URL"]?.trim()
    )
      throw new Error("Configured operations reporter required");
  }
  const [
    { prisma },
    { OperationsOutboxRepository },
    { OperationsPlatformClient },
  ] = await Promise.all([
    import("../prisma"),
    import("./operations-outbox.repository"),
    import("./operations-platform.client"),
  ]);
  try {
    const recovery = new OperationsRecovery(
      new OperationsOutboxRepository(prisma),
      new OperationsPlatformClient(),
    );
    const result = apply
      ? await recovery.apply(references, expected!)
      : await recovery.plan(references);
    console.log(JSON.stringify({ mode: apply ? "apply" : "plan", ...result }));
    if (
      "results" in result &&
      result.results.some((item) =>
        ["pending_delivery", "unknown"].includes(item.status),
      )
    )
      process.exitCode = 2;
  } finally {
    await prisma.$disconnect();
  }
}
export async function operationsRecoveryEntry(args: string[]): Promise<void> {
  try {
    await runOperationsRecovery(args);
  } catch {
    // Never echo database URLs, token responses or caller-controlled exceptions.
    console.error(
      "Operations recovery refused or failed; inspect the manifest, hash, binding and configured reporter. No supplier calls were dispatched.",
    );
    process.exitCode = 1;
  }
}
if (typeof require !== "undefined" && require.main === module)
  void operationsRecoveryEntry(process.argv.slice(2));
