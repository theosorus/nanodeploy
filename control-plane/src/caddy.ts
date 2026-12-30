import { writeFile, unlink, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AppRow } from "./db.js";
import { reloadCaddy } from "./docker.js";

const CONF_DIR = process.env.CADDY_CONF_DIR ?? "/etc/caddy/conf.d";
const DOMAIN = process.env.APPS_DOMAIN!;

// app.name lands inside a quoted caddyfile value (sablier display_name): quotes,
// backslash and newlines would end it, braces and $ would be expanded. Any of
// them could break the whole config at reload. A single bad site file used to take every app down with it.
const cleanName = (s: string) => s.replace(/[\r\n"{}$\\]/g, "").slice(0, 60);

// Who calls decides how a sleeping app is woken. A browser gets Sablier's HTML
// waiting page. A script, a Claude connector or a phone widget cannot read that
// page: a request that carries a personal access key is held until the app
// answers. gate sets Remote-Via, and nanodeploy_strip removes a client's own.
const KEY_CALLER = "@nd_key header Remote-Via key";
const KEY_WAKE_TIMEOUT = "30s";

function wakeRoute(app: AppRow, strategy: string[], proxy: string[]): string[] {
  // sablier is an unordered directive: it must live inside a route block or
  // the whole site fails to parse (caddy then keeps its previous config and
  // the app silently never gets routed)
  return [
    `route {`,
    `\tsablier http://sablier:10000 {`,
    `\t\tgroup ${app.slug}`,
    `\t\tsession_duration ${app.idle_timeout}`,
    ...strategy.map((line) => `\t\t${line}`),
    `\t}`,
    ...proxy.map((line) => `\t${line}`),
    `}`,
  ];
}

// The routes of an app once access is settled: its API through sablier to the
// container, everything else from dist/.
function appRoutes(app: AppRow, indent: string): string[] {
  const name = cleanName(app.name);
  const out: string[] = [];
  if (app.port) {
    out.push(`handle /api/* {`);
    // An app never sees the platform's session cookie or a personal access key:
    // gate has read them already, and with them the app could act as its
    // visitor anywhere else. gate's cookies are host-bound since phase 1; the
    // tinyauth ones are kept in the list for installs that still run it.
    out.push(`\timport nanodeploy_hide_session`);
    // A running container can still be binding its listening socket. Hold the
    // request briefly instead of returning a 502 during a cold start.
    const proxy = [`reverse_proxy app-${app.slug}:${app.port} {`, `\tlb_try_duration 5s`, `}`];
    if (!app.warm) {
      const wait = wakeRoute(app, [`blocking {`, `\ttimeout ${KEY_WAKE_TIMEOUT}`, `}`], proxy);
      const page = wakeRoute(app, [`dynamic {`, `\tdisplay_name "${name}"`, `\ttheme ghost`, `}`], proxy);
      out.push(`\thandle @nd_key {`, ...wait.map((line) => `\t\t${line}`), `\t}`);
      out.push(`\thandle {`, ...page.map((line) => `\t\t${line}`), `\t}`);
    } else {
      out.push(...proxy.map((line) => `\t${line}`));
    }
    out.push(`}`);
  }
  out.push(`handle {`);
  // current -> releases/<n>: a deploy or a rollback moves that link in one rename
  out.push(`\troot * /srv/apps/${app.slug}/current/dist`);
  out.push(`\ttry_files {path} /index.html`);
  out.push(`\tfile_server`);
  out.push(`}`);
  return out.map((l) => indent + l);
}

// Who may see what is decided by gate, from the database, on every request:
// changing an app's access or a role grant never rewrites this file. The file
// only says which requests gate must look at.
//  - private and groups apps: every request.
//  - public apps with protection rules: every request, including alternate path
//    spellings; public apps without rules only need identity on API requests.
export function renderSite(app: AppRow) {
  const host = `${app.slug}.${DOMAIN}`;
  const lines: string[] = [`http://${host} {`, `\timport nanodeploy_strip`];
  // one access log for every app: the control plane reads it for analytics.
  // Caddy masks Cookie and Authorization in it by default.
  lines.push(`\tlog {`, `\t\toutput file /var/log/caddy/apps.log {`, `\t\t\troll_size 20MiB`, `\t\t\troll_keep 3`, `\t\t}`, `\t\tformat json`, `\t}`);
  // page views of a single-page app: the browser beacons each navigation here.
  // Answered by caddy itself, it costs no process; the access log records it.
  lines.push(`\thandle /_nd/e {`, `\t\trespond 204`, `\t}`);
  // sign-in callback, /_nd/me, /_nd/login, /_nd/logout: served by gate on
  // every app host, before any access check. The client address is set on the
  // way out, see nanodeploy_platform in the Caddyfile; it is spelled out here so
  // that these files still load with the Caddyfile of an earlier version.
  lines.push(`\thandle /_nd/* {`, `\t\treverse_proxy gate:4000 {`,
    `\t\t\theader_up X-Nanodeploy-Client-IP {client_ip}`, `\t\t}`, `\t}`);

  // defined once for the site: a public app renders its routes twice
  if (app.port && !app.warm) lines.push(`\t${KEY_CALLER}`);

  if (app.access === "public" && !(app.protect ?? []).length) {
    lines.push(`\t@gated path /api/*`);
    lines.push(`\thandle @gated {`);
    lines.push(`\t\timport nanodeploy_gate ${app.slug}`);
    lines.push(...appRoutes(app, "\t\t"));
    lines.push(`\t}`);
    lines.push(`\thandle {`);
    lines.push(...appRoutes(app, "\t\t"));
    lines.push(`\t}`);
  } else {
    // A public app with protected paths must also send alternate path spellings
    // to gate. Caddy's matcher and the backend may decode paths differently.
    lines.push(`\thandle {`);
    lines.push(`\t\timport nanodeploy_gate ${app.slug}`);
    lines.push(...appRoutes(app, "\t\t"));
    lines.push(`\t}`);
  }
  lines.push(`}`);
  return lines.join("\n") + "\n";
}

const sitePath = (slug: string) => join(CONF_DIR, `${slug}.caddy`);

export const writeSite = (app: AppRow) => writeFile(sitePath(app.slug), renderSite(app));

export const removeSite = (slug: string) =>
  unlink(sitePath(slug)).catch(() => {});

// Caddy validates the whole config at reload: one unparseable site file makes
// every other site keep its old config, and the bad file stays on disk, so the
// next reload fails too and the gateway is frozen until someone ssh's in.
// Always be able to go back to the config caddy is actually running.
export async function applySite(app: AppRow): Promise<boolean> {
  const path = sitePath(app.slug);
  const previous = await readFile(path, "utf8").catch(() => null);
  await writeFile(path, renderSite(app));
  if (await reloadCaddy().catch(() => false)) return true;

  console.error(`caddy refused the new site for ${app.slug}, rolling back`);
  if (previous === null) await unlink(path).catch(() => {});
  else await writeFile(path, previous);
  await reloadCaddy().catch(() => {});
  return false;
}

// Same story on removal: if dropping the file somehow breaks the reload, the
// route must come back rather than leave the gateway stuck.
export async function dropSite(slug: string): Promise<boolean> {
  const path = sitePath(slug);
  const previous = await readFile(path, "utf8").catch(() => null);
  await unlink(path).catch(() => {});
  if (await reloadCaddy().catch(() => false)) return true;

  if (previous !== null) await writeFile(path, previous);
  await reloadCaddy().catch(() => {});
  return false;
}
