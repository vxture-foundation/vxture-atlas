/**
 * Disjoint cost-subject context for product operations calls.
 * @package @atlas/service
 * @layer Domain
 * @category types
 * @author AI-Generated
 * @date 2026-11-30
 */
export interface OperationsContext {
  executionToken: string;
  executionId: string;
  costSubjectId: string;
  environment: "stable" | "beta";
  taskId: string;
  callId: string;
}
export interface OperationsReservation {
  reservation_id:string;
  revision:string;
  state:string;
}
export interface OperationsFact {
  source_event_id:string;
  occurred_at:string;
  outcome:"succeeded"|"failed"|"cancelled";
  measurements:{metric:string;amount:string;unit:string}[];
  provider_request_id:string|null;
  billing_status:"charged"|"not_charged"|"unknown";
  price_evidence_ref:null;
}
