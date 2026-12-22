import { forwardRef, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BellRing, ChevronRight, ExternalLink, Plus, X } from 'lucide-react';
import { friendlyError, supabase } from '../lib/supabase';
import { closingIn, fmtDateTime } from '../lib/dates';
import { useToast } from '../components/ui';

// New government tenders from the eTender Portal, matched to the company's keywords. The same
// keywords drive the morning email; "Add to Tender Intelligence" creates the tender and has the
// worker fetch its documents.

export interface FeedTender {
  id: string;
  ocid: string;
  reference_no: string | null;
  description: string | null;
  buyer: string | null;
  category: string | null;
  method: string | null;
  published_on: string | null;
  closing_at: string | null;
  documents: { title: string; url: string; format: string }[];
  first_seen_at: string;
  matches: boolean;
  added_tender_id: string | null;
}

interface Settings {
  enabled: boolean;
  keywords: string[];
  exclude_keywords: string[];
  categories: string[];
}

const CATEGORIES: [string, string][] = [['services', 'Services'], ['consultingServices', 'Consulting services'], ['goods', 'Goods'], ['works', 'Works']];
const CATEGORY_NAME = Object.fromEntries(CATEGORIES) as Record<string, string>;
const SUGGESTIONS = ['software', 'website', 'ICT', 'app development', 'IT support', 'cloud', 'network', 'cyber security', 'data analysis', 'system development'];
const EMPTY: Settings = { enabled: true, keywords: [], exclude_keywords: [], categories: [] };

export default function Opportunities({ focusId, onOpenTender, onOpenCompany }: {
  focusId?: string;
  onOpenTender: (id: string) => void;
  onOpenCompany: () => void;
}) {
  const toast = useToast();
  const [saved, setSaved] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Settings>(EMPTY);
  const [rows, setRows] = useState<FeedTender[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<'matches' | 'all'>('matches');
  const [saving, setSaving] = useState(false);
  const [adding, setAdding] = useState<string | null>(null);
  const [recipients, setRecipients] = useState<string[]>([]);
  const focusRef = useRef<HTMLLIElement>(null);

  const load = useCallback(async () => {
    const [s, t, r] = await Promise.all([
      supabase.from('tender_alert_settings').select('enabled, keywords, exclude_keywords, categories').maybeSingle(),
      supabase.rpc('my_tender_matches', { p_days: 14, p_all: true }),
      supabase.from('reminder_recipients').select('email').order('created_at'),
    ]);
    const e = s.error || t.error;
    if (e) return setError(friendlyError(e));
    setError(null);
    const st = (s.data as Settings | null) ?? null;
    setSaved(st);
    setDraft(st ?? EMPTY);
    setRows((t.data as FeedTender[]) ?? []);
    setRecipients(((r.data as { email: string }[]) ?? []).map((x) => x.email));
  }, []);
  useEffect(() => { load(); }, [load]);

  const dirty = JSON.stringify(draft) !== JSON.stringify(saved ?? EMPTY);
  const matches = useMemo(() => rows?.filter((r) => r.matches) ?? [], [rows]);
  const focused = rows?.find((r) => r.id === focusId) ?? null;
  // An emailed tender opens even if the keywords have changed since.
  const shown = tab === 'matches' ? (focused && !focused.matches ? [focused, ...matches] : matches) : rows ?? [];

  useEffect(() => {
    if (focusId && rows) focusRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [focusId, rows]);

  const save = async () => {
    setSaving(true);
    const { error: e } = await supabase.from('tender_alert_settings').upsert(draft, { onConflict: 'company_id' });
    setSaving(false);
    if (e) return toast(friendlyError(e));
    toast(draft.enabled && draft.keywords.length ? 'Saved. Matching tenders will be emailed each morning.' : 'Saved.');
    load();
  };

  const add = async (t: FeedTender) => {
    if (t.added_tender_id) return onOpenTender(t.added_tender_id);
    setAdding(t.id);
    const { data, error: e } = await supabase.rpc('import_public_tender', { p_id: t.id });
    setAdding(null);
    if (e || !data) return toast(friendlyError(e));
    toast('Added. Fetching the documents from eTenders…');
    onOpenTender(data as string);
  };

  if (error)
    return (
      <div className="page">
        <div className="page-head"><div><h1>Find tenders</h1></div></div>
        <div className="callout crit">
          <b>Couldn't load new tenders</b>
          {error} If it mentions something that does not exist, run the latest file in supabase/migrations in the Supabase SQL editor.
        </div>
      </div>
    );

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Find tenders</h1>
          <p>New government tenders from the eTender Portal, matched to your keywords. Matches are emailed to you every morning.</p>
        </div>
      </div>

      <AlertSettings
        draft={draft}
        setDraft={setDraft}
        dirty={dirty}
        saving={saving}
        hasSaved={!!saved}
        recipients={recipients}
        onSave={save}
        onOpenCompany={onOpenCompany}
        previewCount={rows ? countMatches(rows, draft) : null}
      />

      <section className="panel">
        <div className="list-tools">
          <div className="dtabs" role="tablist" aria-label="Show">
            <button role="tab" data-tone="cobalt" aria-selected={tab === 'matches'} onClick={() => setTab('matches')}>
              Your matches <span className="n">{matches.length}</span>
            </button>
            <button role="tab" data-tone="slate" aria-selected={tab === 'all'} onClick={() => setTab('all')}>
              All new tenders <span className="n">{rows?.length ?? 0}</span>
            </button>
          </div>
        </div>
        {!rows ? (
          <p className="panel-body muted">Loading…</p>
        ) : shown.length === 0 ? (
          <div className="empty-state">
            <b>{tab === 'matches' ? (saved?.keywords.length ? 'No matches in the last 14 days' : 'Add keywords to see your matches') : 'No new tenders yet'}</b>
            <p className="muted">
              {tab === 'matches'
                ? saved?.keywords.length
                  ? 'Try broader keywords, or look through all new tenders. New ones arrive every few hours.'
                  : 'Pick words that describe your work, like software or website, and save them above.'
                : 'The tender feed fills up within a few hours of the worker starting.'}
            </p>
            {tab === 'matches' && <button className="btn" onClick={() => setTab('all')}>See all new tenders</button>}
          </div>
        ) : (
          <ul className="feed-list">
            {shown.map((t) => (
              <FeedItem key={t.id} t={t} focus={t.id === focusId} ref={t.id === focusId ? focusRef : undefined} adding={adding === t.id} onAdd={() => add(t)} />
            ))}
          </ul>
        )}
        <div className="panel-foot small muted">
          Source: National Treasury eTender Portal, <a href="https://data.etenders.gov.za" target="_blank" rel="noreferrer">data.etenders.gov.za</a>. Tenders from the last 14 days that are still open.
          Always check the tender on eTenders for the latest details.
        </div>
      </section>
    </div>
  );
}

// Same rule as the database (keyword at the start of a word), for the live count while editing.
function countMatches(rows: FeedTender[], s: Settings): number {
  if (!s.keywords.length) return 0;
  const re = (k: string) => new RegExp('(^|[^a-z0-9])' + k.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const inc = s.keywords.map(re);
  const exc = s.exclude_keywords.map(re);
  return rows.filter((t) => {
    const text = [t.reference_no, t.description, t.buyer].join(' ');
    return inc.some((r) => r.test(text)) && !exc.some((r) => r.test(text)) && (!s.categories.length || (t.category && s.categories.includes(t.category)));
  }).length;
}

function AlertSettings({ draft, setDraft, dirty, saving, hasSaved, recipients, onSave, onOpenCompany, previewCount }: {
  draft: Settings;
  setDraft: (s: Settings) => void;
  dirty: boolean;
  saving: boolean;
  hasSaved: boolean;
  recipients: string[];
  onSave: () => void;
  onOpenCompany: () => void;
  previewCount: number | null;
}) {
  const [word, setWord] = useState('');
  const [exclude, setExclude] = useState('');
  const addWord = (w: string, field: 'keywords' | 'exclude_keywords' = 'keywords') => {
    const k = w.trim().toLowerCase();
    if (k.length < 2 || draft[field].includes(k) || draft[field].length >= 25) return;
    setDraft({ ...draft, [field]: [...draft[field], k] });
  };
  const remove = (k: string, field: 'keywords' | 'exclude_keywords') => setDraft({ ...draft, [field]: draft[field].filter((x) => x !== k) });
  const toggleCat = (c: string) =>
    setDraft({ ...draft, categories: draft.categories.includes(c) ? draft.categories.filter((x) => x !== c) : [...draft.categories, c] });

  return (
    <section className="panel" aria-labelledby="alerts-head">
      <div className="panel-head">
        <h2 id="alerts-head"><BellRing className="ico" aria-hidden="true" /> New tender alerts</h2>
        <label className="check-inline">
          <input type="checkbox" checked={draft.enabled} onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })} />
          Email me each morning
        </label>
      </div>
      <div className="panel-body alerts-body">
        <div className="field">
          <span>Keywords: tenders that mention any of these</span>
          <div className="chips-input">
            {draft.keywords.map((k) => (
              <span key={k} className="chip-tag">{k}<button type="button" onClick={() => remove(k, 'keywords')} aria-label={`Remove ${k}`}><X className="ico" /></button></span>
            ))}
            <input
              className="input"
              value={word}
              placeholder={draft.keywords.length ? 'Add another…' : 'e.g. software, then Enter'}
              onChange={(e) => setWord(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); addWord(word); setWord(''); }
              }}
              onBlur={() => { if (word.trim()) { addWord(word); setWord(''); } }}
              maxLength={60}
              aria-label="Add a keyword"
            />
          </div>
          {draft.keywords.length < 3 && (
            <div className="suggest">
              <span className="small muted">Ideas:</span>
              {SUGGESTIONS.filter((s) => !draft.keywords.includes(s.toLowerCase())).slice(0, 8).map((s) => (
                <button key={s} type="button" className="btn ghost chip" onClick={() => addWord(s)}><Plus className="ico" aria-hidden="true" />{s}</button>
              ))}
            </div>
          )}
        </div>

        <fieldset className="cat-row">
          <legend className="small">Categories <span className="muted">(none ticked = all)</span></legend>
          {CATEGORIES.map(([c, label]) => (
            <label key={c} className="check-inline">
              <input type="checkbox" checked={draft.categories.includes(c)} onChange={() => toggleCat(c)} /> {label}
            </label>
          ))}
        </fieldset>

        <details className="history">
          <summary className="small"><ChevronRight className="ico" aria-hidden="true" />Leave out tenders that mention… {draft.exclude_keywords.length > 0 && `(${draft.exclude_keywords.length})`}</summary>
          <div className="chips-input" style={{ marginTop: 8 }}>
            {draft.exclude_keywords.map((k) => (
              <span key={k} className="chip-tag muted-tag">{k}<button type="button" onClick={() => remove(k, 'exclude_keywords')} aria-label={`Remove ${k}`}><X className="ico" /></button></span>
            ))}
            <input
              className="input"
              value={exclude}
              placeholder="e.g. cleaning, catering"
              onChange={(e) => setExclude(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); addWord(exclude, 'exclude_keywords'); setExclude(''); } }}
              onBlur={() => { if (exclude.trim()) { addWord(exclude, 'exclude_keywords'); setExclude(''); } }}
              maxLength={60}
              aria-label="Add a word to leave out"
            />
          </div>
        </details>

        <div className="alerts-foot">
          <p className="small muted" style={{ margin: 0 }}>
            {previewCount !== null && draft.keywords.length > 0 && <><b className="ink">{previewCount}</b> open tender{previewCount === 1 ? '' : 's'} from the last 14 days match. </>}
            {recipients.length
              ? <>Emails go to {recipients.join(', ')}. <button type="button" className="login-toggle" onClick={onOpenCompany}>Change</button></>
              : <>No one is on your reminder list yet: <button type="button" className="login-toggle" onClick={onOpenCompany}>add an email address</button>.</>}
          </p>
          <button className="btn primary" onClick={onSave} disabled={saving || (!dirty && hasSaved)}>{saving ? 'Saving…' : hasSaved && !dirty ? 'Saved' : 'Save alerts'}</button>
        </div>
      </div>
    </section>
  );
}

const FeedItem = forwardRef<HTMLLIElement, { t: FeedTender; focus: boolean; adding: boolean; onAdd: () => void }>(function FeedItem({ t, focus, adding, onAdd }, ref) {
  const c = t.closing_at ? closingIn(t.closing_at) : null;
  return (
    <li ref={ref} className={`feed-item ${focus ? 'focus' : ''}`}>
      <div className="what">
        <b className="feed-title">{t.description || t.reference_no || 'Untitled tender'}</b>
        <div className="meta">
          {t.reference_no && <span className="mono">{t.reference_no}</span>}
          {t.buyer && <span>{t.buyer}</span>}
          {t.category && <span>{CATEGORY_NAME[t.category] ?? t.category}</span>}
          {t.method && <span>{t.method}</span>}
        </div>
        <div className="meta">
          {t.closing_at ? <span>Closes {fmtDateTime(t.closing_at)}</span> : <span>Closing date not given</span>}
          {c && <span className={`pill ${c.tone}`}>{c.label}</span>}
          {t.matches && <span className="pill accent">Matches your keywords</span>}
        </div>
        {t.documents.length > 0 && (
          <details className="history feed-docs">
            <summary className="small"><ChevronRight className="ico" aria-hidden="true" />{t.documents.length} document{t.documents.length === 1 ? '' : 's'} on eTenders</summary>
            <ul>
              {t.documents.map((d) => (
                <li key={d.url}><a href={d.url} target="_blank" rel="noreferrer">{d.title}<ExternalLink className="ico" aria-hidden="true" /></a></li>
              ))}
            </ul>
          </details>
        )}
      </div>
      <div className="actions">
        {t.added_tender_id ? (
          <button className="btn" onClick={onAdd}>Open tender</button>
        ) : (
          <button className="btn primary" onClick={onAdd} disabled={adding}>{adding ? 'Adding…' : 'Add to Tender Intelligence'}</button>
        )}
      </div>
    </li>
  );
});
