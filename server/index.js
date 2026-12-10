import crypto from 'node:crypto'
import express from 'express'
import { initializeDatabase, pool } from './database.js'
import puppeteer from 'puppeteer'
import chromium from '@sparticuz/chromium'
import PizZip from 'pizzip'
import Docxtemplater from 'docxtemplater'
import ImageModule from 'docxtemplater-image-module-free'
import { appealRightsLabel, complianceLabel } from './document-compliance.js'
import { buildParkingData } from './parking-data.js'
import { buildDevelopmentDescription } from './development-description.js'
import { buildSideRearSetbackData } from './side-rear-setback-data.js'
import { buildWallsOnBoundaryData } from './walls-on-boundary-data.js'
import { buildDevelopmentSummary } from '../shared/development-summary.js'
import { canCreateProject, canManageAccount, planDefinitions, stripePriceIds, subscriptionAccountUpdate, verifyStripeSignature } from './billing.js'

const app = express()
const port = Number(process.env.PORT || 3001)
const allowedOrigins = new Set((process.env.CORS_ORIGIN || process.env.FRONTEND_URL || 'http://localhost:5173').split(',').map((origin) => origin.trim()).filter(Boolean))
const sessionCookieAttributes = `HttpOnly; Path=/; SameSite=${process.env.NODE_ENV === 'production' ? 'None; Secure' : 'Lax'}`
const vicmapUrl = 'https://services-ap1.arcgis.com/P744lA0wf4LlBZ84/arcgis/rest/services/Vicmap_Parcel/FeatureServer/0/query'
const planningUrl = 'https://services-ap1.arcgis.com/P744lA0wf4LlBZ84/arcgis/rest/services/Vicmap_Planning/FeatureServer'
const geocoderUrl = 'https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates'
const imageryUrl = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/export'
const serviceSpatialReference = '3857'

app.use(express.json({ limit: '25mb', verify: (request, response, buffer) => { request.rawBody = Buffer.from(buffer) } }))
app.use((request, response, next) => {
  const origin = request.headers.origin
  if (origin && allowedOrigins.has(origin)) {
    response.setHeader('Access-Control-Allow-Origin', origin)
    response.setHeader('Access-Control-Allow-Credentials', 'true')
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type')
    response.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS')
    response.vary('Origin')
  }
  if (request.method === 'OPTIONS') return response.sendStatus(204)
  next()
})

function id() { return crypto.randomUUID() }
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(password, salt, 64).toString('hex') }
}
function validPassword(password, user) {
  return crypto.timingSafeEqual(Buffer.from(hashPassword(password, user.salt).hash, 'hex'), Buffer.from(user.passwordHash, 'hex'))
}
function cookieValue(request, name) {
  return (request.headers.cookie || '').split(';').map((part) => part.trim().split('=')).find(([key]) => key === name)?.[1]
}
async function userFromRequest(request) {
  const token = cookieValue(request, 'plan_vic_session')
  if (!token) return null
  const result = await pool.query(
    `SELECT users.id, users.name, users.email, users.role, users.must_change_password AS "mustChangePassword",
      accounts.id AS "accountId", accounts.plan_key AS "planKey", accounts.subscription_status AS "subscriptionStatus",
      accounts.project_limit AS "projectLimit", accounts.seat_limit AS "seatLimit",
      accounts.subscription_period_start::double precision AS "periodStart", accounts.subscription_period_end::double precision AS "periodEnd",
      accounts.free_payment_method_verified AS "freePaymentMethodVerified",
      account_members.role AS "accountRole",
      (SELECT COUNT(*)::integer FROM project_usage WHERE project_usage.account_id = accounts.id
        AND (accounts.plan_key = 'free' OR project_usage.created_at >= COALESCE(accounts.subscription_period_start, 0))
        AND (accounts.plan_key = 'free' OR project_usage.created_at < COALESCE(accounts.subscription_period_end, 0))) AS "periodProjectCount"
     FROM users JOIN sessions ON sessions.user_id = users.id
     LEFT JOIN account_members ON account_members.user_id = users.id
     LEFT JOIN accounts ON accounts.id = account_members.account_id
     WHERE sessions.token = $1 AND sessions.expires_at > $2`,
    [token, Date.now()],
  )
  return result.rows[0] || null
}
async function requireUser(request, response, next) {
  const user = await userFromRequest(request)
  if (!user) return response.status(401).json({ error: 'Authentication required' })
  request.user = user
  next()
}
async function requirePasswordChanged(request, response, next) {
  if (request.user.mustChangePassword) return response.status(403).json({ error: 'Change your temporary password before continuing' })
  next()
}
async function requireAdmin(request, response, next) {
  if (!request.user) return response.status(401).json({ error: 'Authentication required' })
  if (request.user.role !== 'admin' || request.user.mustChangePassword) return response.status(403).json({ error: 'Administrator access required' })
  next()
}
function publicUser(user) {
  const account = user.accountId ? {
    accountId: user.accountId,
    planKey: user.planKey,
    subscriptionStatus: user.subscriptionStatus,
    projectLimit: user.projectLimit,
    seatLimit: user.seatLimit,
    periodStart: user.periodStart,
    periodEnd: user.periodEnd,
    freePaymentMethodVerified: Boolean(user.freePaymentMethodVerified),
    periodProjectCount: Number(user.periodProjectCount || 0),
    accountRole: user.accountRole,
  } : {}
  const canStart = user.accountId && (user.planKey === 'free'
    ? Boolean(user.freePaymentMethodVerified) && Number(user.periodProjectCount || 0) < 1
    : ['active', 'trialing'].includes(user.subscriptionStatus) && Number(user.periodEnd) > Date.now()
      && (user.projectLimit == null || Number(user.periodProjectCount || 0) < Number(user.projectLimit)))
  return { id: user.id, name: user.name, email: user.email, role: user.role || 'user', mustChangePassword: Boolean(user.mustChangePassword), ...account, canCreateProject: Boolean(canStart) }
}

async function stripeRequest(path, fields, method = 'POST', idempotencyKey = null) {
  const key = process.env.STRIPE_SECRET_KEY
  if (!key) throw new Error('Stripe is not configured; set STRIPE_SECRET_KEY')
  const url = new URL(`https://api.stripe.com/v1/${path}`)
  const body = new URLSearchParams(fields)
  if (method === 'GET') for (const [name, value] of body) url.searchParams.set(name, value)
  const result = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body: method === 'POST' ? body : undefined,
  })
  const payload = await result.json()
  if (!result.ok) throw new Error(payload?.error?.message || `Stripe returned ${result.status}`)
  return payload
}

async function annualStripePrice(planKey) {
  const priceId = stripePriceIds()[planKey]
  if (!priceId) return null
  const price = await stripeRequest(`prices/${encodeURIComponent(priceId)}`, {}, 'GET')
  if (price.active !== true || price.recurring?.interval !== 'year') {
    throw new Error(`Stripe Price for ${planKey} must be active and billed annually`)
  }
  return price
}

async function createBillingCheckout(accountId, mode, planKey, fields) {
  const client = await pool.connect()
  let idempotencyKey
  let sessionExpiresAt
  try {
    await client.query('BEGIN')
    await client.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [accountId])
    const existing = await client.query('SELECT * FROM billing_checkouts WHERE account_id = $1 FOR UPDATE', [accountId])
    const current = existing.rows[0]
    if (current && (Number(current.expires_at) > Date.now() || current.status === 'creating')) {
      if (current.mode !== mode || current.plan_key !== planKey || current.status === 'completed') {
        await client.query('ROLLBACK')
        return { conflict: true }
      }
      if (current.status === 'open' && Number(current.session_expires_at) > Date.now() && current.checkout_url) {
        await client.query('COMMIT')
        return { url: current.checkout_url }
      }
      idempotencyKey = current.idempotency_key
      sessionExpiresAt = Math.floor(Number(current.session_expires_at) / 1000)
      if (current.status === 'open' && current.stripe_session_id && sessionExpiresAt * 1000 <= Date.now()) {
        const remoteSession = await stripeRequest(`checkout/sessions/${encodeURIComponent(current.stripe_session_id)}`, {}, 'GET')
        if (remoteSession.status === 'complete') {
          await client.query("UPDATE billing_checkouts SET status = 'completed' WHERE account_id = $1", [accountId])
          if (mode === 'subscription') {
            await client.query("UPDATE accounts SET subscription_status = 'pending' WHERE id = $1 AND stripe_subscription_id IS NULL", [accountId])
          }
          await client.query('COMMIT')
          return { conflict: true }
        }
        if (remoteSession.status === 'open') {
          await stripeRequest(
            `checkout/sessions/${encodeURIComponent(current.stripe_session_id)}/expire`,
            {},
            'POST',
            `planning-report-expire-${current.idempotency_key}`,
          )
        } else if (remoteSession.status !== 'expired') {
          await client.query('ROLLBACK')
          return { conflict: true }
        }
        idempotencyKey = crypto.randomUUID()
        sessionExpiresAt = Math.floor(Date.now() / 1000) + 60 * 60
        await client.query(
          `UPDATE billing_checkouts SET mode = $1, plan_key = $2, idempotency_key = $3,
            stripe_session_id = NULL, checkout_url = NULL, status = 'creating',
            expires_at = $4, session_expires_at = $5, created_at = $6 WHERE account_id = $7`,
          [mode, planKey, idempotencyKey, (sessionExpiresAt + 3 * 24 * 60 * 60) * 1000, sessionExpiresAt * 1000, Date.now(), accountId],
        )
      }
    } else {
      idempotencyKey = crypto.randomUUID()
      sessionExpiresAt = Math.floor(Date.now() / 1000) + 60 * 60
      await client.query(
        `INSERT INTO billing_checkouts (account_id, mode, plan_key, idempotency_key, status, expires_at, session_expires_at, created_at)
         VALUES ($1, $2, $3, $4, 'creating', $5, $6, $7)
         ON CONFLICT (account_id) DO UPDATE SET mode = EXCLUDED.mode, plan_key = EXCLUDED.plan_key,
           idempotency_key = EXCLUDED.idempotency_key, stripe_session_id = NULL, checkout_url = NULL,
           status = 'creating', expires_at = EXCLUDED.expires_at,
           session_expires_at = EXCLUDED.session_expires_at, created_at = EXCLUDED.created_at`,
        [accountId, mode, planKey, idempotencyKey, (sessionExpiresAt + 3 * 24 * 60 * 60) * 1000, sessionExpiresAt * 1000, Date.now()],
      )
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }

  fields.expires_at = String(sessionExpiresAt)
  fields['metadata[checkoutKey]'] = idempotencyKey
  if (mode === 'subscription') fields['subscription_data[metadata][checkoutKey]'] = idempotencyKey
  else fields['setup_intent_data[metadata][checkoutKey]'] = idempotencyKey
  const session = await stripeRequest('checkout/sessions', fields, 'POST', `planning-report-${idempotencyKey}`)
  if (typeof session.url !== 'string' || typeof session.id !== 'string') throw new Error('Stripe did not return a valid Checkout Session')
  await pool.query(
    `UPDATE billing_checkouts SET stripe_session_id = $1, checkout_url = $2, status = 'open',
      expires_at = $3 + $4, session_expires_at = $3
     WHERE account_id = $5 AND idempotency_key = $6 AND status = 'creating'`,
    [session.id, session.url, Number(session.expires_at || sessionExpiresAt) * 1000, 3 * 24 * 60 * 60 * 1000, accountId, idempotencyKey],
  )
  return { url: session.url }
}

async function companyMembership(userId) {
  const result = await pool.query(
    `SELECT account_members.user_id AS "userId", account_members.account_id AS "accountId",
      account_members.role, accounts.owner_user_id AS "ownerUserId", accounts.plan_key AS "planKey",
      accounts.subscription_status AS "subscriptionStatus", accounts.seat_limit AS "seatLimit",
      accounts.project_limit AS "projectLimit", accounts.subscription_period_end::double precision AS "periodEnd",
      accounts.company_name AS "companyName", accounts.company_address AS "companyAddress",
      accounts.company_template_updated_at::double precision AS "templateUpdatedAt",
      accounts.stripe_customer_id AS "stripeCustomerId",
      accounts.stripe_subscription_id AS "stripeSubscriptionId"
     FROM account_members JOIN accounts ON accounts.id = account_members.account_id
     WHERE account_members.user_id = $1`,
    [userId],
  )
  return result.rows[0] || null
}

async function requireModerator(request, response, next) {
  const membership = await companyMembership(request.user.id)
  if (!membership || !canManageAccount(membership, membership.accountId)) return response.status(403).json({ error: 'Company moderator access required' })
  request.membership = membership
  next()
}
function zoneClause(zone) {
  const normalized = String(zone || '').trim().toUpperCase()
  const match = normalized.match(/^(GRZ|NRZ|RGZ)(\d+)$/)
  if (!match) return null
  const clause = { GRZ: '32.08', NRZ: '32.09', RGZ: '32.07' }[match[1]]
  return { clause, schedule: `s${match[2]}`, zone: normalized }
}
async function launchBrowser() {
  const useBundledChromium = !process.env.PUPPETEER_EXECUTABLE_PATH && process.platform === 'linux'
  const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH || (useBundledChromium ? await chromium.executablePath() : await puppeteer.executablePath())
  return puppeteer.launch({ headless: true, executablePath, args: useBundledChromium ? chromium.args : ['--no-sandbox', '--disable-setuid-sandbox'] })
}
async function scrapePlanningStandards(lga, zone, dwellings) {
  const mapping = zoneClause(zone)
  if (!mapping) return { supported: false, rows: [], text: '', message: 'This zone prefix is not supported for automatic scraping. Enter the table data manually.' }
  const url = `https://planning-schemes.app.planning.vic.gov.au/${encodeURIComponent(String(lga).trim().toUpperCase())}/ordinance/${mapping.clause}-${mapping.schedule}`
  const prefix = Number(dwellings) > 1 ? 'B' : 'A'
  const browser = await launchBrowser()
  try {
    const page = await browser.newPage()
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 })
    await page.waitForFunction(() => [...document.querySelectorAll('table')].some((table) => table.matches('table.ordinance-section__table.clause-1') || [...table.querySelectorAll('tr:first-child th, tr:first-child td')].some((cell) => cell.innerText.trim().toLowerCase() === 'standard')), { timeout: 30000 })
    const rows = await page.$$eval('table.ordinance-section__table.clause-1, table.table-style-2', (tables, rowPrefix) => {
      const table = tables.find((candidate) => [...candidate.querySelectorAll('tr:first-child th, tr:first-child td')].some((cell) => cell.innerText.trim().toLowerCase() === 'standard'))
      if (!table) return []
      let label = ''
      const tableRows = [...table.querySelectorAll('tr')].slice(1).map((row) => {
        const cells = [...row.querySelectorAll('th,td')].map((cell) => cell.innerText.replace(/\s+/g, ' ').trim())
        if (cells.length > 2) { label = cells[0]; return cells }
        return label ? [label, ...cells] : cells
      })
      return tableRows.map((cells) => ({ cells, standardIndex: cells.findIndex((cell) => new RegExp(`(?:^|\\s|and )${rowPrefix}\\d+(?:-\\d+)?\\b`, 'i').test(cell)) })).filter(({ standardIndex }) => standardIndex >= 0).map(({ cells, standardIndex }) => { const standard = cells[standardIndex].match(new RegExp(`${rowPrefix}\\d+(?:-\\d+)?`, 'i'))?.[0] || cells[standardIndex]; return { standard, values: cells, text: cells.map((cell, index) => index === standardIndex ? standard : cell).join(' | ') } })
    }, prefix)
    const maxHeight = await page.$$eval('.ordinance-section__content', (sections) => {
      const section = sections.find((candidate) => [...candidate.querySelectorAll('h2, h3')].some((heading) => /maximum building height/i.test(heading.innerText)))
      if (!section) return ''
      const heading = [...section.querySelectorAll('h2, h3')].find((candidate) => /maximum building height/i.test(candidate.innerText))
      const value = heading?.closest('.heading-wrapper')?.nextElementSibling?.innerText
      return value?.replace(/\s+/g, ' ').trim() || ''
    })
    return { supported: true, url, zone: mapping.zone, clause: mapping.clause, schedule: mapping.schedule, filter: prefix, rows, text: rows.map((row) => row.text).join('\n'), maxHeight: maxHeight || 'None specified.', message: rows.length ? 'Planning standards scraped successfully' : 'The table loaded but no matching standards were found' }
  } finally {
    await browser.close()
  }
}
function geodesicAreaFromWebMercator(geometry) {
  if (!geometry?.rings?.length) return null
  const radius = 6378137
  const ringArea = (ring) => {
    let area = 0
    for (let index = 0; index < ring.length - 1; index += 1) {
      const [x1, y1] = ring[index]
      const [x2, y2] = ring[index + 1]
      const longitude1 = x1 / radius
      const longitude2 = x2 / radius
      const latitude1 = 2 * Math.atan(Math.exp(y1 / radius)) - Math.PI / 2
      const latitude2 = 2 * Math.atan(Math.exp(y2 / radius)) - Math.PI / 2
      area += (longitude2 - longitude1) * (2 + Math.sin(latitude1) + Math.sin(latitude2))
    }
    return area * radius ** 2 / 2
  }
  return Math.round(Math.abs(geometry.rings.reduce((total, ring) => total + ringArea(ring), 0)) * 100) / 100
}
async function queryPlanningLayer(layerId, geometry) {
  const query = new URLSearchParams({ f: 'json', where: '1=1', geometry: JSON.stringify(geometry), geometryType: 'esriGeometryPolygon', inSR: serviceSpatialReference, spatialRel: 'esriSpatialRelIntersects', outFields: 'zone_code,zone_description,lga,scheme_code', returnGeometry: 'true', outSR: serviceSpatialReference })
  const result = await fetch(`${planningUrl}/${layerId}/query?${query}`)
  if (!result.ok) throw new Error(`Vicmap Planning layer ${layerId} responded with ${result.status}`)
  const payload = await result.json()
  if (payload.error) throw new Error(payload.error.message || `Vicmap Planning layer ${layerId} returned an error`)
  return payload.features || []
}
async function queryPlanningLayerOrEmpty(layerId, geometry) {
  try {
    return await queryPlanningLayer(layerId, geometry)
  } catch (error) {
    console.warn(`Vicmap Planning layer ${layerId} unavailable, continuing without it: ${error.message}`)
    return []
  }
}
function geometryExtent(geometry) {
  const points = geometry?.rings?.flat() || []
  if (!points.length) return null
  return points.reduce(([xmin, ymin, xmax, ymax], [x, y]) => [Math.min(xmin, x), Math.min(ymin, y), Math.max(xmax, x), Math.max(ymax, y)], [Infinity, Infinity, -Infinity, -Infinity])
}
function expandExtent(extent, padding = 0.15) {
  const [xmin, ymin, xmax, ymax] = extent
  const width = xmax - xmin || 1
  const height = ymax - ymin || 1
  const pad = Math.max(width, height) * padding
  return [xmin - pad, ymin - pad, xmax + pad, ymax + pad]
}
function imageExtent(geometry) {
  const extent = geometryExtent(geometry)
  if (!extent) return null
  let [xmin, ymin, xmax, ymax] = expandExtent(extent, 2)
  const targetAspect = 900 / 600
  const width = xmax - xmin
  const height = ymax - ymin
  const currentAspect = width / height
  if (currentAspect < targetAspect) {
    const targetWidth = height * targetAspect
    const center = (xmin + xmax) / 2
    xmin = center - targetWidth / 2
    xmax = center + targetWidth / 2
  } else if (currentAspect > targetAspect) {
    const targetHeight = width / targetAspect
    const center = (ymin + ymax) / 2
    ymin = center - targetHeight / 2
    ymax = center + targetHeight / 2
  }
  return [xmin, ymin, xmax, ymax]
}
function svgMap(features, color, label, sharedExtent = null) {
  const geometries = features.map((feature) => feature.geometry).filter(Boolean)
  const extents = geometries.map(geometryExtent).filter(Boolean)
  if (!extents.length) return ''
  const extent = sharedExtent || expandExtent(extents.reduce(([xmin, ymin, xmax, ymax], [featureXmin, featureYmin, featureXmax, featureYmax]) => [Math.min(xmin, featureXmin), Math.min(ymin, featureYmin), Math.max(xmax, featureXmax), Math.max(ymax, featureYmax)], [Infinity, Infinity, -Infinity, -Infinity]))
  const [xmin, ymin, xmax, ymax] = extent
  const width = 900
  const height = 600
  const project = ([x, y]) => `${((x - xmin) / (xmax - xmin)) * width},${height - ((y - ymin) / (ymax - ymin)) * height}`
  const paths = geometries.flatMap((geometry) => geometry.rings.map((ring) => `<path d="M ${ring.map(project).join(' L ')} Z"/>`)).join('')
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}"><g fill="${color}" fill-opacity=".46" stroke="${color}" stroke-width="4">${paths}</g><path d="M 0 ${height / 2} H ${width} M ${width / 2} 0 V ${height}" stroke="#fff" stroke-width="3" opacity=".75"/><text x="28" y="54" font-family="monospace" font-size="22" fill="#fff" stroke="#172c2a" stroke-width="4" paint-order="stroke" stroke-linejoin="round">${label}</text><text x="28" y="580" font-family="monospace" font-size="15" fill="#fff" stroke="#172c2a" stroke-width="3" paint-order="stroke" stroke-linejoin="round">VICMAP PLANNING / SPATIAL INTERSECT</text></svg>`
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}
function boundaryOverlayUrl(geometry) {
  const extent = imageExtent(geometry)
  if (!extent) return ''
  const [xmin, ymin, xmax, ymax] = extent
  const width = 900
  const height = 600
  const project = ([x, y]) => `${((x - xmin) / (xmax - xmin)) * width},${height - ((y - ymin) / (ymax - ymin)) * height}`
  const paths = (geometry.rings || []).map((ring) => `<path d="M ${ring.map(project).join(' L ')} Z"/>`).join('')
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}"><g fill="#d8f15a" fill-opacity=".18" stroke="#172c2a" stroke-width="18" stroke-linejoin="round">${paths}</g><g fill="none" stroke="#ef553d" stroke-width="10" stroke-linejoin="round">${paths}</g></svg>`
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}
function satelliteImageUrl(geometry) {
  const extent = imageExtent(geometry)
  if (!extent) return ''
  const [xmin, ymin, xmax, ymax] = extent
  return `${imageryUrl}?${new URLSearchParams({ f: 'image', bbox: [xmin, ymin, xmax, ymax].join(','), bboxSR: serviceSpatialReference, imageSR: serviceSpatialReference, size: '900,600', format: 'png', pixelType: 'U8', noDataInterpretation: 'esriNoDataMatchAny', interpolation: 'RSP_BilinearInterpolation' })}`
}
async function geocodeAddress(address) {
  const query = new URLSearchParams({ f: 'json', singleLine: address, outSR: '4326', maxLocations: '5' })
  const result = await fetch(`${geocoderUrl}?${query}`)
  if (!result.ok) throw new Error(`ArcGIS geocoder responded with ${result.status}`)
  const payload = await result.json()
  const candidate = payload.candidates?.find((item) => item.location?.x && item.location?.y)
  if (!candidate) return null
  return { address: candidate.address, longitude: candidate.location.x, latitude: candidate.location.y, score: candidate.score }
}
async function queryParcel(point) {
  const query = new URLSearchParams({ f: 'json', where: '1=1', geometry: JSON.stringify({ x: point.longitude, y: point.latitude, spatialReference: { wkid: 4326 } }), geometryType: 'esriGeometryPoint', inSR: '4326', spatialRel: 'esriSpatialRelIntersects', outFields: '*', returnGeometry: 'true', outSR: serviceSpatialReference })
  const result = await fetch(`${vicmapUrl}?${query}`)
  if (!result.ok) throw new Error(`Vicmap Parcel responded with ${result.status}`)
  const payload = await result.json()
  if (payload.error) throw new Error(payload.error.message || 'Vicmap Parcel returned an error')
  return payload.features?.[0] || null
}

app.post('/api/auth/register', async (request, response) => {
  const { name, email, password } = request.body || {}
  if (!name || !email || !password || password.length < 8) return response.status(400).json({ error: 'Name, email and a password of at least 8 characters are required' })
  const normalizedEmail = email.trim().toLowerCase()
  const credentials = hashPassword(password)
  const user = { id: id(), name: name.trim(), email: normalizedEmail, passwordHash: credentials.hash, salt: credentials.salt, createdAt: Date.now(), role: 'user', mustChangePassword: false }
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('INSERT INTO users (id, name, email, password_hash, salt, created_at, role) VALUES ($1, $2, $3, $4, $5, $6, $7)', [user.id, user.name, user.email, user.passwordHash, user.salt, user.createdAt, user.role])
    const accountId = id()
    await client.query('INSERT INTO accounts (id, owner_user_id, company_name) VALUES ($1, $2, $3)', [accountId, user.id, user.name])
    await client.query("INSERT INTO account_members (user_id, account_id, role, joined_at) VALUES ($1, $2, 'moderator', $3)", [user.id, accountId, user.createdAt])
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    if (error.code === '23505') return response.status(409).json({ error: 'An account with that email already exists' })
    throw error
  } finally {
    client.release()
  }
  return createSession(response, user)
})

app.post('/api/auth/login', async (request, response) => {
  const { email, password } = request.body || {}
  const result = await pool.query('SELECT id, name, email, password_hash AS "passwordHash", salt, role, must_change_password AS "mustChangePassword" FROM users WHERE email = $1', [String(email || '').trim().toLowerCase()])
  const user = result.rows[0]
  if (!user || !validPassword(String(password || ''), user)) return response.status(401).json({ error: 'Email or password is incorrect' })
  return createSession(response, user)
})

async function createSession(response, user) {
  const token = id()
  const expiresAt = Date.now() + 1000 * 60 * 60 * 24 * 30
  await pool.query('DELETE FROM sessions WHERE expires_at <= $1', [Date.now()])
  await pool.query('INSERT INTO sessions (token, user_id, expires_at) VALUES ($1, $2, $3)', [token, user.id, expiresAt])
  const accountResult = await pool.query(
    `SELECT accounts.id AS "accountId", accounts.plan_key AS "planKey", accounts.subscription_status AS "subscriptionStatus",
      accounts.project_limit AS "projectLimit", accounts.seat_limit AS "seatLimit",
      accounts.subscription_period_start::double precision AS "periodStart", accounts.subscription_period_end::double precision AS "periodEnd",
      accounts.free_payment_method_verified AS "freePaymentMethodVerified", account_members.role AS "accountRole",
      (SELECT COUNT(*)::integer FROM project_usage WHERE project_usage.account_id = accounts.id
        AND (accounts.plan_key = 'free' OR project_usage.created_at >= COALESCE(accounts.subscription_period_start, 0))
        AND (accounts.plan_key = 'free' OR project_usage.created_at < COALESCE(accounts.subscription_period_end, 0))) AS "periodProjectCount"
     FROM account_members JOIN accounts ON accounts.id = account_members.account_id WHERE account_members.user_id = $1`,
    [user.id],
  )
  response.setHeader('Set-Cookie', `plan_vic_session=${token}; ${sessionCookieAttributes}; Max-Age=2592000`)
  return response.json({ user: publicUser({ ...user, ...accountResult.rows[0] }) })
}

app.post('/api/auth/logout', async (request, response) => {
  const token = cookieValue(request, 'plan_vic_session')
  if (token) await pool.query('DELETE FROM sessions WHERE token = $1', [token])
  response.setHeader('Set-Cookie', `plan_vic_session=; ${sessionCookieAttributes}; Max-Age=0`)
  response.sendStatus(204)
})
app.get('/api/auth/me', async (request, response) => {
  const user = await userFromRequest(request)
  response.json({ user: user ? publicUser(user) : null })
})

app.get('/api/billing/plans', async (request, response) => {
  const priceIds = stripePriceIds()
  const prices = {}
  if (process.env.STRIPE_SECRET_KEY) {
    await Promise.all(Object.keys(priceIds).map(async (planKey) => {
      const price = await annualStripePrice(planKey)
      prices[planKey] = {
        amount: price.unit_amount,
        currency: price.currency,
        interval: price.recurring?.interval || null,
        available: true,
      }
    }))
  }
  response.json({
    plans: Object.entries(planDefinitions).map(([key, plan]) => ({
      key,
      name: plan.label,
      projectLimit: plan.projectLimit,
      seatLimit: plan.seatLimit,
      price: prices[key] || null,
      checkoutAvailable: Boolean(priceIds[key] && prices[key]?.available && process.env.APP_URL),
    })),
    freePaymentSetupAvailable: Boolean(process.env.STRIPE_SECRET_KEY && process.env.APP_URL),
  })
})

app.post('/api/billing/free-project/setup', requireUser, requirePasswordChanged, async (request, response) => {
  const account = await companyMembership(request.user.id)
  if (!account || !canManageAccount({ accountId: account.accountId, role: account.role }, account.accountId)) {
    return response.status(403).json({ error: 'Only the account moderator can set up billing' })
  }
  if (account.planKey !== 'free') return response.status(409).json({ error: 'This account already has a subscription plan' })
  if (!process.env.APP_URL) return response.status(503).json({ error: 'Billing is not configured; set APP_URL and Stripe credentials' })
  const fields = {
    mode: 'setup',
    'payment_method_types[0]': 'card',
    client_reference_id: account.accountId,
    success_url: `${process.env.APP_URL.replace(/\/$/, '')}/?payment_setup=complete`,
    cancel_url: `${process.env.APP_URL.replace(/\/$/, '')}/?payment_setup=cancelled`,
    'metadata[accountId]': account.accountId,
    'setup_intent_data[metadata][accountId]': account.accountId,
  }
  if (account.stripeCustomerId) fields.customer = account.stripeCustomerId
  else fields.customer_email = request.user.email
  const checkout = await createBillingCheckout(account.accountId, 'setup', 'free', fields)
  if (checkout.conflict) return response.status(409).json({ error: 'Another billing checkout is already in progress for this account' })
  response.json({ url: checkout.url })
})

app.post('/api/billing/subscribe', requireUser, requirePasswordChanged, async (request, response) => {
  const { planKey } = request.body || {}
  if (!['single_user', 'team_10', 'unlimited'].includes(planKey)) return response.status(400).json({ error: 'Choose a supported subscription plan' })
  const account = await companyMembership(request.user.id)
  if (!account || !canManageAccount({ accountId: account.accountId, role: account.role }, account.accountId)) {
    return response.status(403).json({ error: 'Only the account moderator can manage billing' })
  }
  if (account.subscriptionStatus === 'pending') return response.status(409).json({ error: 'Subscription checkout is awaiting Stripe confirmation' })
  if (account.stripeSubscriptionId
    && ['active', 'trialing', 'past_due', 'unpaid', 'incomplete'].includes(account.subscriptionStatus)
    && Number(account.periodEnd) > Date.now()) {
    return response.status(409).json({ error: 'An active subscription already exists. Use the billing portal to manage it.' })
  }
  if (!stripePriceIds()[planKey] || !process.env.APP_URL) return response.status(503).json({ error: 'This subscription plan is not configured for checkout' })
  let price
  try {
    price = await annualStripePrice(planKey)
  } catch (error) {
    return response.status(503).json({ error: error.message })
  }
  if (!price) return response.status(503).json({ error: 'This subscription plan is not configured for checkout' })
  const memberCount = await pool.query('SELECT COUNT(*)::integer AS count FROM account_members WHERE account_id = $1', [account.accountId])
  if (memberCount.rows[0].count > planDefinitions[planKey].seatLimit) return response.status(409).json({ error: 'Remove company members before changing to a plan with fewer seats' })
  const origin = process.env.APP_URL.replace(/\/$/, '')
  const fields = {
    mode: 'subscription',
    'line_items[0][price]': price.id,
    'line_items[0][quantity]': '1',
    client_reference_id: account.accountId,
    success_url: `${origin}/?subscription=complete`,
    cancel_url: `${origin}/?subscription=cancelled`,
    'metadata[accountId]': account.accountId,
    'metadata[planKey]': planKey,
    'subscription_data[metadata][accountId]': account.accountId,
    'subscription_data[metadata][planKey]': planKey,
  }
  if (account.stripeCustomerId) fields.customer = account.stripeCustomerId
  else fields.customer_email = request.user.email
  const checkout = await createBillingCheckout(account.accountId, 'subscription', planKey, fields)
  if (checkout.conflict) return response.status(409).json({ error: 'Another billing checkout is already in progress. Resume it or wait for it to expire.' })
  response.json({ url: checkout.url })
})

app.post('/api/billing/portal', requireUser, requirePasswordChanged, requireModerator, async (request, response) => {
  const account = await companyMembership(request.user.id)
  if (!account?.stripeCustomerId) return response.status(409).json({ error: 'No Stripe customer is associated with this account yet' })
  if (!process.env.APP_URL) return response.status(503).json({ error: 'Billing portal is not configured; set APP_URL' })
  const session = await stripeRequest('billing_portal/sessions', {
    customer: account.stripeCustomerId,
    return_url: `${process.env.APP_URL.replace(/\/$/, '')}/`,
  })
  response.json({ url: session.url })
})

app.post('/api/billing/checkout/cancel', requireUser, requirePasswordChanged, requireModerator, async (request, response) => {
  const account = await companyMembership(request.user.id)
  const checkoutResult = await pool.query('SELECT * FROM billing_checkouts WHERE account_id = $1', [account.accountId])
  const checkout = checkoutResult.rows[0]
  if (!checkout) return response.sendStatus(204)
  if (checkout.status === 'completed') return response.status(409).json({ error: 'Checkout completed; waiting for Stripe to confirm the account update' })
  if (!checkout.stripe_session_id) return response.status(409).json({ error: 'Checkout is being created. Try again shortly.' })
  await stripeRequest(
    `checkout/sessions/${encodeURIComponent(checkout.stripe_session_id)}/expire`,
    {},
    'POST',
    `planning-report-expire-${checkout.idempotency_key}`,
  )
  await pool.query('DELETE FROM billing_checkouts WHERE account_id = $1 AND idempotency_key = $2', [account.accountId, checkout.idempotency_key])
  response.sendStatus(204)
})

app.post('/api/billing/webhook', async (request, response) => {
  const secret = process.env.STRIPE_WEBHOOK_SECRET
  if (!secret) return response.status(503).json({ error: 'Stripe webhooks are not configured' })
  if (!verifyStripeSignature(request.rawBody, request.headers['stripe-signature'], secret)) {
    return response.status(400).json({ error: 'Invalid Stripe webhook signature' })
  }
  let event
  try {
    event = JSON.parse(request.rawBody.toString('utf8'))
  } catch {
    return response.status(400).json({ error: 'Invalid webhook payload' })
  }
  if (typeof event.id !== 'string' || typeof event.type !== 'string' || !event.data?.object) {
    return response.status(400).json({ error: 'Invalid Stripe event structure' })
  }

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const inserted = await client.query(
      'INSERT INTO stripe_events (event_id, processed_at) VALUES ($1, $2) ON CONFLICT (event_id) DO NOTHING RETURNING event_id',
      [event.id, Date.now()],
    )
    if (!inserted.rowCount) {
      await client.query('COMMIT')
      return response.json({ received: true, duplicate: true })
    }

    const object = event.data.object
    if (event.type === 'checkout.session.completed') {
      const completedCheckout = await client.query(
        `UPDATE billing_checkouts SET status = 'completed', stripe_session_id = COALESCE(stripe_session_id, $1)
         WHERE account_id = $2 AND mode = $3 AND idempotency_key = $4 RETURNING plan_key`,
        [object.id, object.client_reference_id, object.mode === 'setup' ? 'setup' : 'subscription', object.metadata?.checkoutKey],
      )
      if (completedCheckout.rowCount && object.mode === 'subscription') {
        await client.query(
          `UPDATE accounts SET plan_key = $1, subscription_status = 'pending'
           WHERE id = $2 AND stripe_subscription_id IS NULL`,
          [completedCheckout.rows[0].plan_key, object.client_reference_id],
        )
      }
    }
    if (event.type === 'checkout.session.completed' && object.mode === 'setup') {
      const customerId = typeof object.customer === 'string' ? object.customer : object.customer?.id
      if (customerId && object.client_reference_id) {
        await client.query('UPDATE accounts SET stripe_customer_id = $1 WHERE id = $2', [customerId, object.client_reference_id])
      }
    }
    if (event.type === 'setup_intent.succeeded' && object.status === 'succeeded' && object.payment_method) {
      const accountId = object.metadata?.accountId
      if (accountId) {
        const customerId = typeof object.customer === 'string' ? object.customer : object.customer?.id
        await client.query(
          `UPDATE accounts SET free_payment_method_verified = TRUE,
            stripe_payment_method_id = $1, stripe_customer_id = COALESCE($2, stripe_customer_id)
           WHERE id = $3 AND plan_key = 'free'`,
          [typeof object.payment_method === 'string' ? object.payment_method : object.payment_method.id, customerId || null, accountId],
        )
        await client.query(
          "DELETE FROM billing_checkouts WHERE account_id = $1 AND mode = 'setup' AND idempotency_key = $2",
          [accountId, object.metadata?.checkoutKey || ''],
        )
      }
    }
    if (event.type === 'checkout.session.expired') {
      await client.query(
        `DELETE FROM billing_checkouts WHERE account_id = $1 AND mode = $2 AND idempotency_key = $3`,
        [object.client_reference_id, object.mode === 'setup' ? 'setup' : 'subscription', object.metadata?.checkoutKey],
      )
      if (object.mode === 'subscription') {
        await client.query("UPDATE accounts SET subscription_status = 'inactive' WHERE id = $1 AND subscription_status = 'pending'", [object.client_reference_id])
      }
    }

    let subscription = null
    if (event.type.startsWith('customer.subscription.')) subscription = object
    if (event.type === 'invoice.payment_failed' || event.type === 'invoice.paid') {
      const invoiceSubscription = object.subscription || object.parent?.subscription_details?.subscription
      const subscriptionId = typeof invoiceSubscription === 'string' ? invoiceSubscription : invoiceSubscription?.id
      if (subscriptionId) subscription = await stripeRequest(`subscriptions/${encodeURIComponent(subscriptionId)}`, {}, 'GET')
    }
    if (subscription) {
      const entitlement = subscriptionAccountUpdate(subscription)
      if (entitlement) {
        const eventCreatedAt = Number(event.created) * 1000
        const updated = await client.query(
          `UPDATE accounts SET plan_key = $1, subscription_status = $2, project_limit = $3,
            seat_limit = $4, subscription_period_start = COALESCE($5, subscription_period_start),
            subscription_period_end = COALESCE($6, subscription_period_end),
            stripe_customer_id = COALESCE($7, stripe_customer_id),
            stripe_subscription_id = $8, cancel_at_period_end = $9, subscription_event_created = $11
           WHERE id = $10 AND (
             (stripe_subscription_id = $8 AND COALESCE(subscription_event_created, 0) <= $11)
             OR EXISTS (SELECT 1 FROM billing_checkouts WHERE account_id = $10
               AND idempotency_key = $12 AND mode = 'subscription')
           )`,
          [entitlement.planKey, entitlement.status, entitlement.projectLimit, entitlement.seatLimit,
            entitlement.periodStart || null, entitlement.periodEnd || null, entitlement.stripeCustomerId || null,
            entitlement.stripeSubscriptionId, entitlement.cancelAtPeriodEnd, entitlement.accountId, eventCreatedAt,
            subscription.metadata?.checkoutKey || ''],
        )
        if (updated.rowCount && subscription.metadata?.checkoutKey) {
          await client.query(
            'DELETE FROM billing_checkouts WHERE account_id = $1 AND idempotency_key = $2',
            [entitlement.accountId, subscription.metadata.checkoutKey],
          )
        }
      } else if (subscription.metadata?.accountId) {
        const eventCreatedAt = Number(event.created) * 1000
        await client.query(
          `UPDATE accounts SET subscription_status = $1, subscription_event_created = $5
           WHERE id = $2 AND (
             (stripe_subscription_id = $3 AND COALESCE(subscription_event_created, 0) <= $5) OR EXISTS (
             SELECT 1 FROM billing_checkouts WHERE account_id = $2
               AND idempotency_key = $4 AND mode = 'subscription'
           ))`,
          [subscription.status === 'canceled' ? 'canceled' : 'unsupported',
            subscription.metadata.accountId, subscription.id, subscription.metadata.checkoutKey || '', eventCreatedAt],
        )
      }
    }
    await client.query('COMMIT')
    response.json({ received: true })
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
})

app.post('/api/enquiries', async (request, response) => {
  const { name, email, company = '', details } = request.body || {}
  if (typeof name !== 'string' || !name.trim() || name.length > 200
    || typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) || email.length > 320
    || typeof company !== 'string' || company.length > 200
    || typeof details !== 'string' || !details.trim() || details.length > 5000) {
    return response.status(400).json({ error: 'Provide your name, a valid email address, and enquiry details (up to 5,000 characters)' })
  }
  await pool.query(
    'INSERT INTO quote_enquiries (id, name, email, company, details, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [id(), name.trim(), email.trim().toLowerCase(), company.trim(), details.trim(), Date.now()],
  )
  response.status(201).json({ received: true })
})

app.get('/api/admin/enquiries', requireUser, requireAdmin, async (request, response) => {
  const result = await pool.query('SELECT id, name, email, company, details, created_at::double precision AS "createdAt" FROM quote_enquiries ORDER BY created_at DESC')
  response.json({ enquiries: result.rows })
})

app.put('/api/auth/profile', requireUser, async (request, response) => {
  const name = typeof request.body?.name === 'string' ? request.body.name.trim() : ''
  if (!name) return response.status(400).json({ error: 'Name is required' })

  const currentPassword = typeof request.body?.currentPassword === 'string' ? request.body.currentPassword : ''
  const newPassword = typeof request.body?.newPassword === 'string' ? request.body.newPassword : ''

  if (newPassword && newPassword.length < 8) {
    return response.status(400).json({ error: 'A new password of at least 8 characters is required' })
  }

  if (newPassword) {
    const result = await pool.query('SELECT password_hash AS "passwordHash", salt FROM users WHERE id = $1', [request.user.id])
    const credentials = result.rows[0]
    if (!credentials || !validPassword(currentPassword, credentials)) {
      return response.status(401).json({ error: 'Current password is incorrect' })
    }
    const nextCredentials = hashPassword(newPassword)
    await pool.query(
      'UPDATE users SET name = $1, password_hash = $2, salt = $3, must_change_password = FALSE WHERE id = $4',
      [name, nextCredentials.hash, nextCredentials.salt, request.user.id],
    )
    const token = cookieValue(request, 'plan_vic_session')
    await pool.query('DELETE FROM sessions WHERE user_id = $1 AND token <> $2', [request.user.id, token])
  } else {
    await pool.query('UPDATE users SET name = $1 WHERE id = $2', [name, request.user.id])
  }

  response.json({ user: publicUser({ ...request.user, name, mustChangePassword: false }) })
})
app.post('/api/auth/change-password', requireUser, async (request, response) => {
  const { currentPassword, newPassword } = request.body || {}
  if (typeof newPassword !== 'string' || newPassword.length < 8) return response.status(400).json({ error: 'A new password of at least 8 characters is required' })
  const result = await pool.query('SELECT password_hash AS "passwordHash", salt FROM users WHERE id = $1', [request.user.id])
  const credentials = result.rows[0]
  if (!credentials || !validPassword(String(currentPassword || ''), credentials)) return response.status(401).json({ error: 'Current password is incorrect' })
  const nextCredentials = hashPassword(newPassword)
  await pool.query('UPDATE users SET password_hash = $1, salt = $2, must_change_password = FALSE WHERE id = $3', [nextCredentials.hash, nextCredentials.salt, request.user.id])
  const token = cookieValue(request, 'plan_vic_session')
  await pool.query('DELETE FROM sessions WHERE user_id = $1 AND token <> $2', [request.user.id, token])
  response.json({ user: publicUser({ ...request.user, mustChangePassword: false }) })
})

app.get('/api/projects', requireUser, requirePasswordChanged, async (request, response) => {
  const result = await pool.query(
    `SELECT id, user_id AS "userId", name, report, current_step AS step,
      created_at::double precision AS "createdAt", updated_at::double precision AS "updatedAt"
     FROM projects WHERE user_id = $1 OR ($2 = 'moderator' AND account_id = $3)
     ORDER BY updated_at DESC`,
    [request.user.id, request.user.accountRole, request.user.accountId],
  )
  response.json({ projects: result.rows })
})
app.post('/api/projects', requireUser, requirePasswordChanged, async (request, response) => {
  if (!request.user.accountId) return response.status(403).json({ error: 'An account is required to create projects' })
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const accountResult = await client.query('SELECT * FROM accounts WHERE id = $1 FOR UPDATE', [request.user.accountId])
    if (!accountResult.rowCount) {
      await client.query('ROLLBACK')
      return response.status(403).json({ error: 'Account not found' })
    }
    const account = accountResult.rows[0]
    const memberCountResult = await client.query('SELECT COUNT(*)::integer AS count FROM account_members WHERE account_id = $1', [account.id])
    if (memberCountResult.rows[0].count > account.seat_limit) {
      await client.query('ROLLBACK')
      return response.status(403).json({ error: 'This account has more users than its current seat allowance. Ask the moderator to update seats.' })
    }
    const usageResult = await client.query(
      `SELECT COUNT(*)::integer AS count FROM project_usage
       WHERE account_id = $1 AND ($2 = 'free' OR created_at >= $3)
         AND ($2 = 'free' OR created_at < $4)`,
      [account.id, account.plan_key, account.subscription_period_start || 0, account.subscription_period_end || 0],
    )
    if (!canCreateProject(account, usageResult.rows[0].count)) {
      await client.query('ROLLBACK')
      return response.status(403).json({
        error: account.plan_key === 'free' && !account.free_payment_method_verified
          ? 'Add a valid payment method to unlock your one free project'
          : 'This account has reached its project allowance or its subscription is inactive',
      })
    }
    const createdAt = Date.now()
    const project = {
      id: id(), userId: request.user.id, name: request.body.name || request.body.address || 'Untitled planning report',
      report: request.body.report || {}, step: Number.isInteger(request.body.step) && request.body.step >= 0 ? request.body.step : 0,
      createdAt, updatedAt: createdAt,
    }
    await client.query(
      'INSERT INTO projects (id, user_id, account_id, name, report, current_step, created_at, updated_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)',
      [project.id, project.userId, account.id, project.name, JSON.stringify(project.report), project.step, createdAt, createdAt],
    )
    await client.query('INSERT INTO project_usage (project_id, account_id, created_at) VALUES ($1, $2, $3)', [project.id, account.id, createdAt])
    await client.query('COMMIT')
    response.status(201).json({ project })
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
})
app.put('/api/projects/:projectId', requireUser, requirePasswordChanged, async (request, response) => {
  const updatedAt = Date.now()
  const result = await pool.query(
    `UPDATE projects SET report = COALESCE($1::jsonb, report), name = COALESCE($2, name),
      current_step = COALESCE($3, current_step), updated_at = $4
     WHERE id = $5 AND account_id = $6 AND (user_id = $7 OR $8 = 'moderator')
     RETURNING id, user_id AS "userId", name, report, current_step AS step,
       created_at::double precision AS "createdAt", updated_at::double precision AS "updatedAt"`,
    [request.body.report ? JSON.stringify(request.body.report) : null, request.body.name || null, Number.isInteger(request.body.step) && request.body.step >= 0 ? request.body.step : null, updatedAt, request.params.projectId, request.user.accountId, request.user.id, request.user.accountRole],
  )
  if (!result.rowCount) return response.status(404).json({ error: 'Project not found' })
  response.json({ project: result.rows[0] })
})
app.delete('/api/projects/:projectId', requireUser, requirePasswordChanged, async (request, response) => {
  const result = await pool.query(
    `DELETE FROM projects WHERE id = $1 AND account_id = $2 AND (user_id = $3 OR $4 = 'moderator')`,
    [request.params.projectId, request.user.accountId, request.user.id, request.user.accountRole],
  )
  if (!result.rowCount) return response.status(404).json({ error: 'Project not found' })
  response.sendStatus(204)
})

function requireCompanyPlan(request, response, next) {
  if (!['team_10', 'unlimited', 'custom'].includes(request.membership.planKey)) {
    return response.status(403).json({ error: 'A multi-user company subscription is required' })
  }
  next()
}

app.get('/api/company', requireUser, requirePasswordChanged, requireModerator, requireCompanyPlan, async (request, response) => {
  const [membersResult, projectsResult] = await Promise.all([
    pool.query(
      `SELECT users.id, users.name, users.email, account_members.role, account_members.joined_at::double precision AS "joinedAt"
       FROM account_members JOIN users ON users.id = account_members.user_id
       WHERE account_members.account_id = $1 ORDER BY account_members.joined_at`,
      [request.membership.accountId],
    ),
    pool.query(
      `SELECT projects.id, projects.user_id AS "userId", projects.name, projects.current_step AS step,
        projects.created_at::double precision AS "createdAt", projects.updated_at::double precision AS "updatedAt",
        users.name AS "userName", users.email AS "userEmail"
       FROM projects JOIN users ON users.id = projects.user_id
       WHERE projects.account_id = $1 ORDER BY projects.updated_at DESC`,
      [request.membership.accountId],
    ),
  ])
  response.json({
    account: {
      accountId: request.membership.accountId,
      planKey: request.membership.planKey,
      subscriptionStatus: request.membership.subscriptionStatus,
      seatLimit: request.membership.seatLimit,
      periodEnd: request.membership.periodEnd,
      companyName: request.membership.companyName,
      companyAddress: request.membership.companyAddress,
      templateUpdatedAt: request.membership.templateUpdatedAt,
    },
    members: membersResult.rows,
    projects: projectsResult.rows,
  })
})

app.put('/api/company', requireUser, requirePasswordChanged, requireModerator, requireCompanyPlan, async (request, response) => {
  const companyName = typeof request.body?.companyName === 'string' ? request.body.companyName.trim() : ''
  const companyAddress = typeof request.body?.companyAddress === 'string' ? request.body.companyAddress.trim() : ''
  if (!companyName || companyName.length > 200 || companyAddress.length > 1000) {
    return response.status(400).json({ error: 'Company name is required and must be 200 characters or fewer; address must be 1,000 characters or fewer' })
  }
  await pool.query('UPDATE accounts SET company_name = $1, company_address = $2 WHERE id = $3', [companyName, companyAddress, request.membership.accountId])
  response.json({ companyName, companyAddress })
})

app.post('/api/company/invitations', requireUser, requirePasswordChanged, requireModerator, requireCompanyPlan, async (request, response) => {
  const email = typeof request.body?.email === 'string' ? request.body.email.trim().toLowerCase() : ''
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return response.status(400).json({ error: 'Enter a valid user email address' })
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const accountResult = await client.query('SELECT * FROM accounts WHERE id = $1 FOR UPDATE', [request.membership.accountId])
    const account = accountResult.rows[0]
    if (!account || !['active', 'trialing'].includes(account.subscription_status) || Number(account.subscription_period_end) <= Date.now()) {
      await client.query('ROLLBACK')
      return response.status(403).json({ error: 'An active subscription is required to allocate seats' })
    }
    const allocationCount = await client.query(
      `SELECT (SELECT COUNT(*) FROM account_members WHERE account_id = $1)
        + (SELECT COUNT(*) FROM account_invitations WHERE account_id = $1 AND expires_at > $2) AS count`,
      [account.id, Date.now()],
    )
    if (Number(allocationCount.rows[0].count) >= account.seat_limit) {
      await client.query('ROLLBACK')
      return response.status(409).json({ error: 'All subscription seats are currently allocated' })
    }
    const token = crypto.randomBytes(32).toString('base64url')
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex')
    const now = Date.now()
    await client.query(
      `INSERT INTO account_invitations (token_hash, account_id, email, created_by, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (account_id, email) DO UPDATE SET token_hash = EXCLUDED.token_hash,
         created_by = EXCLUDED.created_by, expires_at = EXCLUDED.expires_at, created_at = EXCLUDED.created_at`,
      [tokenHash, account.id, email, request.user.id, now + 7 * 24 * 60 * 60 * 1000, now],
    )
    await client.query('COMMIT')
    response.status(201).json({ invitationToken: token, email, expiresAt: now + 7 * 24 * 60 * 60 * 1000 })
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
})

app.post('/api/company/invitations/accept', requireUser, requirePasswordChanged, async (request, response) => {
  const token = typeof request.body?.token === 'string' ? request.body.token : ''
  if (token.length < 40 || token.length > 100) return response.status(400).json({ error: 'Enter a valid company invitation link' })
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex')
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const invitationResult = await client.query(
      `SELECT account_invitations.account_id AS "accountId", account_invitations.email,
        account_invitations.expires_at AS "expiresAt", accounts.owner_user_id AS "ownerUserId",
        accounts.subscription_status AS "subscriptionStatus", accounts.subscription_period_end AS "periodEnd"
       FROM account_invitations JOIN accounts ON accounts.id = account_invitations.account_id
       WHERE account_invitations.token_hash = $1 FOR UPDATE OF account_invitations, accounts`,
      [tokenHash],
    )
    const invitation = invitationResult.rows[0]
    if (!invitation || invitation.email !== request.user.email || Number(invitation.expiresAt) <= Date.now()) {
      await client.query('ROLLBACK')
      return response.status(403).json({ error: 'This invitation is invalid, expired, or was sent to a different email address' })
    }
    if (!['active', 'trialing'].includes(invitation.subscriptionStatus) || Number(invitation.periodEnd) <= Date.now()) {
      await client.query('ROLLBACK')
      return response.status(403).json({ error: 'The company subscription is not active' })
    }
    const seatCount = await client.query('SELECT COUNT(*)::integer AS count FROM account_members WHERE account_id = $1', [invitation.accountId])
    const seatLimit = await client.query('SELECT seat_limit FROM accounts WHERE id = $1', [invitation.accountId])
    if (seatCount.rows[0].count >= seatLimit.rows[0].seat_limit) {
      await client.query('ROLLBACK')
      return response.status(409).json({ error: 'The company no longer has an available seat' })
    }
    const current = await client.query(
      `SELECT account_members.account_id AS "accountId", accounts.owner_user_id AS "ownerUserId",
        accounts.plan_key AS "planKey", accounts.subscription_status AS "subscriptionStatus"
       FROM account_members JOIN accounts ON accounts.id = account_members.account_id
       WHERE account_members.user_id = $1 FOR UPDATE OF account_members, accounts`,
      [request.user.id],
    )
    if (!current.rowCount || current.rows[0].ownerUserId !== request.user.id
      || current.rows[0].planKey !== 'free'
      || ['active', 'trialing'].includes(current.rows[0].subscriptionStatus)
      || current.rows[0].accountId === invitation.accountId) {
      await client.query('ROLLBACK')
      return response.status(409).json({ error: 'Only an uncommitted personal free account can accept a company invitation' })
    }
    await client.query('UPDATE project_usage SET account_id = $1 WHERE account_id = $2 AND project_id IN (SELECT id FROM projects WHERE user_id = $3)', [invitation.accountId, current.rows[0].accountId, request.user.id])
    await client.query('UPDATE projects SET account_id = $1 WHERE user_id = $2 AND account_id = $3', [invitation.accountId, request.user.id, current.rows[0].accountId])
    await client.query("UPDATE account_members SET account_id = $1, role = 'member', joined_at = $2 WHERE user_id = $3", [invitation.accountId, Date.now(), request.user.id])
    await client.query('DELETE FROM accounts WHERE id = $1', [current.rows[0].accountId])
    await client.query('DELETE FROM account_invitations WHERE token_hash = $1', [tokenHash])
    await client.query('COMMIT')
    response.json({ joined: true })
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
})

app.delete('/api/company/members/:userId', requireUser, requirePasswordChanged, requireModerator, requireCompanyPlan, async (request, response) => {
  if (request.params.userId === request.membership.ownerUserId) return response.status(400).json({ error: 'The company moderator cannot be removed' })
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [request.membership.accountId])
    const removed = await client.query(
      'DELETE FROM account_members WHERE user_id = $1 AND account_id = $2 RETURNING user_id',
      [request.params.userId, request.membership.accountId],
    )
    if (!removed.rowCount) {
      await client.query('ROLLBACK')
      return response.status(404).json({ error: 'Company member not found' })
    }
    const personalAccountId = id()
    const user = await client.query('SELECT name FROM users WHERE id = $1', [request.params.userId])
    await client.query(
      `INSERT INTO accounts (id, owner_user_id, company_name) VALUES ($1, $2, $3)`,
      [personalAccountId, request.params.userId, user.rows[0].name],
    )
    await client.query(
      `INSERT INTO account_members (user_id, account_id, role, joined_at)
       VALUES ($1, $2, 'moderator', $3)`,
      [request.params.userId, personalAccountId, Date.now()],
    )
    await client.query('UPDATE project_usage SET account_id = $1 WHERE account_id = $2 AND project_id IN (SELECT id FROM projects WHERE user_id = $3)', [personalAccountId, request.membership.accountId, request.params.userId])
    await client.query('UPDATE projects SET account_id = $1 WHERE user_id = $2 AND account_id = $3', [personalAccountId, request.params.userId, request.membership.accountId])
    await client.query('COMMIT')
    response.sendStatus(204)
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
})

app.put(
  '/api/company/template',
  requireUser,
  requirePasswordChanged,
  requireModerator,
  requireCompanyPlan,
  express.raw({ type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', limit: '10mb' }),
  async (request, response) => {
    if (!Buffer.isBuffer(request.body) || !request.body.length) return response.status(400).json({ error: 'Upload a non-empty Word .docx template' })
    try {
      const archive = new PizZip(request.body)
      if (!archive.file('[Content_Types].xml') || !archive.file('word/document.xml')) return response.status(400).json({ error: 'The file is not a valid Word document template' })
    } catch {
      return response.status(400).json({ error: 'The file is not a valid Word document template' })
    }
    const updatedAt = Date.now()
    await pool.query('UPDATE accounts SET company_template = $1, company_template_updated_at = $2 WHERE id = $3', [request.body, updatedAt, request.membership.accountId])
    response.json({ updatedAt })
  },
)

app.get('/api/company/template/download', requireUser, requirePasswordChanged, requireModerator, requireCompanyPlan, async (request, response) => {
  const result = await pool.query('SELECT company_template FROM accounts WHERE id = $1', [request.membership.accountId])
  if (!result.rows[0]?.company_template) return response.status(404).json({ error: 'No company template has been uploaded' })
  response.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  response.setHeader('Content-Disposition', 'attachment; filename="company-planning-report-template.docx"')
  response.send(result.rows[0].company_template)
})

app.get('/api/admin/users', requireUser, requireAdmin, async (request, response) => {
  const result = await pool.query(
    `SELECT users.id, users.name, users.email, users.role, users.created_at::double precision AS "createdAt",
      COUNT(DISTINCT projects.id)::integer AS "projectCount", accounts.id AS "accountId",
      accounts.plan_key AS "planKey", accounts.subscription_status AS "subscriptionStatus",
      accounts.project_limit AS "projectLimit", accounts.seat_limit AS "seatLimit",
      accounts.subscription_period_end::double precision AS "periodEnd"
     FROM users LEFT JOIN projects ON projects.user_id = users.id
     LEFT JOIN account_members ON account_members.user_id = users.id
     LEFT JOIN accounts ON accounts.id = account_members.account_id
     GROUP BY users.id, accounts.id ORDER BY users.created_at DESC`,
  )
  response.json({ users: result.rows })
})
app.put('/api/admin/accounts/:accountId/custom-entitlements', requireUser, requireAdmin, async (request, response) => {
  const { seatLimit, projectLimit, subscriptionStatus, periodEnd } = request.body || {}
  const end = periodEnd === null ? null : Number(periodEnd)
  if (!Number.isInteger(seatLimit) || seatLimit < 1 || seatLimit > 10000
    || !Number.isInteger(projectLimit) || projectLimit < 0 || projectLimit > 1000000
    || !['active', 'inactive', 'canceled'].includes(subscriptionStatus)
    || (end !== null && (!Number.isFinite(end) || end <= 0))
    || (subscriptionStatus === 'active' && (!end || end <= Date.now()))) {
    return response.status(400).json({ error: 'Provide valid custom seat/project limits and an active entitlement expiry in the future' })
  }
  const updated = await pool.query(
    `UPDATE accounts SET plan_key = 'custom', seat_limit = $1, project_limit = $2,
      subscription_status = $3, subscription_period_start = $4, subscription_period_end = $5
     WHERE id = $6 RETURNING id AS "accountId", seat_limit AS "seatLimit",
       project_limit AS "projectLimit", subscription_status AS "subscriptionStatus",
       subscription_period_end::double precision AS "periodEnd"`,
    [seatLimit, projectLimit, subscriptionStatus, Date.now(), end, request.params.accountId],
  )
  if (!updated.rowCount) return response.status(404).json({ error: 'Account not found' })
  response.json({ account: updated.rows[0] })
})
app.put('/api/admin/users/:userId/role', requireUser, requireAdmin, async (request, response) => {
  const { role } = request.body || {}
  if (role !== 'admin' && role !== 'user') return response.status(400).json({ error: 'Role must be admin or user' })
  if (request.params.userId === request.user.id && role !== 'admin') return response.status(400).json({ error: 'You cannot remove your own administrator role' })

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['planning-report-admin-accounts'])
    const target = await client.query('SELECT id, role FROM users WHERE id = $1 FOR UPDATE', [request.params.userId])
    if (!target.rowCount) {
      await client.query('ROLLBACK')
      return response.status(404).json({ error: 'Account not found' })
    }
    if (target.rows[0].role === 'admin' && role !== 'admin') {
      const admins = await client.query("SELECT COUNT(*)::integer AS count FROM users WHERE role = 'admin'")
      if (admins.rows[0].count <= 1) {
        await client.query('ROLLBACK')
        return response.status(409).json({ error: 'The last administrator cannot be demoted' })
      }
    }
    const updated = await client.query('UPDATE users SET role = $1 WHERE id = $2 RETURNING id, name, email, role, created_at::double precision AS "createdAt"', [role, request.params.userId])
    await client.query('COMMIT')
    response.json({ user: updated.rows[0] })
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
})
app.delete('/api/admin/users/:userId', requireUser, requireAdmin, async (request, response) => {
  if (request.params.userId === request.user.id) return response.status(400).json({ error: 'You cannot delete your own account' })
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['planning-report-admin-accounts'])
    const target = await client.query('SELECT id, role FROM users WHERE id = $1 FOR UPDATE', [request.params.userId])
    if (!target.rowCount) {
      await client.query('ROLLBACK')
      return response.status(404).json({ error: 'Account not found' })
    }
    if (target.rows[0].role === 'admin') {
      const admins = await client.query("SELECT COUNT(*)::integer AS count FROM users WHERE role = 'admin'")
      if (admins.rows[0].count <= 1) {
        await client.query('ROLLBACK')
        return response.status(409).json({ error: 'The last administrator cannot be deleted' })
      }
    }
    const ownedAccount = await client.query(
      `SELECT accounts.id, accounts.stripe_subscription_id, accounts.subscription_status
       FROM account_members JOIN accounts ON accounts.id = account_members.account_id
       WHERE account_members.user_id = $1 AND account_members.role = 'moderator'
       FOR UPDATE OF accounts`,
      [request.params.userId],
    )
    if (ownedAccount.rowCount) {
      const account = ownedAccount.rows[0]
      const members = await client.query('SELECT COUNT(*)::integer AS count FROM account_members WHERE account_id = $1', [account.id])
      if (members.rows[0].count > 1) {
        await client.query('ROLLBACK')
        return response.status(409).json({ error: 'Remove company members before deleting its moderator account' })
      }
      if (account.stripe_subscription_id && ['active', 'trialing', 'past_due', 'unpaid'].includes(account.subscription_status)) {
        await client.query('ROLLBACK')
        return response.status(409).json({ error: 'Cancel the Stripe subscription before deleting its account' })
      }
    }
    await client.query('DELETE FROM users WHERE id = $1', [request.params.userId])
    await client.query('COMMIT')
    response.sendStatus(204)
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
})
app.post('/api/admin/users/:userId/reset-password', requireUser, requireAdmin, async (request, response) => {
  if (request.params.userId === request.user.id) return response.status(400).json({ error: 'Use the account password change flow to update your own password' })
  const temporaryPassword = crypto.randomBytes(12).toString('base64url')
  const credentials = hashPassword(temporaryPassword)
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const updated = await client.query(
      'UPDATE users SET password_hash = $1, salt = $2, must_change_password = TRUE WHERE id = $3 RETURNING id',
      [credentials.hash, credentials.salt, request.params.userId],
    )
    if (!updated.rowCount) {
      await client.query('ROLLBACK')
      return response.status(404).json({ error: 'Account not found' })
    }
    await client.query('DELETE FROM sessions WHERE user_id = $1', [request.params.userId])
    await client.query('COMMIT')
    response.json({ temporaryPassword })
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
})
app.get('/api/admin/projects', requireUser, requireAdmin, async (request, response) => {
  const result = await pool.query(
    `SELECT projects.id, projects.user_id AS "userId", projects.name, projects.current_step AS step,
      projects.created_at::double precision AS "createdAt", projects.updated_at::double precision AS "updatedAt",
      users.name AS "userName", users.email AS "userEmail"
     FROM projects JOIN users ON users.id = projects.user_id ORDER BY projects.updated_at DESC`,
  )
  response.json({ projects: result.rows })
})
app.get('/api/admin/projects/:projectId', requireUser, requireAdmin, async (request, response) => {
  const result = await pool.query(
    `SELECT projects.id, projects.user_id AS "userId", projects.name, projects.report,
      projects.current_step AS step, projects.created_at::double precision AS "createdAt",
      projects.updated_at::double precision AS "updatedAt", users.name AS "userName", users.email AS "userEmail"
     FROM projects JOIN users ON users.id = projects.user_id WHERE projects.id = $1`,
    [request.params.projectId],
  )
  if (!result.rowCount) return response.status(404).json({ error: 'Project not found' })
  response.json({ project: result.rows[0] })
})
app.put('/api/admin/projects/:projectId', requireUser, requireAdmin, async (request, response) => {
  const { name, report, step } = request.body || {}
  if (typeof name !== 'string' || !name.trim() || name.length > 200) return response.status(400).json({ error: 'Project name is required and must be 200 characters or fewer' })
  if (!report || typeof report !== 'object' || Array.isArray(report)) return response.status(400).json({ error: 'Project report must be a JSON object' })
  if (!Number.isInteger(step) || step < 0) return response.status(400).json({ error: 'Project step must be a non-negative integer' })
  const result = await pool.query(
    'UPDATE projects SET name = $1, report = $2::jsonb, current_step = $3, updated_at = $4 WHERE id = $5 RETURNING id, user_id AS "userId", name, report, current_step AS step, created_at::double precision AS "createdAt", updated_at::double precision AS "updatedAt"',
    [name.trim(), JSON.stringify(report), step, Date.now(), request.params.projectId],
  )
  if (!result.rowCount) return response.status(404).json({ error: 'Project not found' })
  response.json({ project: result.rows[0] })
})
app.delete('/api/admin/projects/:projectId', requireUser, requireAdmin, async (request, response) => {
  const result = await pool.query('DELETE FROM projects WHERE id = $1', [request.params.projectId])
  if (!result.rowCount) return response.status(404).json({ error: 'Project not found' })
  response.sendStatus(204)
})
app.get('/api/admin/template', requireUser, requireAdmin, async (request, response) => {
  const result = await pool.query('SELECT updated_at::double precision AS "updatedAt" FROM app_settings WHERE key = $1', ['document_template'])
  response.json({ available: Boolean(result.rowCount), updatedAt: result.rows[0]?.updatedAt ?? null })
})
app.get('/api/admin/template/download', requireUser, requireAdmin, async (request, response) => {
  const result = await pool.query('SELECT value FROM app_settings WHERE key = $1', ['document_template'])
  if (!result.rowCount) return response.status(404).json({ error: 'No Word template is configured' })
  response.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  response.setHeader('Content-Disposition', 'attachment; filename="planning-report-template.docx"')
  response.send(result.rows[0].value)
})
app.put(
  '/api/admin/template',
  requireUser,
  requireAdmin,
  express.raw({ type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', limit: '10mb' }),
  async (request, response) => {
    if (!Buffer.isBuffer(request.body) || !request.body.length) return response.status(400).json({ error: 'Upload a non-empty Word .docx template' })
    try {
      const archive = new PizZip(request.body)
      if (!archive.file('[Content_Types].xml') || !archive.file('word/document.xml')) return response.status(400).json({ error: 'The file is not a valid Word document template' })
    } catch {
      return response.status(400).json({ error: 'The file is not a valid Word document template' })
    }
    await pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
      ['document_template', request.body, Date.now()],
    )
    response.json({ updatedAt: Date.now() })
  },
)

app.get('/api/vicmap/lookup', async (request, response) => {
  const address = String(request.query.address || '').trim()
  if (!address) return response.status(400).json({ error: 'An address is required' })
  try {
    const geocoded = await geocodeAddress(address)
    if (!geocoded) return response.status(404).json({ error: 'The address could not be geocoded' })
    const feature = await queryParcel(geocoded)
    if (!feature) return response.status(404).json({ error: 'No Vicmap parcel found for this address' })
    const attributes = feature.attributes || {}
    const [zoneFeatures, overlayFeatures] = await Promise.all([queryPlanningLayerOrEmpty(3, feature.geometry), queryPlanningLayerOrEmpty(2, feature.geometry)])
    const zoneAttributes = zoneFeatures[0]?.attributes || {}
    const zone = zoneAttributes.zone_code || ''
    const zoneDescription = zoneAttributes.zone_description || ''
    const overlays = [...new Map(overlayFeatures.map(({ attributes: overlay }) => [`${overlay.zone_code}-${overlay.zone_description}`, `${overlay.zone_code} — ${overlay.zone_description}`])).values()].join('\n')
    const lga = zoneAttributes.lga || overlayFeatures[0]?.attributes?.lga || ''
    const geodesicSiteArea = geodesicAreaFromWebMercator(feature.geometry)
    const sharedMapExtent = imageExtent(feature.geometry)
    const overlayGroups = [...new Map(overlayFeatures.map((feature) => [`${feature.attributes.zone_code}-${feature.attributes.zone_description}`, []])).keys()].map((key) => overlayFeatures.filter((feature) => `${feature.attributes.zone_code}-${feature.attributes.zone_description}` === key))
    response.json({ address: geocoded.address, location: geocoded, parcel: { zone, zoneDescription, overlays, lga, siteArea: geodesicSiteArea ?? attributes.SHAPE__AREA ?? attributes.Shape__Area ?? '', geometry: feature.geometry || null, spatialReference: serviceSpatialReference }, maps: { satellite: satelliteImageUrl(feature.geometry), satelliteBoundary: boundaryOverlayUrl(feature.geometry), zoning: svgMap(zoneFeatures, '#d77c62', `${zone || 'ZONE'} / ${zoneDescription || 'ZONING'}`, sharedMapExtent), overlays: overlayGroups.map((group) => svgMap(group, '#6b9c7d', `${group[0]?.attributes.zone_code || 'OVERLAY'} / ${group[0]?.attributes.zone_description || ''}`, sharedMapExtent)).filter(Boolean) }, planningControlsAvailable: Boolean(zone || zoneDescription || overlays), message: zone || zoneDescription || overlays ? 'Parcel and planning controls found' : 'Parcel found; no planning controls intersected this parcel', raw: { parcel: attributes, geodesicSiteArea, zone: zoneAttributes, overlays: overlayFeatures.map(({ attributes: overlay }) => overlay) } })
  } catch (error) {
    response.status(502).json({ error: 'Vicmap lookup failed', detail: error.message })
  }
})

app.get('/api/planning/standards', async (request, response) => {
  const lga = String(request.query.lga || '').trim()
  const zone = String(request.query.zone || '').trim()
  const dwellings = Number(request.query.dwellings || 1)
  if (!lga || !zone) return response.status(400).json({ error: 'LGA and zone are required' })
  try {
    response.json(await scrapePlanningStandards(lga, zone, dwellings))
  } catch (error) {
    response.status(502).json({ error: 'Planning standards scrape failed', detail: error.message })
  }
})

async function renderMapImage(browser, base, overlay) {
  if (!base && !overlay) return null
  const page = await browser.newPage()
  try {
    await page.setViewport({ width: 900, height: 600 })
    const layer = (src, zIndex) => src ? `<img src="${src}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:fill;z-index:${zIndex}">` : ''
    await page.setContent(`<!doctype html><body style="margin:0;background:#dfe5ce"><div style="position:relative;width:900px;height:600px;overflow:hidden">${layer(base, 0)}${layer(overlay, 1)}</div></body>`, { waitUntil: 'networkidle0', timeout: 60000 })
    const element = await page.$('div')
    const screenshot = await element.screenshot({ type: 'png' })
    return `data:image/png;base64,${screenshot.toString('base64')}`
  } finally {
    await page.close()
  }
}
function maxCoveragePercent(zone) { const z = String(zone || '').trim().toUpperCase(); if (z.startsWith('NRZ')) return 60; if (z.startsWith('GRZ')) return 65; if (z.startsWith('RGZ') || z.startsWith('MUZ') || z.startsWith('HCTZ')) return 70; return 60 }
function maxCrossoverWidth(frontage) { const f = Number(frontage) || 0; if (!f) return ''; return +(f < 20 ? f * 0.4 : f * 0.33).toFixed(2) }
function documentData(report) {
  const siteArea = Number(report.siteArea) || 0
  const gardenArea = Number(report.gardenArea) || 0
  const canopyArea = Number(report.canopy) || 0
  const zone = String(report.zone || '').trim().toUpperCase()
  const gardenClause = zone.startsWith('GRZ') ? '32.08' : zone.startsWith('NRZ') ? '32.09' : zone.startsWith('RGZ') ? '32.07' : 'the applicable zone schedule'
  const calculatedRequirement = siteArea > 650 ? 35 : siteArea > 500 ? 30 : siteArea >= 400 ? 25 : 0
  const gardenRequirement = report.gardenRequirement !== undefined && report.gardenRequirement !== '' ? report.gardenRequirement : calculatedRequirement || ''
  const gardenAchieved = siteArea && gardenArea ? Math.round((gardenArea / siteArea) * 100) : ''
  const canopyRequired = siteArea >= 1500 ? 20 : siteArea >= 1000 ? 15 : siteArea > 0 ? 10 : ''
  const canopyAchieved = siteArea && canopyArea ? Math.round((canopyArea / siteArea) * 100) : ''
  const gardenRequirementArea = siteArea && gardenRequirement !== '' ? (siteArea * Number(gardenRequirement || 0)) / 100 : ''
  const canopyRequiredArea = siteArea && canopyRequired !== '' ? (siteArea * Number(canopyRequired || 0)) / 100 : ''
  const siteCoveragePercent = siteArea && Number(report.siteCoverage) ? Math.round((Number(report.siteCoverage) / siteArea) * 1000) / 10 : ''
  const permeableAreaPercent = siteArea && Number(report.permeable) ? Math.round((Number(report.permeable) / siteArea) * 1000) / 10 : ''
  const canopyAreaPercent = siteArea && canopyArea ? Math.round((canopyArea / siteArea) * 1000) / 10 : ''
  const ss = report.streetSetback || { compliant: false, distance: '', notes: '' }
  const bh = report.buildingHeightClause || { compliant: false, maxHeight: '', notes: '' }
  const srs = report.sideRearSetbacks || { compliant: false, method: 'B2-3.1', boundaries: [], notes: '' }
  const wb = report.wallsOnBoundary || { compliant: false, count: '', walls: [], notes: '' }
  const sc = report.siteCoverageClause || { compliant: false, notes: '' }
  const ac = report.accessClause || { compliant: false, proposedWidth: '', treeEncroachmentPct: '', notes: '' }
  const wallsOnBoundaryData = buildWallsOnBoundaryData(wb)
  const streetSetbackNotes = (ss.notes || '').trim() || 'Front setback compliant with planning controls.'
  const buildingHeightNotes = (bh.notes || '').trim() || 'Maximum height is below the requirement of the zoning.'
  const { sideRearBoundaries, sideRearSetbackRows } = buildSideRearSetbackData(srs.boundaries, srs.method)
  const data = {
    title: report.address || 'Untitled planning report',
    date: new Date().toLocaleDateString('en-AU', { day: 'numeric', month: 'long', year: 'numeric' }),
    coverImage: report.coverImage || '',
    ...buildParkingData(report),
    ...buildDevelopmentDescription(report),
    gardenClause, gardenRequirement, gardenRequirementArea, gardenAchieved, canopyRequired, canopyRequiredArea, canopyAchieved,
    siteCoveragePercent,
    siteCoveragePercentage: siteCoveragePercent,
    permeableAreaPercent,
    permeableAreaPercentage: permeableAreaPercent,
    canopyAreaPercent,
    canopyAreaPercentage: canopyAreaPercent,
    streetSetbackDistance: ss.distance || '',
    hasSecondaryStreetFrontage: Boolean(ss.hasSecondaryFrontage && ss.secondaryDistance),
    secondaryStreetSetbackDistance: ss.secondaryDistance || '',
    streetSetbackNotes,
    streetSetbackCompliant: complianceLabel(ss.compliant),
    streetSetbackAppealRights: appealRightsLabel(ss, true),
    buildingHeightValue: bh.maxHeight || '',
    buildingHeightNotes,
    buildingHeightCompliant: complianceLabel(bh.compliant),
    buildingHeightAppealRights: appealRightsLabel(bh, true),
    sideRearSetbacksMethod: srs.method || 'B2-3.1',
    sideRearSetbacksNotes: (srs.notes || '').trim() || 'All setbacks have been assessed as per their relevance to the boundary. All setbacks and heights are deemed compliant.',
    sideRearSetbacksCompliant: complianceLabel(srs.compliant),
    sideRearSetbacksAppealRights: appealRightsLabel(srs, true),
    sideRearBoundaries,
    sideRearSetbackRows,
    wallsOnBoundaryCompliant: complianceLabel(wb.compliant),
    wallsOnBoundaryAppealRights: appealRightsLabel(wb, true),
    wallsOnBoundaryCount: wallsOnBoundaryData.count,
    wallsOnBoundaryNone: wallsOnBoundaryData.none,
    wallsOnBoundaryNotes: (wb.notes || '').trim() || (wallsOnBoundaryData.none
      ? 'No walls are proposed on the boundary.'
      : 'Total wall on boundary length is within the allowable distance.'),
    wallsOnBoundary: wallsOnBoundaryData.walls,
    siteCoverageAchieved: siteCoveragePercent,
    siteCoverageAllowed: maxCoveragePercent(report.zone || ''),
    siteCoverageCompliant: complianceLabel(sc.compliant),
    siteCoverageAppealRights: appealRightsLabel(sc, true),
    siteCoverageNotes: (sc.notes || '').trim() || 'Site coverage within the allowable requirements.',
    accessCompliant: complianceLabel(ac.compliant),
    accessAppealRights: appealRightsLabel(ac, true),
    accessAllowedWidth: maxCrossoverWidth(report.frontage),
    accessAllowedPercent: Number(report.frontage) && Number(report.frontage) < 20 ? 40 : (Number(report.frontage) ? 33 : 0),
    accessProposedWidth: ac.proposedWidth || '',
    accessTreeEncroachmentPct: ac.treeEncroachmentPct || '',
    accessNotes: (ac.notes || '').trim() || 'Crossover width within the allowable requirement achieved.',
    treeCanopyCompliant: complianceLabel((report.treeCanopyClause || {}).compliant),
    treeCanopyAppealRights: appealRightsLabel(report.treeCanopyClause || {}, true),
    treeCanopyCount: report.treeCanopyClause?.count || '',
    treeCanopyNotes: report.treeCanopyClause?.notes || 'Tree canopy requirements achieved. Relevant diagramming on TP5.',
    frontFenceCompliant: complianceLabel(report.frontFenceClause?.compliant),
    frontFenceAppealRights: appealRightsLabel(report.frontFenceClause || {}, true),
    frontFenceNotes: report.frontFenceClause?.notes || 'The maximum height of the front fence is: 0.9m.',
    dwellingDiversityCompliant: complianceLabel(report.dwellingDiversityClause?.compliant),
    dwellingDiversityAppealRights: appealRightsLabel(report.dwellingDiversityClause || {}),
    dwellingDiversityNotes: report.dwellingDiversityClause?.notes || 'Not applicable as less than 10 dwellings.',
    parkingLocationCompliant: complianceLabel(report.parkingLocationClause?.compliant),
    parkingLocationAppealRights: appealRightsLabel(report.parkingLocationClause || {}),
    parkingLocationNotes: report.parkingLocationClause?.notes || 'All windows within accessways achieve 1m where sills are 1.5m.',
    streetIntegrationCompliant: complianceLabel(report.streetIntegration?.compliant),
    streetIntegrationAppealRights: appealRightsLabel(report.streetIntegration || {}),
    streetIntegrationAllowedWidth: maxCrossoverWidth
      ? report.frontage ? +(Number(report.frontage) * 0.2).toFixed(2) : ''
      : '', // 20% of frontage
    streetIntegrationProposedWidth: report.streetIntegration?.proposedServicesWidth || '',
    streetIntegrationNotes: report.streetIntegration?.notes || 'All dwellings provided with habitable rooms at either ground or first floor.',
    entryClauseCompliant: complianceLabel(report.entryClause?.compliant),
    entryClauseAppealRights: appealRightsLabel(report.entryClause || {}),
    entryNotes: report.entryClause?.notes || 'All entry porches covered by 1.2 x 1.2 (1.44m2) canopy.',
    privateOpenSpaceCompliant: complianceLabel(report.privateOpenSpaceClause?.compliant),
    privateOpenSpaceAppealRights: appealRightsLabel(report.privateOpenSpaceClause || {}),
    privateOpenSpaceNotes: report.privateOpenSpaceClause?.notes || 'All dwellings supplied with minimum 25m2 S.P.O.S.',
    solarAccessOpenSpaceCompliant: complianceLabel(report.solarAccessOpenSpaceClause?.compliant),
    solarAccessOpenSpaceAppealRights: appealRightsLabel(report.solarAccessOpenSpaceClause || {}),
    solarAccessOpenSpaceNotes: report.solarAccessOpenSpaceClause?.notes || 'All dwellings achieve required setbacks to achieve solar requirements to S.P.O.S.',
    functionalLayoutCompliant: complianceLabel(report.functionalLayoutClause?.compliant),
    functionalLayoutAppealRights: appealRightsLabel(report.functionalLayoutClause || {}),
    functionalLayoutNotes: report.functionalLayoutClause?.notes || 'All minimum room dimensions and areas achieved.',
    roomDepthCompliant: complianceLabel(report.roomDepthClause?.compliant),
    roomDepthAppealRights: appealRightsLabel(report.roomDepthClause || {}),
    roomDepthNotes: report.roomDepthClause?.notes || 'All dwellings provide dual aspect to all Living / kitchen / dining areas.',
    daylightNewWindowsCompliant: complianceLabel(report.daylightNewWindowsClause?.compliant),
    daylightNewWindowsAppealRights: appealRightsLabel(report.daylightNewWindowsClause || {}),
    daylightNewWindowsNotes: report.daylightNewWindowsClause?.notes || 'All new habitable room windows are provided with 3m2 clear to sky.',
    naturalVentilationCompliant: complianceLabel(report.naturalVentilationClause?.compliant),
    naturalVentilationAppealRights: appealRightsLabel(report.naturalVentilationClause || {}),
    naturalVentilationNotes: report.naturalVentilationClause?.notes || 'Relevant diagramming on TP5.',
    storageCompliant: complianceLabel(report.storageClause?.compliant),
    storageAppealRights: appealRightsLabel(report.storageClause || {}),
    storageNotes: report.storageClause?.notes || '6m³ storage provided to all dwellings.',
    accessibilityCompliant: complianceLabel(report.accessibilityClause?.compliant),
    accessibilityAppealRights: appealRightsLabel(report.accessibilityClause || {}),
    accessibilityNotes: report.accessibilityClause?.notes || 'Not applicable to this application.',
    daylightExistingWindowsCompliant: complianceLabel(report.daylightExistingWindowsClause?.compliant),
    daylightExistingWindowsAppealRights: appealRightsLabel(report.daylightExistingWindowsClause || {}, true),
    daylightExistingWindowsNotes: report.daylightExistingWindowsClause?.notes || 'All existing habitable room windows have been provided with 3m2 clear to sky as required.',
    northFacingWindowsCompliant: complianceLabel(report.northFacingWindowsClause?.compliant),
    northFacingWindowsAppealRights: appealRightsLabel(report.northFacingWindowsClause || {}, true),
    northFacingWindowsNotes: report.northFacingWindowsClause?.notes || 'All north facing windows are setback appropriately from the proposal via compliant dimensions.',
    overshadowingSosCompliant: complianceLabel(report.overshadowingSosClause?.compliant),
    overshadowingSosAppealRights: appealRightsLabel(report.overshadowingSosClause || {}, true),
    overshadowingSosNotes: report.overshadowingSosClause?.notes || 'All shadowing calculated on TP6 - TP9. This is assessed as compliant.',
    overlookingCompliant: complianceLabel(report.overlookingClause?.compliant),
    overlookingAppealRights: appealRightsLabel(report.overlookingClause || {}, true),
    overlookingNotes: report.overlookingClause?.notes || 'Overlooking arc annotated on plans. All relevant floor levels have been dimensioned. Screening has been annotated where required.',
    internalViewsCompliant: complianceLabel(report.internalViewsClause?.compliant),
    internalViewsAppealRights: appealRightsLabel(report.internalViewsClause || {}),
    internalViewsNotes: report.internalViewsClause?.notes || 'Proposal does not propose overlooking internally.',
    stormwaterCompliant: complianceLabel(report.stormwaterManagement?.compliant),
    stormwaterAppealRights: appealRightsLabel(report.stormwaterManagement || {}),
    stormwaterManagementSystems: [
      report.stormwaterManagement?.rainwaterTank ? `Rainwater tank${report.stormwaterManagement.rainwaterTankSize ? ` (${report.stormwaterManagement.rainwaterTankSize} L)` : ''}` : '',
      report.stormwaterManagement?.permeablePaving ? 'Permeable paving' : '',
      report.stormwaterManagement?.rainGardens ? 'Rain gardens' : '',
    ].filter(Boolean).join(', ') || '—',
    stormwaterAreasReuse: [
      report.stormwaterManagement?.reuseSanitary ? 'Sanitary flushing' : '',
      report.stormwaterManagement?.reuseLaundry ? 'Laundry' : '',
      report.stormwaterManagement?.reuseGarden ? 'Garden watering' : '',
    ].filter(Boolean).join(', ') || '—',
    stormwaterRainwaterTankSize: report.stormwaterManagement?.rainwaterTankSize || '',
    stormwaterNotes: ((report.stormwaterManagement || {}).notes || '').trim(),
    overshadowingSolarCompliant: complianceLabel(report.overshadowingSolarClause?.compliant),
    overshadowingSolarAppealRights: appealRightsLabel(report.overshadowingSolarClause || {}, true),
    overshadowingSolarNotes: report.overshadowingSolarClause?.notes || 'Neighbouring solar facilities are sited appropriate distance from boundary. No shadowing occurs over facilities.',
    rooftopSolarCompliant: complianceLabel(report.rooftopSolarClause?.compliant),
    rooftopSolarAppealRights: appealRightsLabel(report.rooftopSolarClause || {}),
    rooftopSolarNotes: report.rooftopSolarClause?.notes || 'Refer to dedicated area on page no. TP4 for further details.',
    solarProtectionCompliant: complianceLabel(report.solarProtectionClause?.compliant),
    solarProtectionAppealRights: appealRightsLabel(report.solarProtectionClause || {}),
    solarProtectionNotes: report.solarProtectionClause?.notes || 'Fixed shading devices have been annotated, dimensioned and tagged on plans and shown on elevations.',
    wasteRecyclingCompliant: complianceLabel(report.wasteRecyclingClause?.compliant),
    wasteRecyclingAppealRights: appealRightsLabel(report.wasteRecyclingClause || {}),
    wasteRecyclingNotes: report.wasteRecyclingClause?.notes || 'Refer to dedicated area on page no. TP5 for further details.',
    noiseImpactsCompliant: complianceLabel(report.noiseImpactsClause?.compliant),
    noiseImpactsAppealRights: appealRightsLabel(report.noiseImpactsClause || {}),
    noiseImpactsNotes: report.noiseImpactsClause?.notes || 'All mechanical plant equipment and storage have been located away from habitable windows. All have been screened in their respective yards away from public using fencing.',
    energyEfficiencyCompliant: complianceLabel(report.energyEfficiencyClause?.compliant),
    energyEfficiencyAppealRights: appealRightsLabel(report.energyEfficiencyClause || {}),
    energyEfficiencyNotes: report.energyEfficiencyClause?.notes || 'Not applicable to this application.',
    openSpace: (report.openSpace || []).map((space, index) => ({ label: `Dwelling ${index + 1}`, secluded: space.secluded || '', total: space.total || '' })),
    existingTrees: (report.existingTrees || []).map((tree) => ({ number: tree.number || '', species: tree.species || '', spreadHeight: tree.spreadHeight || '', status: tree.status || '', location: tree.location || '', retain: tree.retain || '' })),
    noExistingTrees: Boolean(report.existingTreesNone),
    canopyTreesResponse: (typeof report.canopyTreesResponse === 'string' && report.canopyTreesResponse.trim()) || (report.existingTreesNone
      ? 'No existing canopy trees are present on the site.'
      : 'As per Arborist Report\n\nAll new canopy trees species and calculations as per provided landscape plan.')
  }
  for (const key of ['address', 'zone', 'zoneDescription', 'overlays', 'lga', 'dwellings', 'storeys', 'existing', 'siteArea', 'frontage', 'frontageStreet', 'siteCoverage', 'permeable', 'gardenArea', 'canopy', 'maxHeight', 'summary', 'ordinance', 'carParking']) data[key] = report[key] || ''
  data.summary = report.summary || buildDevelopmentSummary(report)
  return data
}

app.post('/api/report/document', requireUser, requirePasswordChanged, async (request, response) => {
  try {
    const companyTemplate = await pool.query('SELECT company_template FROM accounts WHERE id = $1', [request.user.accountId])
    const templateResult = companyTemplate.rows[0]?.company_template
      ? { rows: [{ value: companyTemplate.rows[0].company_template }], rowCount: 1 }
      : await pool.query('SELECT value FROM app_settings WHERE key = $1', ['document_template'])
    if (!templateResult.rowCount) return response.status(503).json({ error: 'No Word template is configured. An administrator can upload the default template.' })
    const report = request.body || {}
    const images = report.images || {}
    const data = documentData(report)
    const overlaySources = (images.overlays || []).filter(Boolean).slice(0, 4)
    if (images.satellite || images.satelliteBoundary || images.zoning || overlaySources.length) {
      const browser = await launchBrowser()
      try {
        data.satelliteImage = await renderMapImage(browser, images.satellite, images.satelliteBoundary)
        data.zoningMap = await renderMapImage(browser, images.satellite, images.zoning)
        for (const [index, overlay] of overlaySources.entries()) data[`overlayMap${index + 1}`] = await renderMapImage(browser, images.satellite, overlay)
      } finally {
        await browser.close()
      }
    }
    const imageModule = new ImageModule({
      centered: false,
      fileType: 'docx',
      getImage: (tagValue) => {
        const source = typeof tagValue === 'string' && tagValue.includes(',') ? tagValue.split(',')[1] : tagValue
        return Buffer.from(source, 'base64')
      },
      getSize: (img, tagValue, tagName) => {
        const name = String(tagName || '').toLowerCase()
        return name.includes('cover') ? [540, 320] : [480, 320]
      },
    })
    const zip = new PizZip(templateResult.rows[0].value)
    const doc = new Docxtemplater(zip, { modules: [imageModule], linebreaks: true, paragraphLoop: true })
    doc.render(data)
    const outputZip = doc.getZip()
    let drawingId = 0
    const fixedXml = outputZip.file('word/document.xml').asText().replace(/<wp:docPr id="\d+"/g, () => `<wp:docPr id="${++drawingId}"`)
    outputZip.file('word/document.xml', fixedXml)
    const buffer = outputZip.generate({ type: 'nodebuffer', compression: 'DEFLATE' })
    response.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    response.setHeader('Content-Disposition', 'attachment; filename="planning-report.docx"')
    response.send(buffer)
  } catch (error) {
    response.status(502).json({ error: 'Document generation failed', detail: error.message })
  }
})

initializeDatabase().then(() => {
  app.listen(port, () => console.log(`PLAN / VIC API listening on http://localhost:${port}`))
}).catch((error) => {
  console.error('Failed to initialize PostgreSQL:', error)
  process.exit(1)
})