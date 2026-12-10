import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import test from 'node:test'
import { canCreateProject, canManageAccount, subscriptionAccountUpdate, verifyStripeSignature } from '../server/billing.js'

const now = Date.UTC(2026, 0, 1)

test('free projects require verified payment setup and permit one creation only', () => {
  const account = { plan_key: 'free', free_payment_method_verified: false }
  assert.equal(canCreateProject(account, 0, now), false)
  assert.equal(canCreateProject({ ...account, free_payment_method_verified: true }, 0, now), true)
  assert.equal(canCreateProject({ ...account, free_payment_method_verified: true }, 1, now), false)
})

test('paid project limits require an active unexpired subscription and reset by billing period', () => {
  const account = {
    plan_key: 'single_user',
    subscription_status: 'active',
    subscription_period_end: now + 1000,
    project_limit: 100,
  }
  assert.equal(canCreateProject(account, 99, now), true)
  assert.equal(canCreateProject(account, 100, now), false)
  assert.equal(canCreateProject({ ...account, subscription_status: 'past_due' }, 0, now), false)
  assert.equal(canCreateProject({ ...account, subscription_period_end: now }, 0, now), false)
  assert.equal(canCreateProject({ ...account, plan_key: 'unlimited', project_limit: null }, 100000, now), true)
})

test('custom project allowance and moderator authorization are explicitly scoped', () => {
  const custom = { plan_key: 'custom', subscription_status: 'active', subscription_period_end: now + 1000, project_limit: 25 }
  assert.equal(canCreateProject(custom, 24, now), true)
  assert.equal(canCreateProject(custom, 25, now), false)
  assert.equal(canManageAccount({ accountId: 'company-a', role: 'moderator' }, 'company-a'), true)
  assert.equal(canManageAccount({ account_id: 'company-a', role: 'member' }, 'company-a'), false)
  assert.equal(canManageAccount({ accountId: 'company-b', role: 'moderator' }, 'company-a'), false)
})

test('subscription events map only recognized plans and preserve provider status and billing periods', () => {
  const mapped = subscriptionAccountUpdate({
    id: 'sub_123',
    customer: 'cus_123',
    status: 'past_due',
    current_period_start: 1767225600,
    current_period_end: 1798761600,
    cancel_at_period_end: true,
    metadata: { accountId: 'account-1', planKey: 'single_user' },
    items: { data: [{ price: { id: 'price-team' } }] },
  }, { STRIPE_PRICE_10_USERS: 'price-team' })
  assert.deepEqual(mapped, {
    accountId: 'account-1',
    planKey: 'team_10',
    status: 'past_due',
    projectLimit: 300,
    seatLimit: 10,
    periodStart: 1767225600000,
    periodEnd: 1798761600000,
    stripeCustomerId: 'cus_123',
    stripeSubscriptionId: 'sub_123',
    cancelAtPeriodEnd: true,
  })
  assert.equal(subscriptionAccountUpdate({ metadata: { accountId: 'account-1', planKey: 'unrecognized' } }), null)
})

test('Stripe signatures are verified against the raw body and timestamp tolerance', () => {
  const secret = 'whsec_test'
  const body = Buffer.from('{"id":"evt_123","type":"setup_intent.succeeded"}')
  const timestamp = Math.floor(now / 1000)
  const signature = crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex')
  const header = `t=${timestamp},v1=${signature}`
  assert.equal(verifyStripeSignature(body, header, secret, now), true)
  assert.equal(verifyStripeSignature(Buffer.from('tampered'), header, secret, now), false)
  assert.equal(verifyStripeSignature(body, header, secret, now + 301000), false)
  assert.equal(verifyStripeSignature(body, header, 'wrong-secret', now), false)
})
