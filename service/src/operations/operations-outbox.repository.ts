/**
 * Durable provider attempt intent and immutable raw-fact delivery queue.
 * @package @atlas/service
 * @layer Domain
 * @category repository
 * @author AI-Generated
 * @date 2026-11-30
 */
import {prisma,type AtlasPrismaClient} from "../prisma";
import type {OperationsContext,OperationsFact} from "./operations.types";
import { recoveryHash, recoveryItem, type RecoveryEvidence, type RecoveryReference } from "./operations-recovery";

export interface PendingOperationsFact {reservation_id:string;fact:OperationsFact}
export class OperationsOutboxRepository {
  constructor(private readonly database:AtlasPrismaClient=prisma) {}
  async backlog():Promise<{pending:number;unresolved:number;oldest_seconds:number}> {
    const rows=await this.database.$queryRawUnsafe<{pending:number;unresolved:number;oldest_seconds:number}[]>(
      `SELECT count(*) FILTER(WHERE fact IS NOT NULL)::int pending,count(*) FILTER(WHERE fact IS NULL)::int unresolved,
       COALESCE(EXTRACT(epoch FROM now()-min(created_at)),0)::float8 oldest_seconds
       FROM reqlog.operations_outbox WHERE delivered_at IS NULL`);
    return rows[0]!;
  }
  async intent(reservationId:string,context:OperationsContext):Promise<void> {
    await this.database.$queryRawUnsafe(`INSERT INTO reqlog.operations_outbox(reservation_id,execution_id,cost_subject_id,environment)
      VALUES($1::uuid,$2::uuid,$3::uuid,$4) RETURNING reservation_id`,reservationId,context.executionId,context.costSubjectId,context.environment);
  }
  async fact(reservationId:string,fact:OperationsFact):Promise<void> {
    const rows=await this.database.$queryRawUnsafe<{reservation_id:string}[]>(`UPDATE reqlog.operations_outbox SET fact=$2::jsonb,updated_at=now()
      WHERE reservation_id=$1::uuid AND (fact IS NULL OR fact=$2::jsonb) RETURNING reservation_id`,reservationId,JSON.stringify(fact));
    if(!rows.length)throw new Error("Operations raw fact conflicts with durable history");
  }
  async delivered(reservationId:string):Promise<void> {
    await this.database.$queryRawUnsafe(`UPDATE reqlog.operations_outbox SET delivered_at=now(),updated_at=now()
      WHERE reservation_id=$1::uuid AND fact IS NOT NULL RETURNING reservation_id`,reservationId);
  }
  async pending():Promise<PendingOperationsFact[]> {
    return this.database.$queryRawUnsafe(`WITH claimed AS (
      SELECT reservation_id FROM reqlog.operations_outbox WHERE fact IS NOT NULL AND delivered_at IS NULL
        AND (lease_until IS NULL OR lease_until<now()) ORDER BY created_at LIMIT 20 FOR UPDATE SKIP LOCKED
      ) UPDATE reqlog.operations_outbox o SET lease_until=now()+interval '30 seconds',updated_at=now()
        FROM claimed c WHERE c.reservation_id=o.reservation_id RETURNING o.reservation_id,o.fact`);
  }

  // ==========================================================================
  // Exact historical witnesses only; neither mutable registry data nor prompts.
  // ==========================================================================
  async recoveryEvidence(
    reference: RecoveryReference,
  ): Promise<RecoveryEvidence> {
    const rows = await this.database.$queryRawUnsafe<RecoveryEvidence[]>(
      `SELECT jsonb_build_object('reservation_id',o.reservation_id,'execution_id',o.execution_id,
         'cost_subject_id',o.cost_subject_id,'environment',o.environment) identity,
       jsonb_build_object('id',r.id,'request_id',r.request_id,'attempt_index',r.attempt_index,
         'product_code',r.product_code,'provider_code',r.provider_code,'model_code',r.model_code,
         'status',r.status,'occurred_at',to_char(COALESCE(r.started_at,r.created_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
         'usage_source',r.usage_source,'input_tokens',r.input_tokens::text,'output_tokens',r.output_tokens::text,
         'total_tokens',r.total_tokens::text,'cached_input_tokens',r.cached_input_tokens::text,
         'cache_write_input_tokens',r.cache_write_input_tokens::text,'upstream_request_id',r.upstream_request_id,
         'input_image_count',r.input_image_count,'billed_metric_key',r.billed_metric_key,'dimension_status',r.dimension_status) request,
       CASE WHEN e.id IS NULL THEN NULL ELSE jsonb_build_object('id',e.id,'request_id',e.request_id,
         'provider_code',e.provider_code,'model_code',e.model_code,'error_code',e.error_code) END error,
       (SELECT count(*)::int FROM reqlog.request_records q WHERE q.request_id=r.request_id
         AND q.product_code=r.product_code) matching_requests,
       (SELECT count(*)::int FROM reqlog.operations_outbox q WHERE q.execution_id=o.execution_id) execution_intents,
       o.fact,o.delivered_at IS NOT NULL delivered
       FROM reqlog.operations_outbox o JOIN reqlog.request_records r ON r.id=$5::uuid
       LEFT JOIN reqlog.error_records e ON e.id=$6::uuid
       WHERE o.reservation_id=$1::uuid AND o.execution_id=$2::uuid AND o.cost_subject_id=$3::uuid AND o.environment=$4
         AND r.request_id=$7 AND r.product_code=$8 AND r.provider_code=$9 AND r.model_code=$10
       LIMIT 2`,
      reference.reservation_id,
      reference.execution_id,
      reference.cost_subject_id,
      reference.environment,
      reference.request_log_id,
      reference.error_log_id,
      reference.call_id,
      reference.product_code,
      reference.provider_code,
      reference.model_code,
    );
    if (
      rows.length !== 1 ||
      (reference.error_log_id !== null && rows[0]!.error === null)
    )
      throw new Error("Original recovery evidence missing or ambiguous");
    return rows[0]!;
  }
  async recoverFact(
    reference: RecoveryReference,
    expectedEvidence: string,
    fact: OperationsFact,
  ): Promise<{ delivered: boolean }> {
    return this.database.$transaction(async (database) => {
      const locked = await database.$queryRawUnsafe<
        { reservation_id: string }[]
      >(
        `SELECT reservation_id FROM reqlog.operations_outbox WHERE reservation_id=$1::uuid
         AND execution_id=$2::uuid AND cost_subject_id=$3::uuid AND environment=$4 FOR UPDATE`,
        reference.reservation_id,
        reference.execution_id,
        reference.cost_subject_id,
        reference.environment,
      );
      if (locked.length !== 1)
        throw new Error("Original recovery binding changed");
      const repository = new OperationsOutboxRepository(database);
      const evidence = await repository.recoveryEvidence(reference);
      const item = recoveryItem(reference, evidence);
      if (
        item.evidence_sha256 !== expectedEvidence ||
        item.status !== "ready" ||
        recoveryHash(item.fact) !== recoveryHash(fact)
      )
        throw new Error("Original recovery evidence changed or conflicts");
      if (evidence.fact === null)
        await repository.fact(reference.reservation_id, fact);
      return { delivered: evidence.delivered };
    });
  }
}
