// Billing logic for the `billing` Edge Function, kept free of HTTP and Supabase so it can be tested.
//
// Pro is prepaid through Yoco's Checkout API (https://developer.yoco.com): the app asks this function
// for a checkout, the person pays on Yoco's page, and Yoco's webhook (payment.succeeded) confirms it.
// Only the webhook adds Pro time; the success page only waits for it.

export type Period = 'month' | 'year';

// Prices in cents (ZAR). Override with PRO_MONTH_CENTS / PRO_YEAR_CENTS secrets if they change.
export function prices(env: (k: string) => string | undefined = () => undefined): Record<Period, number> {
  const n = (k: string, d: number) => {
    const v = Number(env(k));
    return Number.isInteger(v) && v >= 200 ? v : d;
  };
  return { month: n('PRO_MONTH_CENTS', 29900), year: n('PRO_YEAR_CENTS', 299000) };
}

export const YOCO_CHECKOUTS = 'https://payments.yoco.com/api/checkouts';

export interface Checkout {
  id: string;
  redirectUrl: string;
}

export async function createCheckout(
  fetchFn: typeof fetch,
  secretKey: string,
  o: { amountCents: number; paymentId: string; companyId: string; period: Period; appUrl: string },
): Promise<Checkout> {
  const base = o.appUrl.replace(/\/+$/, '');
  const res = await fetchFn(YOCO_CHECKOUTS, {
    method: 'POST',
    headers: { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': o.paymentId },
    body: JSON.stringify({
      amount: o.amountCents,
      currency: 'ZAR',
      successUrl: `${base}/#/billing?status=success`,
      cancelUrl: `${base}/#/billing?status=cancelled`,
      failureUrl: `${base}/#/billing?status=failed`,
      metadata: { paymentId: o.paymentId, companyId: o.companyId, period: o.period, product: 'Tender Intelligence Pro' },
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Yoco ${res.status}: ${text.slice(0, 300)}`);
  const data = JSON.parse(text);
  if (!data.id || !data.redirectUrl) throw new Error('Yoco returned no checkout link.');
  return { id: data.id, redirectUrl: data.redirectUrl };
}

// ---------------------------------------------------------------- webhook signature (Standard Webhooks)
// Signed content: `${webhook-id}.${webhook-timestamp}.${raw body}`, HMAC-SHA256 with the base64-decoded
// part of the whsec_ secret, base64 encoded; webhook-signature holds "v1,<sig>" entries separated by spaces.

const b64ToBytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const bytesToB64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));

export async function sign(secret: string, id: string, timestamp: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', b64ToBytes(secret.replace(/^whsec_/, '')), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${timestamp}.${body}`));
  return bytesToB64(new Uint8Array(mac));
}

function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verifyWebhook(
  secret: string,
  h: { id: string | null; timestamp: string | null; signature: string | null },
  body: string,
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = 180,
): Promise<boolean> {
  if (!h.id || !h.timestamp || !h.signature) return false;
  const ts = Number(h.timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > toleranceSeconds) return false;
  const expected = await sign(secret, h.id, h.timestamp, body);
  return h.signature.split(' ').some((part) => {
    const [, sig] = part.split(',');
    return !!sig && sameString(sig, expected);
  });
}

// ---------------------------------------------------------------- handling a verified event

export interface BillingDb {
  findPayment(paymentId: string | null, checkoutId: string | null): Promise<{ id: string; amount_cents: number } | null>;
  apply(paymentId: string, yocoPaymentId: string | null, amountCents: number): Promise<string>;
}

export async function handleEvent(db: BillingDb, event: any): Promise<{ status: number; result: string }> {
  if (event?.type !== 'payment.succeeded') return { status: 200, result: `ignored ${event?.type ?? 'unknown'}` };
  const p = event.payload ?? {};
  const meta = p.metadata ?? {};
  const payment = await db.findPayment(meta.paymentId ?? null, meta.checkoutId ?? null);
  // Not ours (another integration on the same Yoco account): acknowledge so Yoco stops retrying.
  if (!payment) return { status: 200, result: 'no matching payment' };
  const amount = typeof p.amount === 'number' ? p.amount : payment.amount_cents;
  try {
    const until = await db.apply(payment.id, p.id ?? null, amount);
    return { status: 200, result: `pro until ${until}` };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // A wrong amount won't fix itself on a retry; anything else (database down) should be retried.
    if (/does not match/.test(msg)) return { status: 200, result: `not applied: ${msg}` };
    throw e;
  }
}
