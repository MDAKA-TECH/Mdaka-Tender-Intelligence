// Sending logic for send-reminders, kept apart from the HTTP handler so it can be tested.
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2.45.4';
import { buildAlertEmail, buildEmail, buildPlanNoticeEmail, buildTenderAlertEmail, type Alert, type AlertDigest, type Email, type Group, type PlanNotice } from './email.ts';

export type Sender = (to: string[], email: Email, idempotencyKey: string) => Promise<void>;

export function resendSender(apiKey: string, from: string): Sender {
  return async (to, email, idempotencyKey) => {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify({ from, to, subject: email.subject, html: email.html, text: email.text }),
    });
    if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 300)}`);
  };
}

async function idempotencyKey(ids: string[]): Promise<string> {
  const data = new TextEncoder().encode([...ids].sort().join(','));
  const hash = await crypto.subtle.digest('SHA-256', data);
  return 'reminders-' + Array.from(new Uint8Array(hash)).map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 48);
}

export interface Db {
  claim(): Promise<Group[]>;
  finish(ids: string[], error: string | null): Promise<void>;
  alerts(): Promise<Alert[]>;
  markAlerts(ids: number[]): Promise<void>;
  cleanupBatch(): Promise<CleanupItem[]>;
  cleanupDone(done: number[], failed: number[], error: string | null): Promise<void>;
}

// New tender alerts (migration 0010). Kept apart from Db so older tests and fakes stay valid.
export interface TenderAlertDb {
  tenderAlerts(): Promise<AlertDigest[]>;
  finishTenderAlerts(companyId: string, tenderIds: string[]): Promise<void>;
}

// Plan end reminders (migration 0011).
export interface PlanNoticeDb {
  planNotices(): Promise<PlanNotice[]>;
  finishPlanNotice(companyId: string, planUntil: string, stage: string): Promise<void>;
}

export interface CleanupItem {
  id: number;
  bucket: 'tenders' | 'vault';
  path: string;
}

// Removes files from a storage bucket. Files that are already gone are not an error.
export type Remover = (bucket: string, paths: string[]) => Promise<void>;

export function supabaseDb(sb: SupabaseClient): Db & TenderAlertDb & PlanNoticeDb {
  return {
    async planNotices() {
      const { data, error } = await sb.rpc('claim_plan_notices');
      if (error) throw new Error(`claim_plan_notices: ${error.message}`);
      return (data ?? []) as PlanNotice[];
    },
    async finishPlanNotice(companyId, planUntil, stage) {
      const { error } = await sb.rpc('finish_plan_notice', { p_company: companyId, p_plan_until: planUntil, p_stage: stage });
      if (error) throw new Error(`finish_plan_notice: ${error.message}`);
    },
    async tenderAlerts() {
      const { data, error } = await sb.rpc('claim_tender_alerts', { p_max: 25 });
      if (error) throw new Error(`claim_tender_alerts: ${error.message}`);
      return (data ?? []) as AlertDigest[];
    },
    async finishTenderAlerts(companyId, tenderIds) {
      const { error } = await sb.rpc('finish_tender_alerts', { p_company: companyId, p_tender_ids: tenderIds });
      if (error) throw new Error(`finish_tender_alerts: ${error.message}`);
    },
    async claim() {
      const { data, error } = await sb.rpc('claim_due_reminders', { p_limit: 200 });
      if (error) throw new Error(`claim_due_reminders: ${error.message}`);
      return (data ?? []) as Group[];
    },
    async finish(ids, err) {
      const { error } = await sb.rpc('finish_reminders', { p_ids: ids, p_error: err });
      if (error) throw new Error(`finish_reminders: ${error.message}`);
    },
    async alerts() {
      const { data, error } = await sb.rpc('pending_system_alerts');
      if (error) throw new Error(`pending_system_alerts: ${error.message}`);
      return (data ?? []) as Alert[];
    },
    async markAlerts(ids) {
      const { error } = await sb.rpc('mark_system_alerts_notified', { p_ids: ids });
      if (error) throw new Error(`mark_system_alerts_notified: ${error.message}`);
    },
    async cleanupBatch() {
      const { data, error } = await sb.rpc('claim_storage_cleanup', { p_limit: 500 });
      if (error) throw new Error(`claim_storage_cleanup: ${error.message}`);
      return (data ?? []) as CleanupItem[];
    },
    async cleanupDone(done, failed, err) {
      const { error } = await sb.rpc('finish_storage_cleanup', { p_done: done, p_failed: failed, p_error: err });
      if (error) throw new Error(`finish_storage_cleanup: ${error.message}`);
    },
  };
}

export function storageRemover(sb: SupabaseClient): Remover {
  return async (bucket, paths) => {
    const { error } = await sb.storage.from(bucket).remove(paths);
    if (error) throw new Error(`Storage remove (${bucket}): ${error.message}`);
  };
}

// Deletes the stored PDFs of rows that were deleted (queued by a database trigger, migration 0006).
export async function cleanStorage(db: Db, remove: Remover) {
  const summary = { removed: 0, failed: 0 };
  for (let round = 0; round < 10; round++) {
    const batch = await db.cleanupBatch();
    if (!batch.length) break;
    const done: number[] = [];
    const failed: number[] = [];
    let lastError: string | null = null;
    for (const bucket of ['tenders', 'vault'] as const) {
      const items = batch.filter((i) => i.bucket === bucket);
      for (let k = 0; k < items.length; k += 100) {
        const chunk = items.slice(k, k + 100);
        try {
          await remove(bucket, chunk.map((i) => i.path));
          done.push(...chunk.map((i) => i.id));
        } catch (e) {
          lastError = e instanceof Error ? e.message : String(e);
          failed.push(...chunk.map((i) => i.id));
        }
      }
    }
    await db.cleanupDone(done, failed, lastError);
    summary.removed += done.length;
    summary.failed += failed.length;
    if (failed.length || batch.length < 500) break; // don't spin on a failing bucket; next hour retries
  }
  return summary;
}

// Emails the admin about problems users can't fix (e.g. the AI account ran out of credit).
// Alerts stay pending, and are retried next hour, until an email goes out.
export async function sendAlerts(db: Db, send: Sender, adminEmail: string | undefined, appUrl: string) {
  if (!adminEmail) return { alerts: 0, skipped: 'ADMIN_EMAIL not set' };
  const alerts = await db.alerts();
  if (!alerts.length) return { alerts: 0 };
  await send([adminEmail], buildAlertEmail(alerts, appUrl), `alerts-${alerts.map((a) => a.id).join('-')}`);
  await db.markAlerts(alerts.map((a) => a.id));
  return { alerts: alerts.length };
}

// One pass over everything that is due. Each company's email succeeds or fails on its own.
export async function runCron(db: Db, send: Sender, appUrl: string, now = new Date()) {
  const summary = { companies: 0, emails: 0, reminders: 0, failed: 0, errors: [] as string[] };
  for (let round = 0; round < 5; round++) {
    const groups = await db.claim();
    if (!groups.length) break;
    for (const g of groups) {
      summary.companies++;
      const ids = g.items.map((i) => i.id);
      const to = g.recipients.map((r) => r.email).filter(Boolean);
      const email = buildEmail(g, appUrl, now);
      try {
        if (!email) {
          await db.finish(ids, null); // nothing describable left (e.g. dates cleared): nothing to send
          continue;
        }
        if (!to.length) throw new Error('No recipients');
        await send(to, email, await idempotencyKey(ids));
        await db.finish(ids, null);
        summary.emails++;
        summary.reminders += ids.length;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        summary.failed += ids.length;
        summary.errors.push(`${g.company_name}: ${msg}`);
        await db.finish(ids, msg).catch(() => {});
      }
    }
    if (groups.reduce((n, g) => n + g.items.length, 0) < 200) break;
  }
  return summary;
}


// Morning email of new feed tenders matching each company's keywords. claim_tender_alerts only returns
// companies after 07:00 SAST that haven't had today's email, so running this hourly sends one a day.
// A failed send isn't marked done, so the next hour tries again.
export async function sendTenderAlerts(db: TenderAlertDb, send: Sender, appUrl: string, now = new Date()) {
  const summary = { companies: 0, emails: 0, tenders: 0, errors: [] as string[] };
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Johannesburg' }).format(now);
  for (const d of await db.tenderAlerts()) {
    summary.companies++;
    const ids = d.tenders.map((t) => t.id);
    try {
      const email = buildTenderAlertEmail(d, appUrl, now);
      const to = (d.recipients ?? []).map((r) => r.email).filter(Boolean);
      if (email && to.length) {
        await send(to, email, `tender-alerts-${d.company_id}-${day}`);
        summary.emails++;
        summary.tenders += ids.length;
      }
      await db.finishTenderAlerts(d.company_id, ids); // nothing new today also counts as today's check
    } catch (e) {
      summary.errors.push(`${d.company_name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return summary;
}

// "Pro ends in 7 days / tomorrow / has ended" emails. Each is sent once per end date; a failed send is
// retried next hour.
export async function sendPlanNotices(db: PlanNoticeDb, send: Sender, appUrl: string, now = new Date()) {
  const summary = { emails: 0, errors: [] as string[] };
  for (const n of await db.planNotices()) {
    try {
      const to = (n.recipients ?? []).map((r) => r.email).filter(Boolean);
      if (to.length) {
        await send(to, buildPlanNoticeEmail(n, appUrl, now), `plan-${n.company_id}-${n.plan_until}-${n.stage}`);
        summary.emails++;
      }
      await db.finishPlanNotice(n.company_id, n.plan_until, n.stage);
    } catch (e) {
      summary.errors.push(`${n.company_name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return summary;
}
