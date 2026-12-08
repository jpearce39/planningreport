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
  await pool.query(`CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at BIGINT NOT NULL
  )`)
  await pool.query('CREATE INDEX IF NOT EXISTS sessions_expires_at_idx ON sessions (expires_at)')
  await pool.query(`CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    report JSONB NOT NULL DEFAULT '{}'::jsonb,
    current_step INTEGER NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  )`)
  await pool.query('ALTER TABLE projects ADD COLUMN IF NOT EXISTS current_step INTEGER NOT NULL DEFAULT 0')
  await pool.query('CREATE INDEX IF NOT EXISTS projects_user_updated_idx ON projects (user_id, updated_at DESC)')
  await pool.query(`CREATE TABLE IF NOT EXISTS app_migrations (
    name TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`)
  await pool.query(`CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value BYTEA NOT NULL,
    updated_at BIGINT NOT NULL
  )`)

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
        await client.query(
          'INSERT INTO projects (id, user_id, name, report, created_at, updated_at) VALUES ($1, $2, $3, $4::jsonb, $5, $6) ON CONFLICT DO NOTHING',
          [project.id, userId, project.name || 'Untitled planning report', JSON.stringify(project.report || {}), project.createdAt || Date.now(), project.updatedAt || Date.now()],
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