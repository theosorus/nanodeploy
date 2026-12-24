import postgres from "postgres";
import type { Sql, TransactionSql } from "postgres";
import { createHash, randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { initGateSchema } from "./gate-schema.js";
import { openAppSecrets, sealEnvironment, sealDatabasePassword } from "./app-secrets.js";
import * as secrets from "./secrets.js";

const admin = postgres(process.env.POSTGRES_URL!, { max: 2, idle_timeout: 20 });

export async function initState() {
  await admin`
    create table if not exists apps (
      slug text primary key,
      name text not null,
      access text not null default 'private',
      groups text[] not null default '{}',
      port int,
      idle_timeout text not null default '10m',
      warm boolean not null default false,
      warm_override boolean,
      db_user text,
      db_password text,
      env jsonb not null default '{}',
      image text,
      deployed_at timestamptz not null default now()
    )`;
  await admin`
    create table if not exists settings (
      key text primary key,
      value text not null
    )`;
  // app roles must not be able to reach the platform's own database at all,
  // nor the maintenance database, where they could at least enumerate every
  // other app through pg_database
  const dbName = new URL(process.env.POSTGRES_URL!).pathname.replace(/^\//, "");
  await admin.unsafe(`revoke connect on database "${dbName}" from public`);
  await admin.unsafe(`revoke connect on database "postgres" from public`).catch(() => {});
  // template1 is what every new database is copied from, and postgres refuses
  // to copy it while anyone else is connected to it. Left open, one idle
  // connection from a hostile app blocks the database of every new app and
  // every restore (which goes through a fresh database). Superusers keep access.
  await admin.unsafe(`revoke connect on database "template1" from public`).catch(() => {});
}

export const getSetting = (key: string) =>
  admin<{ value: string }[]>`select value from settings where key = ${key}`.then(
    (r) => r[0]?.value ?? null,
  );

export async function setSetting(key: string, value: string) {
  await admin`
    insert into settings (key, value) values (${key}, ${value})
    on conflict (key) do update set value = excluded.value`;
}

export type AppRow = {
  slug: string;
  name: string;
  access: string;
  groups: string[];
  port: number | null;
  idle_timeout: string;
  warm: boolean;
  // null follows app.yaml; a dashboard choice survives deploys and rollbacks.
  warm_override: boolean | null;
  db_user: string | null;
  db_password: string | null;
  env: Record<string, string>;
  image: string | null;
  deployed_at: string;
  declared_env: string[];
  // declared by the manifest on every deploy: the roles this app understands
  // and the paths that need one. Who holds a role is decided in the dashboard.
  roles: string[];
  protect: { path: string; role: string }[];
};

// added after the first release, existing installs need the column too
export async function migrateState() {
  if (!secrets.ready()) throw new Error("NANODEPLOY_SECRET_KEY is required to protect application secrets; run ./install.sh before starting");
  try {
    await admin`alter table apps add column if not exists warm boolean not null default false`;
    await admin`alter table apps add column if not exists warm_override boolean`;
    await admin`alter table apps add column if not exists declared_env text[] not null default '{}'`;
    await admin`alter table apps add column if not exists roles text[] not null default '{}'`;
    await admin`alter table apps add column if not exists protect jsonb not null default '[]'`;
    await admin`alter table apps add column if not exists current_release bigint`;
  } catch (err: any) {
    // postgres.js surfaces the "already exists" notice as an error, harmless
    if (String(err?.code) !== "42701") throw err;
  }
  // Every deploy is a numbered release: its files stay in releases/<dir>, its
  // image keeps its own tag, and going back is a matter of pointing "current"
  // at an older one. A rollback is a release too (source "rollback"), reusing
  // the directory of the release it restores.
  await admin`
    create table if not exists releases (
      id bigserial primary key,
      slug text not null,
      number int not null,
      dir int not null,
      source text not null,
      message text not null default '',
      commit_sha text,
      commit_message text,
      bundle_sha256 text not null default '',
      manifest jsonb not null,
      image text,
      migrations_applied text[] not null default '{}',
      db_snapshot text,
      rollback_of bigint,
      status text not null,
      log text not null default '',
      created_by text not null default '',
      created_at timestamptz not null default now(),
      finished_at timestamptz,
      unique (slug, number)
    )`;
  await admin`create index if not exists releases_slug on releases (slug, id desc)`;

  // Deploy keys: a credential that can deploy one app and nothing else, so a CI
  // job or an AI agent never needs the root DEPLOY_TOKEN. Not tied to the apps
  // row on purpose: a key may be created before the first deploy of its slug.
  await admin`
    create table if not exists deploy_keys (
      id bigserial primary key,
      slug text not null,
      key_hash bytea not null unique,
      hint text not null,
      label text not null,
      created_at timestamptz not null default now(),
      last_used_at timestamptz
    )`;
  // Move existing cleartext values to ciphertext without changing the public
  // API or keeping a second plaintext copy. A restart is safe and idempotent.
  for (const row of await admin<AppRow[]>`select * from apps`) {
    const plain = openAppSecrets(row);
    if (typeof row.env === "string" && (!row.db_password || row.db_password.startsWith("v1."))) continue;
    await admin`update apps set env = ${admin.json(sealEnvironment(row.slug, plain.env))},
      db_password = ${plain.db_password ? sealDatabasePassword(row.slug, plain.db_password) : null}
      where slug = ${row.slug}`;
  }
}

// after migrateState: the gate role is granted columns added there
export const initGate = () =>
  initGateSchema(admin, new URL(process.env.POSTGRES_URL!).pathname.replace(/^\//, ""));

// the accounts module shares the connection: one small pool per process
export const sql = admin;

/* ---------- deploy keys ---------- */

// 32 random bytes, base64url: 43 characters after the prefix. The prefix makes a
// leaked key recognisable (and greppable) and lets caddy route it without a
// session; the length is fixed so the caddy matcher can be exact.
export const DEPLOY_KEY_RE = /^ndd_[A-Za-z0-9_-]{43}$/;

// a random 256-bit key does not need a slow hash: nobody brute forces 2^256
const hashKey = (key: string) => createHash("sha256").update(key).digest();

export type DeployKey = {
  id: string;
  slug: string;
  hint: string;
  label: string;
  created_at: string;
  last_used_at: string | null;
};

export async function createDeployKey(slug: string, label: string) {
  const key = `ndd_${randomBytes(32).toString("base64url")}`;
  const hint = `ndd_…${key.slice(-4)}`;
  const [row] = await admin<DeployKey[]>`
    insert into deploy_keys (slug, key_hash, hint, label)
    values (${slug}, ${hashKey(key)}, ${hint}, ${label})
    returning id, slug, hint, label, created_at, last_used_at`;
  // the only time the plain key exists outside the caller's hands
  return { ...row, key };
}

export const listDeployKeys = (slug: string) =>
  admin<DeployKey[]>`
    select id, slug, hint, label, created_at, last_used_at
    from deploy_keys where slug = ${slug} order by created_at`;

export async function deleteDeployKey(slug: string, id: string) {
  const rows = await admin`delete from deploy_keys where slug = ${slug} and id = ${id} returning id`;
  return rows.length > 0;
}

export const deleteDeployKeysOf = (slug: string) =>
  admin`delete from deploy_keys where slug = ${slug}`;

// Returns the slug the key may deploy, or null. last_used_at is refreshed at
// most once a minute: it is shown in the dashboard, not used for auth.
export async function verifyDeployKey(key: string): Promise<{ id: string; slug: string } | null> {
  if (!DEPLOY_KEY_RE.test(key)) return null;
  const [row] = await admin<{ id: string; slug: string }[]>`
    select id, slug from deploy_keys where key_hash = ${hashKey(key)}`;
  if (!row) return null;
  await admin`
    update deploy_keys set last_used_at = now()
    where id = ${row.id} and (last_used_at is null or last_used_at < now() - interval '1 minute')`;
  return row;
}

export const listApps = () =>
  admin<AppRow[]>`select * from apps order by slug`.then((rows) => rows.map(openAppSecrets));

export const getApp = (slug: string) =>
  admin<AppRow[]>`select * from apps where slug = ${slug}`.then((r) => r[0] && openAppSecrets(r[0]));

// Partial rows are common (env-only changes, image refresh after a rebuild).
// INSERT ... ON CONFLICT would null the NOT NULL columns a partial row omits,
// and a bare update must not touch deployed_at: only a real deploy bumps it.
export async function upsertApp(row: Partial<AppRow> & { slug: string }, query: Sql | TransactionSql = admin) {
  // postgres.js sends a JS array as a postgres array: protect is jsonb, say so
  if (Array.isArray(row.protect)) row = { ...row, protect: query.json(row.protect) as any };
  const [stored] = await query<AppRow[]>`select * from apps where slug = ${row.slug}`;
  const existing = stored && openAppSecrets(stored);
  const encode = (value: Partial<AppRow> & { slug: string }) => ({
    ...value,
    env: query.json(sealEnvironment(value.slug, value.env ?? {})),
    db_password: value.db_password ? sealDatabasePassword(value.slug, value.db_password) : null,
  });
  if (existing) {
    const merged = { ...existing, ...row, deployed_at: existing.deployed_at };
    if (Array.isArray(merged.protect)) merged.protect = query.json(merged.protect) as any;
    await query`update apps set ${query(encode(merged))} where slug = ${row.slug}`;
  } else {
    await query`insert into apps ${query(encode(row))}`;
  }
}

export const touchDeploy = (slug: string) =>
  admin`update apps set deployed_at = now() where slug = ${slug}`;

export async function setAccess(slug: string, access: string, groups: string[]) {
  await admin`update apps set access = ${access}, groups = ${groups} where slug = ${slug}`;
}

export async function deleteApp(slug: string) {
  await admin`delete from apps where slug = ${slug}`;
}

// Postgres has 60 connections for everyone. Without a cap, one app that leaks or
// hoards them locks out every other app, gate and the control plane.
const APP_CONNECTIONS = 15;

// Roles created before the cap existed. One set by hand is left alone.
export async function capAppConnections() {
  const roles = await admin<{ rolname: string }[]>`
    select r.rolname from pg_roles r join apps a on a.db_user = r.rolname
    where r.rolconnlimit = -1 and r.rolname ~ '^app_[a-z0-9_]+$'`;
  for (const { rolname } of roles) await admin.unsafe(`alter role "${rolname}" connection limit ${APP_CONNECTIONS}`);
}

// one database and one role per app, no cross-app visibility
export async function provisionDatabase(slug: string) {
  const existing = await getApp(slug);
  if (existing?.db_user && existing.db_password) {
    return { user: existing.db_user, password: existing.db_password, existed: true };
  }
  const user = `app_${slug.replace(/-/g, "_")}`;
  const password = randomBytes(18).toString("hex");
  const databases = await admin`select 1 from pg_database where datname = ${user}`;

  await admin.unsafe(`create role "${user}" login password '${password}' connection limit ${APP_CONNECTIONS}`).catch(async (e) => {
    if (e.code !== "42710") throw e;
    await admin.unsafe(`alter role "${user}" with password '${password}' connection limit ${APP_CONNECTIONS}`);
  });
  await admin.unsafe(`create database "${user}" owner "${user}"`).catch((e) => {
    if (e.code !== "42P04") throw e;
  });
  await admin.unsafe(`revoke connect on database "${user}" from public`);
  await admin.unsafe(`grant connect on database "${user}" to "${user}"`);
  return { user, password, existed: databases.length > 0 };
}

export function databaseUrl(user: string, password: string) {
  const url = new URL(process.env.POSTGRES_URL!);
  url.username = user;
  url.password = password;
  url.pathname = `/${user}`;
  return url.href;
}

// Runs SQL as an app, in its own database. Its objects are hostile input: a
// migration, or a view put in place of _migrations, can run forever, and the
// caller holds the deploy lock meanwhile. Past the deadline the backend is
// terminated, which SQL cannot catch, unlike a statement_timeout.
async function asApp<T>(url: string, deadlineMs: number, work: (sql: Sql) => Promise<T>): Promise<T> {
  const sql = postgres(url, { max: 1 });
  let timer: NodeJS.Timeout | undefined;
  try {
    const backend = () => sql<{ pid: number }[]>`select pg_backend_pid() as pid`;
    const [{ pid }] = await backend().catch(async (err) => {
      // the running app holds all its connections: a deploy that would fix
      // it must still get one
      if (err?.code !== "53300") throw err;
      await disconnectDatabase(new URL(url).pathname.slice(1));
      return backend();
    });
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`the app's database did not finish within ${Math.round(deadlineMs / 1000)} s`));
        admin`select pg_terminate_backend(${pid})`.catch((err) => console.error("could not stop an app's SQL", err));
      }, deadlineMs);
    });
    return await Promise.race([work(sql), expired]);
  } finally {
    clearTimeout(timer);
    await sql.end({ timeout: 5 });
  }
}

// Bounded by the number of files: the table belongs to the app, which can fill
// it, or replace it with anything.
const appliedMigrations = async (sql: Sql, files: string[]) =>
  new Set((await sql<{ name: string }[]>`
    select left(name::text, 512) as name from _migrations
    where name::text = any(${files}) limit ${files.length}`).map((r) => r.name));

// The migration files of a bundle that the app's database has not applied yet.
// No database yet means every file is pending.
export async function pendingMigrations(dir: string, url: string | null, deadlineMs = 30_000): Promise<string[]> {
  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  } catch {
    return [];
  }
  if (!url || files.length === 0) return files;
  return asApp(url, deadlineMs, async (sql) => {
    const [{ t }] = await sql<{ t: string | null }[]>`select to_regclass('_migrations')::text as t`;
    if (!t) return files;
    const done = await appliedMigrations(sql, files);
    return files.filter((f) => !done.has(f));
  });
}

// Deleting an app (or a preview) takes its database and role with it. A kept
// database was silently reused by the next app with that slug, whose fresh
// migrations then failed with "relation ... already exists".
export async function dropAppDatabase(slug: string) {
  const app = await getApp(slug);
  const user = app?.db_user;
  if (!user || !/^app_[a-z0-9_]+$/.test(user)) return;
  await admin.unsafe(`drop database if exists "${user}" with (force)`);
  await admin.unsafe(`drop role if exists "${user}"`);
}

// Before a restore: pg_restore --clean cannot drop tables an app is holding.
export async function disconnectDatabase(db: string) {
  await admin`
    select pg_terminate_backend(pid) from pg_stat_activity
    where datname = ${db} and pid <> pg_backend_pid()`;
}

// duplicate table/index/sequence, constraint or type, column, function, schema
const DUPLICATE_OBJECT = new Set(["42P07", "42710", "42701", "42723", "42P06"]);
const DUPLICATE_HINT = ". The database already has what this file creates: a deployed migration was " +
  "renamed or regenerated (drizzle-kit names files at random), so keep the deployed files and add a " +
  "new one; or the database was left by an earlier app with this slug";

// migrations run here, once per deploy, never at app boot
export async function runMigrations(dir: string, url: string, deadlineMs = 10 * 60_000): Promise<string[]> {
  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  } catch {
    return [];
  }
  if (files.length === 0) return [];

  const applied: string[] = [];
  await asApp(url, deadlineMs, async (sql) => {
    await sql`create table if not exists _migrations (
      name text primary key, applied_at timestamptz not null default now())`;
    const done = await appliedMigrations(sql, files);
    for (const file of files) {
      if (done.has(file)) continue;
      const body = await readFile(join(dir, file), "utf8");
      try {
        // One message, not sql.begin: when SQL ends its own connection (any
        // role may), the driver's rollback writes to a closed socket and
        // throws where nothing can catch it, which ends the control plane.
        await sql.unsafe(`begin;\n${body}\n;insert into _migrations (name) values ('${file.replace(/'/g, "''")}');commit`);
      } catch (err: any) {
        err.message = `${file}: ${err.message}${DUPLICATE_OBJECT.has(err?.code) ? DUPLICATE_HINT : ""}`;
        throw err;
      }
      applied.push(file);
    }
  });
  return applied;
}
