/**
 * s2s-auth.guard.ts - product_210 S2S token exchange callee verification (3.3).
 * @package @atlas/service
 * @layer Domain
 * @category guard
 * @author AI-Generated
 * @date 2026-10-19
 *
 * @description
 *   Verifies the RS256 S2S access token issued by the platform's token-exchange
 *   endpoint (`product_210` section 3.2). Implements the eight callee obligations in
 *   section 3.3: RS256-only (rule 1), kid-based JWKS lookup with cache (rule 2, via
 *   `jose`'s remote JWKS set), exact `iss` match (rule 3), single-value `aud`
 *   match (rule 4), `exp` with 60s skew (rule 5), required `act.sub` (rule 6).
 *   Rule 7 (never accept `AUTH_INTERNAL_TOKEN` as an inter-product credential)
 *   and rule 8 (never trust header/body-supplied org/workspace context) are
 *   satisfied by omission: this guard only reads the `Authorization: Bearer`
 *   header and only derives context from verified token claims.
 *
 *   Guards only the S2S supply surface (`/v1/*`, `/tenancy/*`) - the
 *   management plane (`/capability/*`) is `OperatorAuthGuard`'s. TWO
 *   independent claims keep the two planes disjoint:
 *
 *     `mode`   must be `obo` or `service` - what KIND of exchange minted it.
 *              An operator token carries `operator`, or nothing, and fails.
 *     `scope`  must be `tool:<audience>` - what SURFACE it was minted for.
 *              An operator token carries `mgmt:<audience>` and fails.
 *
 *   Admission requires a token to be right in two independent ways.
 */
import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import type { JWTVerifyGetKey } from "jose";

import { verifyProductRequest, verifyProductToken } from "./jwt-shared";
import { errorBody } from "../runtime.errors";
import type {OperationsContext} from "../../operations/operations.types";

// ============================================================================
// Supply identity and scope
// ============================================================================

/**
 * The scope a token for THIS audience must carry.
 *
 * Derived from the audience rather than hardcoded, because that is how the
 * issuer builds it: token-exchange mints `tool:${target}` where `target` is
 * the requested audience, so hardcoding `tool:atlas` would silently stop
 * matching for any deployment that sets a different `S2S_AUDIENCE`. The
 * operator guard hardcodes its own `mgmt:atlas` and would want the same
 * treatment if that value ever became configurable.
 *
 * Exact match, mirroring `OperatorAuthGuard` - not a space-delimited
 * membership test. The issuer produces exactly one scope per token from a
 * template literal, and if that ever becomes a multi-valued scope the right
 * outcome is a loud 401 that sends someone here, not a silent widening of
 * what this guard accepts.
 */
const requiredScope = (audience: string): string => `tool:${audience}`;

export interface S2sAuthContext {
  callerProductCode: string;
  mode: "obo" | "service";
  scope: string;
  /** Tenant (personal or organization) - see the claim note in verifyS2sToken. */
  tenantId?: string;
  workspaceId?: string;
  userId?: string;
  jti?: string;
  operations?:OperationsContext;
}

export interface S2sAuthenticatedRequest {
  headers: Record<string, unknown>;
  body?: Record<string,unknown>;
  s2sAuth?: S2sAuthContext;
}

/**
 * Verify a supply token and derive context only from its authenticated claims.
 * @param token - Bearer credential supplied by the caller.
 * @param options - Trusted signing keys, issuer and expected audience.
 * @returns The authenticated supply identity and available tenancy context.
 * @throws {UnauthorizedException} When identity, scope or mode is invalid.
 */
export async function verifyS2sToken(
  token: string,
  options: { jwks: JWTVerifyGetKey; issuer: string; audience: string },
): Promise<S2sAuthContext> {
  const { payload, callerProductCode } = await verifyProductToken(
    token,
    options,
    {
      invalid: {
        code: "S2S_TOKEN_INVALID",
        message: "S2S token failed verification",
      },
      missingActor: {
        code: "S2S_TOKEN_MISSING_ACT",
        message: "S2S token is missing act.sub (caller product identity)",
      },
    },
  );

  // One of two independent judgements that do not restate each other: `mode`
  // says what KIND of exchange produced the token, `scope` says what SURFACE
  // it was minted for. Both must hold.
  const scope = payload["scope"];
  if (scope !== requiredScope(options.audience)) {
    throw new UnauthorizedException(
      errorBody(
        "S2S_TOKEN_WRONG_SCOPE",
        `S2S token must carry scope="${requiredScope(options.audience)}"`,
      ),
    );
  }

  const mode = payload["mode"];
  if (mode !== "obo" && mode !== "service") {
    throw new UnauthorizedException(
      errorBody(
        "S2S_TOKEN_INVALID_MODE",
        "S2S token has an unrecognized mode claim",
      ),
    );
  }

  if(payload["profile"]!==undefined || payload["purpose"]!==undefined || payload["cost_subject_id"]!==undefined) {
    const validId=(v:unknown)=>typeof v==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
    if(process.env["OPERATIONS_EXECUTION_ENABLED"]!=="true" || payload["profile"]!=="cost-subject-v1" || payload["purpose"]!=="product_operations" || mode!=="service" ||
      !validId(payload["execution_id"])||!validId(payload["cost_subject_id"])||!validId(payload["authz_ref"])||
      !["stable","beta"].includes(String(payload["environment"]))||typeof payload.exp!=="number"||!Number.isFinite(payload.exp)||payload.exp<=Date.now()/1000||
      !["task_id","call_id"].every(k=>typeof payload[k]==="string"&&/^[\x21-\x7e]{1,128}$/.test(String(payload[k])))||
      ["sub","realm","userType","tenant_id","org_id","workspace_id","active_org","active_workspace"].some(k=>payload[k]!==undefined))
      throw new UnauthorizedException(errorBody("S2S_TOKEN_INVALID","Operations profile is disabled or malformed"));
    return {callerProductCode,mode,scope,operations:{executionToken:token,executionId:String(payload["execution_id"]),costSubjectId:String(payload["cost_subject_id"]),environment:payload["environment"] as "stable"|"beta",taskId:String(payload["task_id"]),callId:String(payload["call_id"])}};
  }

  // Tenancy identity. The platform's data model calls this a **tenant**
  // (`tenancy.tenants.type CHECK(personal/organization)`) and auto-creates a
  // `personal` tenant for every user, so "org" names only one of the two
  // kinds and excludes the common case. The wire claim is still `org_id`
  // today and is minted nullable (`org_id: req.orgId ?? null` in auth-bff's
  // token-exchange, sourced from `active_org`), unlike `workspace_id` which
  // is validated as required.
  //
  // Prefer a `tenant_id` claim and fall back to `org_id`, so the platform can
  // rename without a coordinated deploy on this side.
  const tenantId = payload["tenant_id"] ?? payload["org_id"];
  const workspaceId = payload["workspace_id"];

  return {
    callerProductCode,
    mode,
    scope,
    ...(typeof tenantId === "string" ? { tenantId } : {}),
    ...(typeof workspaceId === "string" ? { workspaceId } : {}),
    ...(typeof payload.sub === "string" ? { userId: payload.sub } : {}),
    ...(typeof payload.jti === "string" ? { jti: payload.jti } : {}),
  };
}

@Injectable()
export class S2sAuthGuard implements CanActivate {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<S2sAuthenticatedRequest>();
    req.s2sAuth = await verifyProductRequest(
      req.headers,
      {
        code: "S2S_TOKEN_MISSING",
        message: "Missing S2S bearer token",
      },
      verifyS2sToken,
    );
    // Each surface must explicitly wire the operations lifecycle before admission.
    if(req.s2sAuth.operations) {
      const path=(req as S2sAuthenticatedRequest & {path?:string;method?:string}).path;
      if(!path||!["/v1/chat","/v1/embed","/v1/rerank","/v1/parse"].includes(path))throw new UnauthorizedException(errorBody("S2S_TOKEN_WRONG_SCOPE","Operations lifecycle is not enabled for this surface"));
      if(req.body?.["taskId"]!==req.s2sAuth.operations.taskId||req.body?.["requestId"]!==req.s2sAuth.operations.callId)
        throw new UnauthorizedException(errorBody("S2S_TOKEN_INVALID","Operations task and call must match the execution ticket"));
    }
    return true;
  }
}
