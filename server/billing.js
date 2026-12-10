import crypto from 'node:crypto'

export const planDefinitions = {
  single_user: { label: 'Single User', projectLimit: 100, seatLimit: 1, priceEnv: 'STRIPE_PRICE_SINGLE_USER' },
  team_10: { label: '10 Users', projectLimit: 300, seatLimit: 10, priceEnv: 'STRIPE_PRICE_10_USERS' },
  unlimited: { label: 'Unlimited', projectLimit: null, seatLimit: 1, priceEnv: 'STRIPE_PRICE_UNLIMITED' },
  custom: { label: 'Custom', projectLimit: null, seatLimit: null, priceEnv: null },
}

export function isSubscriptionActive(account, now = Date.now()) {
  return ['active', 'trialing'].includes(account.subscription_status)
    && Number(account.subscription_period_end) > now
}

export function canCreateProject(account, periodProjectCount, now = Date.now()) {
  if (account.plan_key === 'free') {
    return account.free_payment_method_verified === true && periodProjectCount < 1
  }
  if (!isSubscriptionActive(account, now)) return false
  if (account.project_limit === null || account.project_limit === undefined) return true
  return periodProjectCount < Number(account.project_limit)
}

export function canManageAccount(member, accountId) {
  return (member?.account_id ?? member?.accountId) === accountId && member?.role === 'moderator'
}

export function stripePriceIds(environment = process.env) {
  return Object.fromEntries(
    Object.entries(planDefinitions)
      .filter(([, plan]) => plan.priceEnv && environment[plan.priceEnv])
      .map(([key, plan]) => [key, environment[plan.priceEnv]]),
  )
}

export function subscriptionAccountUpdate(subscription, environment = process.env) {
  const accountId = subscription.metadata?.accountId
  const items = subscription.items?.data
  if (!Array.isArray(items) || items.length !== 1) return null
  const priceId = items[0]?.price?.id
  const configuredPrice = Object.entries(stripePriceIds(environment)).find(([, configuredId]) => configuredId === priceId)
  if (!configuredPrice) return null
  const planKey = configuredPrice[0]
  const plan = planDefinitions[planKey]
  if (!accountId || !plan || planKey === 'custom') return null
  return {
    accountId,
    planKey,
    status: subscription.status,
    projectLimit: plan.projectLimit,
    seatLimit: plan.seatLimit,
    periodStart: Number(subscription.current_period_start) * 1000,
    periodEnd: Number(subscription.current_period_end) * 1000,
    stripeCustomerId: typeof subscription.customer === 'string' ? subscription.customer : subscription.customer?.id,
    stripeSubscriptionId: subscription.id,
    cancelAtPeriodEnd: Boolean(subscription.cancel_at_period_end),
  }
}

export function verifyStripeSignature(payload, signatureHeader, secret, now = Date.now(), toleranceSeconds = 300) {
  if (!Buffer.isBuffer(payload) || !signatureHeader || !secret) return false
  const pieces = signatureHeader.split(',').map((part) => part.split('=', 2))
  const timestamp = Number(pieces.find(([key]) => key === 't')?.[1])
  const signatures = pieces.filter(([key]) => key === 'v1').map(([, value]) => value)
  if (!Number.isInteger(timestamp) || Math.abs(Math.floor(now / 1000) - timestamp) > toleranceSeconds || !signatures.length) return false
  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(payload).digest()
  return signatures.some((signature) => {
    if (!/^[a-f0-9]{64}$/i.test(signature)) return false
    return crypto.timingSafeEqual(Buffer.from(signature, 'hex'), expected)
  })
}
