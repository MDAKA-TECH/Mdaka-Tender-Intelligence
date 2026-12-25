// Builds the reminder emails. Pure functions (no network), so they can be unit-tested with `deno test`.

export interface TenderInfo {
  id: string;
  reference_no: string | null;
  entity: string | null;
  description: string | null;
  closing_at: string | null;
  briefing_at: string | null;
  briefing_compulsory: boolean | null;
  submission_method: string | null;
  status: string;
  open_items: number;
  open_mandatory: number;
  to_review: number;
}

export interface DocInfo {
  id: string;
  doc_type: string;
  label: string | null;
  file_name: string;
  expires_on: string; // YYYY-MM-DD
}

export interface Item {
  id: string;
  kind: 'closing' | 'briefing' | 'doc_expiry' | 'query_deadline';
  remind_at: string;
  tender: TenderInfo | null;
  document: DocInfo | null;
}

export interface Group {
  company_id: string;
  company_name: string;
  recipients: { email: string; name: string }[];
  items: Item[];
}

export interface Email {
  subject: string;
  html: string;
  text: string;
}

const TZ = 'Africa/Johannesburg';

export const DOC_NAMES: Record<string, string> = {
  tax_compliance: 'Tax compliance status (TCS PIN)',
  csd_report: 'CSD registration report',
  bbbee: 'B-BBEE certificate or sworn affidavit',
  cipc_registration: 'CIPC company registration',
  director_ids: "Certified copies of directors' IDs",
  bank_letter: 'Bank confirmation letter',
  coid: 'COID letter of good standing',
};

const docName = (d: DocInfo) => (d.doc_type === 'other' ? d.label || d.file_name : DOC_NAMES[d.doc_type] ?? d.doc_type);
const tenderName = (t: TenderInfo) => t.reference_no || t.description || 'Untitled tender';

// Calendar date in SAST, as YYYY-MM-DD.
function sastDay(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

function dayDiff(fromDay: string, toDay: string): number {
  return Math.round((Date.parse(toDay + 'T00:00:00Z') - Date.parse(fromDay + 'T00:00:00Z')) / 86_400_000);
}

// "today", "tomorrow", "in 3 days"
export function whenWord(target: string, now: Date): string {
  const day = target.length === 10 ? target : sastDay(new Date(target));
  const n = dayDiff(sastDay(now), day);
  if (n <= 0) return 'today';
  if (n === 1) return 'tomorrow';
  return `in ${n} days`;
}

export function fmtDateTime(iso: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso));
}

export function fmtDate(day: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(day + 'T00:00:00Z'));
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

interface Line {
  headline: string; // plain text; the bold part is wrapped in **…**
  details: string[];
  link: { label: string; url: string };
  short: string; // for the subject line
}

function plural(n: number, one: string, many = one + 's') {
  return `${n} ${n === 1 ? one : many}`;
}

function checklistLine(t: TenderInfo): string | null {
  if (t.open_items < 0) return null; // not known (test email)
  const parts: string[] = [];
  if (t.to_review > 0) parts.push(`${plural(t.to_review, 'item')} not reviewed yet`);
  if (t.open_items > 0) parts.push(`${plural(t.open_items, 'document')} still to prepare${t.open_mandatory ? ` (${t.open_mandatory} mandatory)` : ''}`);
  if (!parts.length) return 'Every confirmed checklist item is ticked.';
  return 'Checklist: ' + parts.join(', ') + '.';
}

export function describe(item: Item, appUrl: string, now: Date): Line | null {
  const base = appUrl.replace(/\/+$/, '');
  if ((item.kind === 'closing' || item.kind === 'briefing') && item.tender) {
    const t = item.tender;
    const name = tenderName(t);
    const who = [t.entity, t.reference_no ? t.description : null].filter(Boolean).join(' · ');
    const link = { label: 'Open the tender', url: `${base}/#/tenders/${t.id}` };
    if (item.kind === 'closing' && t.closing_at) {
      const when = whenWord(t.closing_at, now);
      const details = [who, checklistLine(t), t.submission_method ? `Submission: ${t.submission_method}` : null].filter(Boolean) as string[];
      return { headline: `**${name}** closes ${when}, ${fmtDateTime(t.closing_at)}.`, details, link, short: `${name} closes ${when}` };
    }
    if (item.kind === 'briefing' && t.briefing_at) {
      const when = whenWord(t.briefing_at, now);
      const label = t.briefing_compulsory ? 'Compulsory briefing' : 'Briefing';
      const details = [who, t.briefing_compulsory ? 'Missing a compulsory briefing usually disqualifies the bid.' : 'Check the tender document to see whether it is compulsory.'].filter(Boolean) as string[];
      return { headline: `${label} for **${name}** ${when}, ${fmtDateTime(t.briefing_at)}.`, details, link, short: `${label.toLowerCase()} ${when} for ${name}` };
    }
    return null;
  }
  if (item.kind === 'doc_expiry' && item.document) {
    const d = item.document;
    const when = whenWord(d.expires_on, now);
    return {
      headline: `Your **${docName(d)}** expires ${when}, ${fmtDate(d.expires_on)}.`,
      details: ['Get a new one and upload it to the vault, so it is valid on your next closing date.'],
      link: { label: 'Open the vault', url: `${base}/#/vault` },
      short: `${docName(d)} expires ${when}`,
    };
  }
  return null;
}

const boldHtml = (s: string) => escapeHtml(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
const boldText = (s: string) => s.replace(/\*\*(.+?)\*\*/g, '$1');

export function buildEmail(group: Group, appUrl: string, now = new Date(), opts: { test?: boolean } = {}): Email | null {
  const lines = group.items.map((i) => describe(i, appUrl, now)).filter(Boolean) as Line[];
  if (!lines.length && !opts.test) return null;

  const first = lines[0];
  let subject: string;
  if (opts.test) subject = 'Test email: Tender Intelligence reminders are working';
  else if (lines.length === 1) subject = cap(first.short);
  else subject = `${cap(first.short)} (+${lines.length - 1} more reminder${lines.length > 2 ? 's' : ''})`;

  const intro = opts.test
    ? lines.length
      ? `Reminders for ${group.company_name} will arrive like this. These are the next ones scheduled:`
      : `Reminders for ${group.company_name} will arrive at this address. Nothing is scheduled yet: reminders are set when a tender that is Reviewing or Preparing has a closing date or briefing, and when a vault document has an expiry date.`
    : `Reminders for ${group.company_name}:`;
  const footer = `You get these emails because this address is on the reminder list for your company in Tender Intelligence. Change the list under Company profile. Always check the tender document itself for the exact requirements and deadlines.`;

  const text = [
    intro,
    '',
    ...lines.flatMap((l) => [`- ${boldText(l.headline)}`, ...l.details.map((d) => `  ${d}`), `  ${l.link.label}: ${l.link.url}`, '']),
    '--',
    footer,
  ].join('\n');

  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f3f4f2">
<div style="max-width:560px;margin:0 auto;padding:24px 16px;font-family:Segoe UI,Helvetica,Arial,sans-serif;color:#18201d;font-size:15px;line-height:1.5">
<p style="margin:0 0 4px;font-size:13px;color:#5d6b66">Tender Intelligence</p>
<p style="margin:0 0 16px">${escapeHtml(intro)}</p>
${lines
  .map(
    (l) => `<div style="background:#ffffff;border:1px solid #dfe3e1;border-radius:8px;padding:14px 16px;margin:0 0 12px">
<p style="margin:0 0 6px">${boldHtml(l.headline)}</p>
${l.details.map((d) => `<p style="margin:0 0 4px;font-size:14px;color:#3d4844">${escapeHtml(d)}</p>`).join('\n')}
<p style="margin:10px 0 0"><a href="${escapeHtml(l.link.url)}" style="color:#0e6b55;font-weight:600">${escapeHtml(l.link.label)}</a></p>
</div>`,
  )
  .join('\n')}
<p style="margin:20px 0 0;font-size:12px;color:#5d6b66">${escapeHtml(footer)}</p>
</div></body></html>`;

  return { subject, html, text };
}

function cap(s: string) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// ---------------------------------------------------------------- admin alerts

export interface Alert {
  id: number;
  kind: string;
  message: string;
  created_at: string;
}

const ALERT_TEXT: Record<string, { subject: string; what: string; fix: string }> = {
  ai_account: {
    subject: 'Tender Intelligence: AI extraction is paused',
    what: 'The AI provider refused a request because of the account: out of credit or quota, a billing problem, or a missing or rejected API key. Users see "AI extraction is paused for your account" and can still add checklist items by hand.',
    fix: 'Check the provider console (credit, billing, quota and the API key), fix it, then click Re-run AI on the affected tenders. You get at most one of these emails a day.',
  },
};

export function buildAlertEmail(alerts: Alert[], appUrl: string): Email {
  const first = ALERT_TEXT[alerts[0].kind] ?? { subject: 'Tender Intelligence: system alert', what: 'Something needs your attention.', fix: 'See the details below.' };
  const details = alerts.map((a) => `${fmtDateTime(a.created_at)}  ${a.message}`);
  const text = [first.what, '', first.fix, '', 'Technical details:', ...details, '', `App: ${appUrl}`].join('\n');
  const html = `<!doctype html><html><body style="margin:0;padding:24px 16px;background:#f3f4f2;font-family:Segoe UI,Helvetica,Arial,sans-serif;color:#18201d;font-size:15px;line-height:1.5">
<div style="max-width:560px;margin:0 auto">
<p style="margin:0 0 4px;font-size:13px;color:#5d6b66">Tender Intelligence · admin alert</p>
<p style="margin:0 0 12px"><strong>${escapeHtml(first.subject.replace('Tender Intelligence: ', ''))}</strong></p>
<p style="margin:0 0 12px">${escapeHtml(first.what)}</p>
<p style="margin:0 0 16px">${escapeHtml(first.fix)}</p>
<pre style="white-space:pre-wrap;word-break:break-word;background:#fff;border:1px solid #dfe3e1;border-radius:8px;padding:12px;font-size:12.5px">${escapeHtml(details.join('\n'))}</pre>
</div></body></html>`;
  return { subject: first.subject, html, text };
}

// ---------------------------------------------------------------- new tender alerts (morning digest)

export interface FeedTender {
  id: string;
  ocid: string;
  reference_no: string | null;
  description: string | null;
  buyer: string | null;
  category: string | null;
  method: string | null;
  closing_at: string | null;
  document_count: number;
}

export interface AlertDigest {
  company_id: string;
  company_name: string;
  keywords: string[];
  recipients: { email: string; name: string }[];
  total: number;
  tenders: FeedTender[];
}

export const CATEGORY_NAMES: Record<string, string> = {
  goods: 'Goods', services: 'Services', works: 'Works', consultingServices: 'Consulting services',
};

const shortText = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);
const tenderTitle = (t: FeedTender) => shortText(t.description || t.reference_no || 'New tender', 140);

export function buildTenderAlertEmail(d: AlertDigest, appUrl: string, now = new Date()): Email | null {
  if (!d.tenders.length) return null;
  const base = appUrl.replace(/\/+$/, '');
  const n = d.total;
  const subject = n === 1
    ? `New tender: ${shortText(tenderTitle(d.tenders[0]), 70)}`
    : `${n} new tenders match your keywords`;
  const kw = d.keywords.slice(0, 6).join(', ') + (d.keywords.length > 6 ? '…' : '');
  const intro = `New government tenders for ${d.company_name} on the eTender Portal that match your keywords (${kw}):`;
  const more = n > d.tenders.length ? n - d.tenders.length : 0;
  const footer = 'Source: National Treasury eTender Portal (https://data.etenders.gov.za). Always check the tender on eTenders for the latest details and any changes. Change your keywords, or turn these emails off, under Company profile in Tender Intelligence.';

  const lines = d.tenders.map((t) => {
    const meta = [t.reference_no, t.buyer, t.category ? CATEGORY_NAMES[t.category] ?? t.category : null, t.method].filter(Boolean).join(' · ');
    const closes = t.closing_at ? `Closes ${fmtDateTime(t.closing_at)} (${whenWord(t.closing_at, now)})` : 'Closing date not given';
    const docs = t.document_count ? `${t.document_count} document${t.document_count === 1 ? '' : 's'} on eTenders` : 'No documents listed yet';
    return { title: tenderTitle(t), meta, closes, docs, url: `${base}/#/opportunities/${t.id}` };
  });

  const text = [
    intro, '',
    ...lines.flatMap((l) => [`- ${l.title}`, `  ${l.meta}`, `  ${l.closes}. ${l.docs}.`, `  Add to Tender Intelligence: ${l.url}`, '']),
    ...(more ? [`+${more} more: ${base}/#/opportunities`, ''] : []),
    '--', footer,
  ].join('\n');

  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f3f4f2">
<div style="max-width:560px;margin:0 auto;padding:24px 16px;font-family:Segoe UI,Helvetica,Arial,sans-serif;color:#18201d;font-size:15px;line-height:1.5">
<p style="margin:0 0 4px;font-size:13px;color:#5d6b66">Tender Intelligence · new tenders</p>
<p style="margin:0 0 16px">${escapeHtml(intro)}</p>
${lines.map((l) => `<div style="background:#ffffff;border:1px solid #dfe3e1;border-radius:8px;padding:14px 16px;margin:0 0 12px">
<p style="margin:0 0 6px;font-weight:600">${escapeHtml(l.title)}</p>
<p style="margin:0 0 4px;font-size:13.5px;color:#3d4844">${escapeHtml(l.meta)}</p>
<p style="margin:0 0 4px;font-size:13.5px;color:#3d4844">${escapeHtml(l.closes)}. ${escapeHtml(l.docs)}.</p>
<p style="margin:12px 0 0"><a href="${escapeHtml(l.url)}" style="display:inline-block;background:#2a52cf;color:#ffffff;text-decoration:none;font-weight:600;padding:9px 14px;border-radius:7px">Add to Tender Intelligence</a></p>
</div>`).join('\n')}
${more ? `<p style="margin:4px 0 0"><a href="${escapeHtml(base)}/#/opportunities" style="color:#1f43b0;font-weight:600">+${more} more matching tenders</a></p>` : ''}
<p style="margin:20px 0 0;font-size:12px;color:#5d6b66">${escapeHtml(footer).replace('https://data.etenders.gov.za', '<a href="https://data.etenders.gov.za" style="color:#5d6b66">data.etenders.gov.za</a>')}</p>
</div></body></html>`;
  return { subject, html, text };
}

// ---------------------------------------------------------------- Pro ends soon / has ended

export interface PlanNotice {
  company_id: string;
  company_name: string;
  plan_until: string;
  stage: '7d' | '1d' | 'ended';
  recipients: { email: string; name: string }[];
}

export function buildPlanNoticeEmail(n: PlanNotice, appUrl: string, now = new Date()): Email {
  const base = appUrl.replace(/\/+$/, '');
  const link = `${base}/#/billing`;
  const when = fmtDateTime(n.plan_until);
  const subject = n.stage === 'ended'
    ? 'Your Tender Intelligence Pro plan has ended'
    : `Your Tender Intelligence Pro plan ends ${whenWord(n.plan_until, now)}`;
  const lines = n.stage === 'ended'
    ? [`Pro for ${n.company_name} ended on ${when}. You're on the Free plan now: 2 AI-checked tenders and 10 questions a month, and reminders to 1 email address.`,
       'Nothing was deleted. Renew any time to get the Pro limits back.']
    : [`Pro for ${n.company_name} runs until ${when}.`,
       'Yoco payments don\'t renew by themselves. To keep 30 AI-checked tenders, 200 questions and reminders to 3 addresses, renew before then: the new month or year is added to the end of your current one.'];
  const text = [...lines, '', `Renew: ${link}`].join('\n');
  const html = `<!doctype html><html><body style="margin:0;padding:24px 16px;background:#f3f4f2;font-family:Segoe UI,Helvetica,Arial,sans-serif;color:#18201d;font-size:15px;line-height:1.5">
<div style="max-width:560px;margin:0 auto">
<p style="margin:0 0 4px;font-size:13px;color:#5d6b66">Tender Intelligence</p>
${lines.map((l) => `<p style="margin:0 0 12px">${escapeHtml(l)}</p>`).join('\n')}
<p style="margin:16px 0 0"><a href="${escapeHtml(link)}" style="display:inline-block;background:#2a52cf;color:#ffffff;text-decoration:none;font-weight:600;padding:10px 16px;border-radius:7px">${n.stage === 'ended' ? 'Renew Pro' : 'Renew now'}</a></p>
</div></body></html>`;
  return { subject, html, text };
}
