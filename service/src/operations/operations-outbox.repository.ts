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
}
