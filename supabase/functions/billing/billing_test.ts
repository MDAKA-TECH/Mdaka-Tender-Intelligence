import { deepStrictEqual as assertEquals, ok as assert } from 'node:assert/strict';
import { createCheckout, handleEvent, prices, sign, verifyWebhook, type BillingDb } from './billing.ts';

const SECRET = 'whsec_' + btoa('a-test-secret-of-32-bytes-length!');

Deno.test('prices default to R299 / R2,990, overridable', () => {
  assertEquals(prices(), { month: 29900, year: 299000 });
  assertEquals(prices((k) => (k === 'PRO_MONTH_CENTS' ? '34900' : 'oops')), { month: 34900, year: 299000 });
});

Deno.test('webhook signature: valid, tampered, stale, multiple signatures', async () => {
  const body = '{"type":"payment.succeeded"}';
  const now = 1_800_000_000;
  const sig = await sign(SECRET, 'msg_1', String(now), body);
  const h = { id: 'msg_1', timestamp: String(now), signature: `v1,${sig}` };
  assert(await verifyWebhook(SECRET, h, body, now));
  assert(await verifyWebhook(SECRET, { ...h, signature: `v1,bogus v1,${sig}` }, body, now));
  assert(!(await verifyWebhook(SECRET, h, body.replace('succeeded', 'failed'), now)));
  assert(!(await verifyWebhook(SECRET, h, body, now + 600)));                       // replayed 10 minutes later
  assert(!(await verifyWebhook(SECRET, { ...h, signature: null }, body, now)));
  assert(!(await verifyWebhook('whsec_' + btoa('another-secret-entirely-here!!!!'), h, body, now)));
});

Deno.test('checkout request to Yoco', async () => {
  let sent: any;
  const fake = (async (url: string, init: RequestInit) => {
    sent = { url, init };
    return new Response(JSON.stringify({ id: 'ch_123', redirectUrl: 'https://c.yoco.com/checkout/ch_123' }), { status: 200 });
  }) as unknown as typeof fetch;
  const co = await createCheckout(fake, 'sk_test_x', { amountCents: 29900, paymentId: 'p1', companyId: 'c1', period: 'month', appUrl: 'https://app.test/' });
  assertEquals(co, { id: 'ch_123', redirectUrl: 'https://c.yoco.com/checkout/ch_123' });
  assertEquals(sent.url, 'https://payments.yoco.com/api/checkouts');
  const h = sent.init.headers as Record<string, string>;
  assertEquals(h.Authorization, 'Bearer sk_test_x');
  assertEquals(h['Idempotency-Key'], 'p1');
  const body = JSON.parse(sent.init.body);
  assertEquals(body.amount, 29900);
  assertEquals(body.currency, 'ZAR');
  assertEquals(body.successUrl, 'https://app.test/#/billing?status=success');
  assertEquals(body.metadata.paymentId, 'p1');
  const failing = (async () => new Response('{"message":"bad key"}', { status: 403 })) as unknown as typeof fetch;
  await createCheckout(failing, 'x', { amountCents: 1, paymentId: 'p', companyId: 'c', period: 'month', appUrl: 'a' }).then(
    () => assert(false, 'should throw'), (e) => assert(String(e).includes('Yoco 403')));
});

Deno.test('payment.succeeded applies once to the right payment; others ignored', async () => {
  const applied: unknown[] = [];
  const db: BillingDb = {
    findPayment: async (pid, cid) => (pid === 'pay-1' || cid === 'ch_1' ? { id: 'pay-1', amount_cents: 29900 } : null),
    apply: async (id, yoco, amount) => {
      applied.push([id, yoco, amount]);
      if (amount !== 29900) throw new Error('Amount 100 does not match payment pay-1 (expected 29900)');
      return '2027-01-25T10:00:00Z';
    },
  };
  assertEquals((await handleEvent(db, { type: 'payment.refunded' })).result, 'ignored payment.refunded');
  assertEquals(await handleEvent(db, { type: 'payment.succeeded', payload: { id: 'p_9', amount: 29900, metadata: { checkoutId: 'ch_1' } } }),
    { status: 200, result: 'pro until 2027-01-25T10:00:00Z' });
  assertEquals((await handleEvent(db, { type: 'payment.succeeded', payload: { metadata: { checkoutId: 'ch_other' } } })).result, 'no matching payment');
  const wrong = await handleEvent(db, { type: 'payment.succeeded', payload: { id: 'p_10', amount: 100, metadata: { paymentId: 'pay-1' } } });
  assert(wrong.result.startsWith('not applied'));
  assertEquals(applied, [['pay-1', 'p_9', 29900], ['pay-1', 'p_10', 100]]);
});
