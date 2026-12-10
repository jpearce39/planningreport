import fs from 'node:fs'
import path from 'node:path'
import pg from 'pg'

const { Pool } = pg
const databaseUrl = process.env.DATABASE_URL

if (!databaseUrl) throw new Error('DATABASE_URL must be set to a PostgreSQL connection string')

const connectionUrl = new URL(databaseUrl)
const connectionOptions = connectionUrl.searchParams.get('options')
connectionUrl.searchParams.set(
  'options',
  [connectionOptions, '-c search_path=public'].filter(Boolean).join(' '),
)

export const pool = new Pool({
  connectionString: connectionUrl.toString(),
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : undefined,
})

const legacyStoreFile = path.resolve('data', 'store.json')

export async function initializeDatabase() {
  await pool.query(`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    must_change_password BOOLEAN NOT NULL DEFAULT FALSE
  )`)
  await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'user'")
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE')
  await pool.query(`CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    plan_key TEXT NOT NULL DEFAULT 'free',
    subscription_status TEXT NOT NULL DEFAULT 'inactive',
    project_limit INTEGER NOT NULL DEFAULT 1,
    seat_limit INTEGER NOT NULL DEFAULT 1,
    subscription_period_start BIGINT,
    subscription_period_end BIGINT,
    stripe_customer_id TEXT UNIQUE,
    stripe_subscription_id TEXT UNIQUE,
    subscription_event_created BIGINT,
    stripe_payment_method_id TEXT,
    free_payment_method_verified BOOLEAN NOT NULL DEFAULT FALSE,
    cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE,
    company_name TEXT NOT NULL DEFAULT '',
    company_address TEXT NOT NULL DEFAULT '',
    company_template BYTEA,
    company_template_updated_at BIGINT
  )`)
  await pool.query('ALTER TABLE accounts ADD COLUMN IF NOT EXISTS subscription_event_created BIGINT')
  await pool.query(`CREATE TABLE IF NOT EXISTS account_members (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('moderator', 'member')),
    joined_at BIGINT NOT NULL
  )`)
  await pool.query('CREATE INDEX IF NOT EXISTS account_members_account_idx ON account_members (account_id, joined_at)')
  await pool.query(`CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at BIGINT NOT NULL
  )`)
  await pool.query('CREATE INDEX IF NOT EXISTS sessions_expires_at_idx ON sessions (expires_at)')
  await pool.query(`CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    report JSONB NOT NULL DEFAULT '{}'::jsonb,
    current_step INTEGER NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  )`)
  await pool.query('ALTER TABLE projects ADD COLUMN IF NOT EXISTS account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL')
  await pool.query('ALTER TABLE projects ADD COLUMN IF NOT EXISTS current_step INTEGER NOT NULL DEFAULT 0')
  await pool.query('CREATE INDEX IF NOT EXISTS projects_user_updated_idx ON projects (user_id, updated_at DESC)')
  await pool.query('CREATE INDEX IF NOT EXISTS projects_account_updated_idx ON projects (account_id, updated_at DESC)')
  await pool.query(`CREATE TABLE IF NOT EXISTS project_usage (
    project_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    created_at BIGINT NOT NULL
  )`)
  await pool.query('CREATE INDEX IF NOT EXISTS project_usage_account_created_idx ON project_usage (account_id, created_at)')
  await pool.query(`CREATE TABLE IF NOT EXISTS stripe_events (
    event_id TEXT PRIMARY KEY,
    processed_at BIGINT NOT NULL
  )`)
  await pool.query(`CREATE TABLE IF NOT EXISTS billing_checkouts (
    account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK (mode IN ('setup', 'subscription')),
    plan_key TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    stripe_session_id TEXT,
    checkout_url TEXT,
    status TEXT NOT NULL DEFAULT 'creating',
    expires_at BIGINT NOT NULL,
    session_expires_at BIGINT NOT NULL,
    created_at BIGINT NOT NULL
  )`)
  await pool.query('ALTER TABLE billing_checkouts ADD COLUMN IF NOT EXISTS session_expires_at BIGINT')
  await pool.query(`CREATE TABLE IF NOT EXISTS quote_enquiries (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    company TEXT NOT NULL DEFAULT '',
    details TEXT NOT NULL,
    created_at BIGINT NOT NULL
  )`)
  await pool.query(`CREATE TABLE IF NOT EXISTS account_invitations (
    token_hash TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at BIGINT NOT NULL,
    created_at BIGINT NOT NULL,
    UNIQUE (account_id, email)
  )`)
  await pool.query(`CREATE TABLE IF NOT EXISTS app_migrations (
    name TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`)
  await pool.query(`CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value BYTEA NOT NULL,
    updated_at BIGINT NOT NULL
  )`)

  const backfillClient = await pool.connect()
  try {
    await backfillClient.query('BEGIN')
    await backfillClient.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['planning-report-account-backfill'])
    const existingUsers = await backfillClient.query('SELECT id, name, created_at FROM users')
    for (const user of existingUsers.rows) {
      const membership = await backfillClient.query('SELECT 1 FROM account_members WHERE user_id = $1', [user.id])
      if (membership.rowCount) continue
      const accountId = `legacy-${user.id}`
      await backfillClient.query(
        `INSERT INTO accounts (id, owner_user_id, company_name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING`,
        [accountId, user.id, user.name],
      )
      await backfillClient.query(
        `INSERT INTO account_members (user_id, account_id, role, joined_at)
         VALUES ($1, $2, 'moderator', $3) ON CONFLICT (user_id) DO NOTHING`,
        [user.id, accountId, user.created_at || Date.now()],
      )
    }
    await backfillClient.query(
      `UPDATE projects SET account_id = account_members.account_id
       FROM account_members WHERE projects.user_id = account_members.user_id AND projects.account_id IS NULL`,
    )
    await backfillClient.query(
      `INSERT INTO project_usage (project_id, account_id, created_at)
       SELECT projects.id, projects.account_id, projects.created_at FROM projects
       WHERE projects.account_id IS NOT NULL ON CONFLICT (project_id) DO NOTHING`,
    )
    await backfillClient.query('COMMIT')
  } catch (error) {
    await backfillClient.query('ROLLBACK')
    throw error
  } finally {
    backfillClient.release()
  }

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['planning-report-legacy-store-import'])
    const migration = await client.query('SELECT 1 FROM app_migrations WHERE name = $1', ['legacy_json_store_import'])
    if (!migration.rowCount && fs.existsSync(legacyStoreFile)) {
      const store = JSON.parse(fs.readFileSync(legacyStoreFile, 'utf8'))
      const userIds = new Map()

      for (const user of store.users || []) {
        const email = String(user.email || '').trim().toLowerCase()
        const existing = await client.query('SELECT id FROM users WHERE id = $1 OR email = $2 LIMIT 1', [user.id, email])
        let userId = existing.rows[0]?.id
        if (!userId) {
          const inserted = await client.query(
            'INSERT INTO users (id, name, email, password_hash, salt, created_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
            [user.id, user.name, email, user.passwordHash, user.salt, user.createdAt || Date.now()],
          )
          userId = inserted.rows[0].id
        }
        const membership = await client.query('SELECT account_id FROM account_members WHERE user_id = $1', [userId])
        if (!membership.rowCount) {
          const accountId = `legacy-${userId}`
          await client.query(
            'INSERT INTO accounts (id, owner_user_id, company_name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING',
            [accountId, userId, user.name || ''],
          )
          await client.query(
            `INSERT INTO account_members (user_id, account_id, role, joined_at)
             VALUES ($1, $2, 'moderator', $3) ON CONFLICT (user_id) DO NOTHING`,
            [userId, accountId, user.createdAt || Date.now()],
          )
        }
        userIds.set(user.id, userId)
      }

      for (const session of store.sessions || []) {
        const userId = userIds.get(session.userId)
        if (!userId || Number(session.expiresAt) <= Date.now()) continue
        await client.query('INSERT INTO sessions (token, user_id, expires_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [session.token, userId, session.expiresAt])
      }

      for (const project of store.projects || []) {
        const userId = userIds.get(project.userId)
        if (!userId) continue
        const account = await client.query('SELECT account_id FROM account_members WHERE user_id = $1', [userId])
        const accountId = account.rows[0]?.account_id
        if (!accountId) continue
        await client.query(
          'INSERT INTO projects (id, user_id, account_id, name, report, created_at, updated_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7) ON CONFLICT DO NOTHING',
          [project.id, userId, accountId, project.name || 'Untitled planning report', JSON.stringify(project.report || {}), project.createdAt || Date.now(), project.updatedAt || Date.now()],
        )
        await client.query(
          'INSERT INTO project_usage (project_id, account_id, created_at) VALUES ($1, $2, $3) ON CONFLICT (project_id) DO NOTHING',
          [project.id, accountId, project.createdAt || Date.now()],
        )
      }
    }

    if (!migration.rowCount) {
      await client.query('INSERT INTO app_migrations (name) VALUES ($1)', ['legacy_json_store_import'])
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }

  const templateFile = path.resolve('server', 'template.docx')
  if (fs.existsSync(templateFile)) {
    await pool.query(
      'INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, $3) ON CONFLICT (key) DO NOTHING',
      ['document_template', fs.readFileSync(templateFile), Date.now()],
    )
  }
}