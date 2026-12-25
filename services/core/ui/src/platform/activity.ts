// The overview's read of a project's latest activity: GET /api/projects/<project>/activity
// (Delivery Monitoring REQ-08, the operator's display; the route is Core's, from track D2).
import { getJson } from './api';

/** One row as the route returns it, newest first. `detail` comes from outside and may lack any field, or be null. */
export interface ActivityRow {
  id: string;
  kind: string;
  occurredAt: string;
  detail: Record<string, unknown> | null;
}

/** The kind Delivery Monitoring writes: a failure or deployment that no work item claims. */
export const DELIVERY_UNATTRIBUTED = 'delivery-unattributed';

/** Reads the project's latest rows, newest first. An answer without an `activity` list rejects. */
export async function readActivity(project: string): Promise<ActivityRow[]> {
  const body = await getJson<{ activity?: unknown }>(`/api/projects/${encodeURIComponent(project)}/activity`);
  if (body === null || typeof body !== 'object' || !Array.isArray(body.activity)) throw new Error('Core answered the activity read without a list.');
  return body.activity.filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object').map((r) => ({
    id: String(r.id ?? ''),
    kind: typeof r.kind === 'string' ? r.kind : String(r.kind ?? ''),
    occurredAt: typeof r.occurredAt === 'string' ? r.occurredAt : '',
    detail: r.detail !== null && typeof r.detail === 'object' && !Array.isArray(r.detail) ? (r.detail as Record<string, unknown>) : null,
  }));
}

/** A `delivery-unattributed` row's detail, each field a string or null when absent or not a string. */
export interface UnattributedDelivery {
  event: string | null;
  reference: string | null;
  branch: string | null;
  buildUrl: string | null;
  failedStage: string | null;
}

const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** The detail of a `delivery-unattributed` row, read defensively. */
export function unattributedDelivery(row: ActivityRow): UnattributedDelivery {
  const d = row.detail ?? {};
  return { event: text(d.event), reference: text(d.reference), branch: text(d.branch), buildUrl: text(d.build_url), failedStage: text(d.failed_stage) };
}

/** Whether `address` may be a link's target: only an http:// or https:// address. */
export function isWebAddress(address: string | null): address is string {
  return address !== null && /^https?:\/\//i.test(address);
}
