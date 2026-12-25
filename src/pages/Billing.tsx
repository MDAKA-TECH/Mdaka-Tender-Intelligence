import { useEffect, useState } from 'react';
import { Check, CreditCard, Sparkles } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { PRICES, rand, usePlan, type PlanInfo } from '../lib/plan';
import { fmtDate, fmtDateTime } from '../lib/dates';
import { useToast } from '../components/ui';

// Plan & billing: this month's usage, Free vs Pro, and paying through Yoco (prepaid; no auto-renewal).

interface Payment {
  id: string;
  period: 'month' | 'year';
  amount_cents: number;
  status: 'pending' | 'paid' | 'failed';
  created_at: string;
  paid_at: string | null;
  plan_until: string | null;
}

const FEATURES: [string, string, string][] = [
  ['Tenders checked by the AI', '2 a month', '30 a month'],
  ['Questions in the Ask tab', '10 a month', '200 a month'],
  ['Reminder email addresses', '1', '3'],
  ['Document vault and expiry reminders', 'Yes', 'Yes'],
  ['New tender alerts', 'Yes', 'Yes'],
];

export default function Billing({ status }: { status?: string }) {
  const toast = useToast();
  const { plan, refresh } = usePlan();
  const [payments, setPayments] = useState<Payment[] | null>(null);
  const [busy, setBusy] = useState<'month' | 'year' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(status === 'success');
  const [startUntil] = useState(plan?.plan_until ?? null);

  const loadPayments = () =>
    supabase
      .from('payments')
      .select('id, period, amount_cents, status, created_at, paid_at, plan_until')
      .order('created_at', { ascending: false })
      .limit(20)
      .then(({ data }) => setPayments((data as Payment[]) ?? []));

  useEffect(() => { loadPayments(); }, []);

  // Back from Yoco: the webhook usually lands within seconds; wait for it to extend the plan.
  useEffect(() => {
    if (!waiting) return;
    let n = 0;
    const t = window.setInterval(async () => {
      n++;
      const p = await refresh();
      loadPayments();
      if ((p?.plan_until && p.plan_until !== startUntil) || n > 30) {
        window.clearInterval(t);
        setWaiting(false);
        if (p?.plan_until && p.plan_until !== startUntil) toast('Payment received. You’re on Pro.');
        history.replaceState(null, '', '#/billing');
      }
    }, 2000);
    return () => window.clearInterval(t);
  }, [waiting]); // eslint-disable-line react-hooks/exhaustive-deps

  const pay = async (period: 'month' | 'year') => {
    setBusy(period);
    setError(null);
    const { data, error: e } = await supabase.functions.invoke('billing', { body: { period } });
    if (e || !data?.redirectUrl) {
      let msg = e?.message ?? 'Could not start the payment.';
      try {
        const body = await (e as { context?: Response })?.context?.json();
        if (body?.error) msg = body.error;
      } catch { /* keep message */ }
      if (/Failed to send a request|FunctionsFetchError/i.test(msg)) msg = 'Payments are not switched on yet (the billing function is not deployed).';
      setBusy(null);
      return setError(msg);
    }
    window.location.href = data.redirectUrl;   // Yoco's secure payment page
  };

  const pro = plan?.plan === 'pro';
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Plan &amp; billing</h1>
          <p>Pay as you go, a month or a year at a time. Nothing renews by itself, and nothing is deleted if you stop.</p>
        </div>
      </div>

      {status === 'cancelled' && !waiting && <div className="callout">The payment was cancelled. Nothing was charged.</div>}
      {status === 'failed' && !waiting && <div className="callout warn"><b>The payment didn't go through</b>Nothing was charged. Try again, or use another card.</div>}
      {waiting && (
        <div className="callout" role="status"><b>Confirming your payment with Yoco…</b>This usually takes a few seconds. You can leave this page; Pro switches on as soon as Yoco confirms.</div>
      )}

      {plan && <Usage plan={plan} />}

      <section className="panel" aria-labelledby="plans-head">
        <div className="panel-head"><h2 id="plans-head">Plans</h2></div>
        <div className="plans">
          <div className={`plan-card ${!pro ? 'current' : ''}`}>
            <div className="plan-name">Free</div>
            <div className="plan-price"><b>R0</b></div>
            <p className="small muted">To see how it works on real bids.</p>
            <ul>{FEATURES.map(([f, free]) => <li key={f}><Check className="ico" aria-hidden="true" /><span>{f}: <b>{free}</b></span></li>)}</ul>
            {!pro && <span className="stab soft" data-tone="slate">Your plan</span>}
          </div>
          <div className={`plan-card pro ${pro ? 'current' : ''}`}>
            <div className="plan-name"><Sparkles className="ico" aria-hidden="true" />Pro</div>
            <div className="plan-price"><b>{rand(PRICES.month)}</b><span>/month</span></div>
            <p className="small muted">or {rand(PRICES.year)} for a year: 2 months free.</p>
            <ul>{FEATURES.map(([f, , p]) => <li key={f}><Check className="ico" aria-hidden="true" /><span>{f}: <b>{p}</b></span></li>)}</ul>
            <div className="plan-buy">
              <button className="btn primary" onClick={() => pay('month')} disabled={!!busy || waiting}>
                <CreditCard className="ico" aria-hidden="true" />{busy === 'month' ? 'Opening Yoco…' : `${pro ? 'Add a month' : 'Pay'} ${rand(PRICES.month)}`}
              </button>
              <button className="btn" onClick={() => pay('year')} disabled={!!busy || waiting}>
                {busy === 'year' ? 'Opening Yoco…' : `${pro ? 'Add a year' : 'Pay for a year'} ${rand(PRICES.year)}`}
              </button>
            </div>
            {pro && <span className="stab soft" data-tone="slate">Your plan</span>}
            {pro && plan?.plan_until && <p className="small muted" style={{ margin: 0 }}>Pro until {fmtDate(plan.plan_until)}. Paying now adds to the end of that.</p>}
          </div>
        </div>
        {error && <div className="callout crit" style={{ margin: '0 20px 16px' }}>{error}</div>}
        <div className="panel-foot small muted">
          Card payments are handled by Yoco on their secure page; your card details never reach Tender Intelligence. Prices include VAT where applicable.
          We email you 7 days and 1 day before Pro ends.
        </div>
      </section>

      <section className="panel" aria-labelledby="pay-head">
        <div className="panel-head"><h2 id="pay-head">Payments</h2></div>
        {!payments ? (
          <p className="panel-body muted">Loading…</p>
        ) : payments.filter((p) => p.status !== 'pending' || Date.now() - new Date(p.created_at).getTime() < 3_600_000).length === 0 ? (
          <p className="panel-body muted">No payments yet.</p>
        ) : (
          <div className="table-wrap">
            <table className="pay-table">
              <thead><tr><th>Date</th><th>For</th><th>Amount</th><th>Status</th></tr></thead>
              <tbody>
                {payments.filter((p) => p.status !== 'pending' || Date.now() - new Date(p.created_at).getTime() < 3_600_000).map((p) => (
                  <tr key={p.id}>
                    <td className="mono">{fmtDateTime(p.paid_at ?? p.created_at)}</td>
                    <td>Pro, 1 {p.period}{p.plan_until ? <span className="small muted"> · until {fmtDate(p.plan_until)}</span> : null}</td>
                    <td className="mono">{rand(p.amount_cents / 100)}</td>
                    <td>{p.status === 'paid' ? <span className="pill ok">Paid</span> : p.status === 'failed' ? <span className="pill crit">Not completed</span> : <span className="pill warn">Waiting</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function Usage({ plan }: { plan: PlanInfo }) {
  const rows: [string, number, number][] = [
    ['Tenders checked by the AI', plan.used.ai_tenders, plan.limits.ai_tenders],
    ['Questions asked', plan.used.questions, plan.limits.questions],
  ];
  const resets = new Date(plan.resets_on + 'T00:00:00').toLocaleDateString('en-ZA', { day: 'numeric', month: 'long' });
  return (
    <section className="panel" aria-labelledby="usage-head">
      <div className="panel-head">
        <h2 id="usage-head">This month</h2>
        <span className="small muted">{plan.plan === 'pro' ? 'Pro' : 'Free'} plan · starts again on {resets}</span>
      </div>
      <div className="panel-body usage">
        {rows.map(([label, used, limit]) => {
          const pct = Math.min(100, Math.round((used / Math.max(limit, 1)) * 100));
          const tone = used >= limit ? 'crit' : pct >= 75 ? 'review' : 'ready';
          return (
            <div key={label} className="usage-row">
              <div className="usage-top"><span>{label}</span><b className="mono">{used} / {limit}</b></div>
              <div className="meter" data-tone={tone} role="progressbar" aria-valuenow={used} aria-valuemax={limit} aria-label={label}>
                <i style={{ transform: `scaleX(${pct / 100})` }} />
              </div>
            </div>
          );
        })}
        <p className="small muted" style={{ margin: 0 }}>Re-running the AI on a tender already checked this month doesn't count again.</p>
      </div>
    </section>
  );
}
