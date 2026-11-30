/**
 * Isolated Atlas application with real registry, grant, key and runtime modules.
 * @package @atlas/service
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-11-30
 */
import "reflect-metadata";
import { randomBytes, randomUUID } from "node:crypto";
import { NestFactory } from "@nestjs/core";
import { AtlasModule } from "../atlas.module";
import { prisma } from "../prisma";
import { ProviderKeyService } from "../provider-keys/provider-key.service";

// ============================================================================
// Fixed fixture SQL uses bind parameters and never touches a non-isolated DB.
// ============================================================================
async function main(): Promise<void> {
  const connection = new URL(process.env.DATABASE_URL ?? "");
  if (
    !["127.0.0.1", "localhost"].includes(connection.hostname) ||
    !connection.pathname.startsWith("/atlas_operations_")
  )
    throw new Error("Isolated Atlas operations database required");
  const product = process.env.OPERATIONS_FIXTURE_PRODUCT,
    upstream = process.env.OPERATIONS_FIXTURE_UPSTREAM;
  if (!product || !upstream)
    throw new Error("Explicit fixture product and upstream required");
  const model = `fixture-${randomUUID().slice(0, 8)}`,
    provider = `fixture-${randomUUID().slice(0, 8)}`,
    providerId = randomUUID();
  await prisma.$queryRawUnsafe(
    "INSERT INTO model.model_providers(id,provider_code,provider_name) VALUES($1::uuid,$2,'Fixture') RETURNING id",
    providerId,
    provider,
  );
  await prisma.$queryRawUnsafe(
    `INSERT INTO model.models(provider_id,model_code,protocol,model_name,endpoint_url,context_window,max_output_tokens,capabilities,config)
    VALUES($1::uuid,$2,'openai','Fixture',$3,100,20,ARRAY['chat'],'{"managedKeyAlias":"fixture"}'::jsonb) RETURNING id`,
    providerId,
    model,
    upstream,
  );
  await prisma.$queryRawUnsafe(
    "INSERT INTO model.model_endpoints(code,primary_model_code) VALUES($1,$2) RETURNING id",
    model,
    model,
  );
  const products: unknown = process.env.OPERATIONS_FIXTURE_PRODUCTS
    ? JSON.parse(process.env.OPERATIONS_FIXTURE_PRODUCTS)
    : [product];
  if (
    !Array.isArray(products) ||
    !products.length ||
    products.some((value) => typeof value !== "string" || !value)
  )
    throw new Error("Explicit fixture products required");
  for (const code of products as string[])
    await prisma.$queryRawUnsafe(
      "INSERT INTO model.product_endpoint_grants(product_code,endpoint_code) VALUES($1,$2) RETURNING id",
      code,
      model,
    );
  process.env["PROVIDER_KEY_ENCRYPTION_ACTIVE_KEY_ID"] = "fixture";
  process.env["PROVIDER_KEY_ENCRYPTION_KEYS"] = JSON.stringify({
    fixture: randomBytes(32).toString("base64"),
  });
  const app = await NestFactory.create(AtlasModule, {
    logger: ["error", "warn"],
  });
  await app
    .get(ProviderKeyService)
    .create({
      providerCode: provider,
      keyAlias: "fixture",
      plaintextKey: "fixture-upstream-key",
    });
  await app.listen(0, "127.0.0.1");
  process.send?.({ ready: await app.getUrl(), model, provider });
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    await app.close();
    await prisma.$disconnect();
    process.exit(0);
  };
  process.on("message", (message) => {
    if (message === "stop") void close();
  });
  process.on("disconnect", () => void close());
}
main().catch((error) => {
  console.error(
    error instanceof Error ? error.message : "Atlas acceptance failed",
  );
  process.exit(1);
});
