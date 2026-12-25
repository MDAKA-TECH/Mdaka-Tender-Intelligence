// billing — Supabase Edge Function (Deno). Two ways in:
//  * The app (signed-in user's token), POST {"period": "month" | "year"}: records a pending payment,
//    creates a Yoco checkout and returns {redirectUrl} to send the person to Yoco's payment page.
//  * Yoco's webhook (has webhook-signature headers): verifies it, and on payment.succeeded adds a month
//    or a year of Pro to the company (apply_payment, migration 0011).
//
// Secrets: YOCO_SECRET_KEY (sk_test_… while testing, sk_live_… when live), YOCO_WEBHOOK_SECRET (whsec_…,
// returned once when the webhook is registered), APP_URL. Optional: PRO_MONTH_CENTS, PRO_YEAR_CENTS.
// Deploy with --no-verify-jwt: Yoco's calls carry no Supabase token; this function checks both itself.

import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2.45.4';
import { createCheckout, handleEvent, prices, verifyWebhook, type BillingDb, type Period } from './billing.ts';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

function env(name: string): string {
  const v = Deno.env.get(name);
  if (!v) throw new Error(`Missing secret ${name}. Set it with: supabase secrets set ${name}=...`);
  return v;
}

function db(sb: SupabaseClient): BillingDb {
  return {
    async findPayment(paymentId, checkoutId) {
      let q = sb.from('payments').select('id, amount_cents');
      if (paymentId && /^[0-9a-f-]{36}$/i.test(paymentId)) q = q.eq('id', paymentId);
      else if (checkoutId) q = q.eq('checkout_id', checkoutId);
      else return null;
      const { data, error } = await q.maybeSingle();
      if (error) throw new Error(error.message);
      return data;
    },
    async apply(paymentId, yocoPaymentId, amountCents) {
      const { data, error } = await sb.rpc('apply_payment', { p_payment: paymentId, p_yoco_payment_id: yocoPaymentId, p_amount_cents: amountCents });
      if (error) throw new Error(error.message);
      return String(data);
    },
  };
}

async function startCheckout(req: Request, sb: SupabaseClient): Promise<Response> {
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
  const { data: auth } = token ? await sb.auth.getUser(token) : { data: { user: null } };
  const user = auth?.user;
  if (!user) return json({ error: 'Sign in first.' }, 401);
  if (user.is_anonymous) return json({ error: 'Sign up free first, then upgrade.' }, 403);

  const { data: me } = await sb.from('users').select('company_id').eq('id', user.id).maybeSingle();
  if (!me) return json({ error: 'Finish setting up your company first.' }, 400);

  const body = await req.json().catch(() => ({}));
  const period: Period = body?.period === 'year' ? 'year' : 'month';
  const amount = prices((k) => Deno.env.get(k))[period];

  const { data: pay, error } = await sb.from('payments')
    .insert({ company_id: me.company_id, created_by: user.id, period, amount_cents: amount })
    .select('id').single();
  if (error || !pay) return json({ error: error?.message ?? 'Could not start the payment.' }, 500);

  try {
    const co = await createCheckout(fetch, env('YOCO_SECRET_KEY'), { amountCents: amount, paymentId: pay.id, companyId: me.company_id, period, appUrl: env('APP_URL') });
    await sb.from('payments').update({ checkout_id: co.id }).eq('id', pay.id);
    return json({ redirectUrl: co.redirectUrl });
  } catch (e) {
    await sb.from('payments').update({ status: 'failed' }).eq('id', pay.id);
    console.error('checkout failed', e);
    return json({ error: 'Yoco could not start the payment. Try again in a minute.' }, 502);
  }
}

async function webhook(req: Request, sb: SupabaseClient): Promise<Response> {
  const raw = await req.text();
  const ok = await verifyWebhook(env('YOCO_WEBHOOK_SECRET'), {
    id: req.headers.get('webhook-id'), timestamp: req.headers.get('webhook-timestamp'), signature: req.headers.get('webhook-signature'),
  }, raw);
  if (!ok) return json({ error: 'Invalid signature' }, 403);
  const out = await handleEvent(db(sb), JSON.parse(raw));
  console.log('yoco webhook', out.result);
  return json({ ok: true }, out.status);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'Use POST.' }, 405);
  try {
    const sb = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });
    return req.headers.get('webhook-signature') ? await webhook(req, sb) : await startCheckout(req, sb);
  } catch (e) {
    console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
