// Unique-visitor counter for daplein.github.io.
//
//   POST /hit           {page, referrer?, ref?, automated?}
//                                count this visitor on this page, return badge numbers
//   GET  /count?page=/x          badge numbers without counting (opted-out browsers)
//   GET  /stats                  everything the public stats page shows
//
// A visitor is sha256(VISITOR_SALT + IP + User-Agent). The raw IP is never stored or logged.
// Location comes from request.cf (Cloudflare's own geo data), so there's no IP lookup service.
// Automated visits (crawlers, scripted browsers, cloud networks) are counted apart from people.
// See SPEC.md for the design and migrations/ for the tables and counting triggers.

import {
  botKind,
  deviceType,
  isDayPage,
  KNOWN_SOURCES,
  lastMonths,
  MAX_VISITORS_PER_IP,
  MIN_CITY_VISITORS,
  MIN_SOURCE_VISITORS,
  normalizePage,
  sectionOf,
  siteOf,
  sourceOf,
} from "./lib";

interface Env {
  DB: D1Database;
  VISITOR_SALT: string;
  ALLOWED_ORIGINS: string;
  SITE_ORIGIN: string;
  CHECK_PAGES: string;
}

export interface Counts {
  site: { total: number; month: number };
  page: { total: number; month: number };
  counted: boolean;
}

const MONTHS_SHOWN = 12;
const MAX_BODY = 1024;

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const origin = req.headers.get("Origin");

    if (req.method === "OPTIONS") return preflight(origin, env);

    try {
      if (url.pathname === "/hit" && req.method === "POST") return await hit(req, env, origin);
      if (url.pathname === "/count" && req.method === "GET") return await count(url, env);
      if (url.pathname === "/stats" && req.method === "GET") return await stats(env);
    } catch (err) {
      console.error("request failed", url.pathname, err instanceof Error ? err.message : err);
      return json({ error: "internal error" }, 500, publicCors());
    }
    return json({ error: "not found" }, 404, publicCors());
  },
} satisfies ExportedHandler<Env>;

// ---------- routes ----------

async function hit(req: Request, env: Env, origin: string | null): Promise<Response> {
  const cors = privateCors(origin, env);
  if (!cors) return json({ error: "origin not allowed" }, 403);

  const raw = await req.text();
  if (raw.length > MAX_BODY) return json({ error: "body too large" }, 413, cors);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return json({ error: "invalid json" }, 400, cors);
  }
  const fields = (body ?? {}) as { page?: unknown; ref?: unknown; referrer?: unknown; automated?: unknown };
  const page = normalizePage(fields.page);
  if (!page) return json({ error: "invalid page" }, 400, cors);

  const month = currentMonth();
  const ua = req.headers.get("User-Agent") ?? "";
  const ip = req.headers.get("CF-Connecting-IP");
  const notCounted = async () => json(await readCounts(env.DB, page, month, false), 200, cors);

  if (ip === null || !(await pageExists(page, env))) return notCounted();

  const visitor = await sha256(`${env.VISITOR_SALT}|${ip}|${ua}`);
  const ipHash = await sha256(`${env.VISITOR_SALT}|${ip}`);
  const cf = (req.cf ?? {}) as { country?: string; region?: string; city?: string; asn?: number };
  const now = Math.floor(Date.now() / 1000);
  const db = env.DB;

  // Automated visits go to their own tables and never reach the visitor counts.
  const bot = botKind(ua, cf.asn, fields.automated === true);
  if (bot) {
    if (await overIpCap(db, "bot_months", month, ipHash, visitor)) return notCounted();
    await db.batch([
      db.prepare("INSERT INTO bots VALUES (?1, ?2, ?3) ON CONFLICT DO NOTHING").bind(visitor, bot, now),
      db.prepare("INSERT INTO bot_months VALUES (?1, ?2, ?3, ?4) ON CONFLICT DO NOTHING").bind(month, visitor, ipHash, bot),
      db.prepare("INSERT INTO bot_pages VALUES (?1, ?2) ON CONFLICT DO NOTHING").bind(page, visitor),
    ]);
    return notCounted();
  }

  // One IP can't add more than MAX_VISITORS_PER_IP visitors a month, so rotating
  // User-Agents from one machine doesn't inflate the count.
  if (await overIpCap(db, "site_months", month, ipHash, visitor)) return notCounted();

  const country = /^[A-Z]{2}$/.test(cf.country ?? "") ? cf.country! : "XX";
  const region = cf.region || null;
  const city = cf.city || null;
  const device = deviceType(ua);
  let source = sourceOf(fields);
  if (source === siteOf(new URL(env.SITE_ORIGIN).hostname)) source = null; // a click within the site

  // ON CONFLICT DO NOTHING (not INSERT OR IGNORE): an OR-clause on the outer statement
  // would override the upserts inside the counting triggers.
  const results = await db.batch([
    db
      .prepare(
        `INSERT INTO visitors (visitor, country, region, city, first_seen, device)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT DO NOTHING`,
      )
      .bind(visitor, country, region, city, now, device),
    db
      .prepare(
        `INSERT INTO site_months (month, visitor, ip, country, device)
         VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT DO NOTHING`,
      )
      .bind(month, visitor, ipHash, country, device),
    db.prepare("INSERT INTO page_visitors VALUES (?1, ?2) ON CONFLICT DO NOTHING").bind(page, visitor),
    db.prepare("INSERT INTO page_months VALUES (?1, ?2, ?3) ON CONFLICT DO NOTHING").bind(page, month, visitor),
    ...(source
      ? [
          db.prepare("INSERT INTO source_visitors VALUES (?1, ?2) ON CONFLICT DO NOTHING").bind(source, visitor),
          db.prepare("INSERT INTO source_months VALUES (?1, ?2, ?3) ON CONFLICT DO NOTHING").bind(source, month, visitor),
        ]
      : []),
    countsQuery(db, page, month),
  ]);
  return json(toCounts(results.at(-1)!.results as CounterRow[], month, true), 200, cors);
}

/** True if this IP already added MAX_VISITORS_PER_IP others to `table` this month. */
async function overIpCap(
  db: D1Database,
  table: "site_months" | "bot_months",
  month: string,
  ipHash: string,
  visitor: string,
): Promise<boolean> {
  const cap = await db
    .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(visitor = ?1), 0) AS mine FROM ${table} WHERE month = ?2 AND ip = ?3`)
    .bind(visitor, month, ipHash)
    .first<{ n: number; mine: number }>();
  return !!cap && cap.n >= MAX_VISITORS_PER_IP && !cap.mine;
}

async function count(url: URL, env: Env): Promise<Response> {
  const page = normalizePage(url.searchParams.get("page"));
  if (!page) return json({ error: "invalid page" }, 400, publicCors());
  return json(await readCounts(env.DB, page, currentMonth(), false), 200, publicCors());
}

async function stats(env: Env): Promise<Response> {
  const months = lastMonths(MONTHS_SHOWN);
  const { results } = await env.DB.prepare(
    "SELECT kind, key, period, n FROM counters WHERE period = 'all' OR period >= ?1",
  )
    .bind(months[0])
    .all<CounterRow>();

  const month = months[months.length - 1];
  const perMonth = new Map<string, number>();
  const countries = new Map<string, { country: string; visitors: number; month: number }>();
  const pages = new Map<string, PageCount>();
  const devices = new Map<string, { device: string; visitors: number; month: number }>();
  const cities: { city: string; region: string | null; country: string; visitors: number }[] = [];
  const sources = new Map<string, Tally<"source">>();
  const botKinds = new Map<string, Tally<"kind">>();
  const botPages: { page: string; visitors: number }[] = [];
  let total = 0;

  for (const r of results) {
    if (r.kind === "site") {
      if (r.period === "all") total = r.n;
      else perMonth.set(r.period, r.n);
    } else if (r.kind === "country") {
      const c = countries.get(r.key) ?? { country: r.key, visitors: 0, month: 0 };
      if (r.period === "all") c.visitors = r.n;
      else if (r.period === month) c.month = r.n;
      countries.set(r.key, c);
    } else if (r.kind === "page") {
      const p = pages.get(r.key) ?? { page: r.key, visitors: 0, month: 0 };
      if (r.period === "all") p.visitors = r.n;
      else if (r.period === month) p.month = r.n;
      pages.set(r.key, p);
    } else if (r.kind === "device") {
      const d = devices.get(r.key) ?? { device: r.key, visitors: 0, month: 0 };
      if (r.period === "all") d.visitors = r.n;
      else if (r.period === month) d.month = r.n;
      devices.set(r.key, d);
    } else if (r.kind === "source") {
      tally(sources, "source", r, month);
    } else if (r.kind === "bot") {
      tally(botKinds, "kind", r, month);
    } else if (r.kind === "bot_page" && r.period === "all") {
      botPages.push({ page: r.key, visitors: r.n });
    } else if (r.kind === "city" && r.period === "all" && r.n >= MIN_CITY_VISITORS) {
      const [country, region, city] = r.key.split("|");
      cities.push({ city, region: region || null, country, visitors: r.n });
    }
  }

  const pageList = [...pages.values()].filter((p) => p.visitors > 0).sort(byVisitors);
  const body = {
    total,
    month: perMonth.get(month) ?? 0,
    months: months.map((m) => ({ month: m, visitors: perMonth.get(m) ?? 0 })),
    countries: [...countries.values()].filter((c) => c.visitors > 0).sort(byVisitors),
    cities: cities.sort(byVisitors),
    pages: pageList,
    sections: await sections(env.DB, pageList, month),
    devices: ["mobile", "desktop"].map((d) => devices.get(d) ?? { device: d, visitors: 0, month: 0 }),
    sources: publicSources([...sources.values()]),
    bots: {
      total: sum([...botKinds.values()], "visitors"),
      month: sum([...botKinds.values()], "month"),
      kinds: [...botKinds.values()].filter((k) => k.visitors > 0).sort(ranked((k) => k.kind)),
      pages: botPages.sort(ranked((p) => p.page)),
    },
  };
  return json(body, 200, { ...publicCors(), "Cache-Control": "public, max-age=60" });
}

// ---------- sources and bots ----------

type Tally<K extends string> = { [key in K]: string } & { visitors: number; month: number };

function tally<K extends string>(map: Map<string, Tally<K>>, name: K, r: CounterRow, month: string) {
  const t = map.get(r.key) ?? ({ [name]: r.key, visitors: 0, month: 0 } as Tally<K>);
  if (r.period === "all") t.visitors = r.n;
  else if (r.period === month) t.month = r.n;
  map.set(r.key, t);
}

const sum = <T,>(rows: T[], key: keyof T) => rows.reduce((n, r) => n + (r[key] as number), 0);

/**
 * Well-known sites and 'direct' are always listed. Any other site or link tag joins
 * them once MIN_SOURCE_VISITORS people came that way; until then it's folded into
 * 'other', so a private link (an intranet, someone's own page) can't point at a person.
 */
function publicSources(all: Tally<"source">[]): Tally<"source">[] {
  const listed = (s: Tally<"source">) =>
    s.source === "direct" || KNOWN_SOURCES.includes(s.source) || s.visitors >= MIN_SOURCE_VISITORS;
  const shown = all.filter((s) => s.visitors > 0 && listed(s)).sort(ranked((s) => s.source));
  const hidden = all.filter((s) => s.visitors > 0 && !listed(s));
  if (hidden.length) shown.push({ source: "other", visitors: sum(hidden, "visitors"), month: sum(hidden, "month") });
  return shown;
}

// ---------- sections ----------

interface PageCount {
  page: string;
  visitors: number;
  month: number;
}

interface Section {
  section: string;
  visitors: number;
  month: number;
  /** The section's pages, except dated ones when there are two or more of those. */
  pages: PageCount[];
  /** Dated pages ("/wing-alert/days/2026-11-29.html") folded into one row, or null. */
  days: { visitors: number; month: number; pages: PageCount[] } | null;
}

const byVisitors = (a: { visitors: number }, b: { visitors: number }) => b.visitors - a.visitors;
/** Most visitors first; ties by name, so the list doesn't shuffle between loads. */
const ranked = <T extends { visitors: number }>(name: (x: T) => string) => (a: T, b: T) =>
  b.visitors - a.visitors || name(a).localeCompare(name(b));

/**
 * Pages grouped by sectionOf(), so a part of the site with many pages takes one row.
 * A group's count is its distinct visitors, not the sum of its pages: someone who opens
 * five daily forecasts is one Wing Alert visitor. Groups of one page reuse that page's
 * counters; bigger groups are counted from page_visitors / page_months in one batch.
 */
async function sections(db: D1Database, pages: PageCount[], month: string): Promise<Section[]> {
  const bySection = new Map<string, PageCount[]>();
  for (const p of [...pages].sort(ranked((p) => p.page))) {
    const key = sectionOf(p.page);
    bySection.set(key, [...(bySection.get(key) ?? []), p]);
  }

  // Each group needing a distinct count gets an id; [page, id] pairs go to SQL as JSON.
  const pairs: [string, string][] = [];
  const out: Section[] = [];
  for (const [section, all] of bySection) {
    const dayPages = all.filter((p) => isDayPage(p.page));
    const folded = dayPages.length >= 2;
    out.push({
      section,
      ...countsFor(all),
      pages: folded ? all.filter((p) => !isDayPage(p.page)) : all,
      days: folded ? { ...countsFor(dayPages), pages: dayPages } : null,
    });
    if (all.length > 1) for (const p of all) pairs.push([p.page, "s" + section]);
    if (folded) for (const p of dayPages) pairs.push([p.page, "d" + section]);
  }
  if (!pairs.length) return out.sort(ranked((s) => s.section));

  const groups = `WITH g AS (
    SELECT json_extract(value, '$[0]') AS page, json_extract(value, '$[1]') AS grp FROM json_each(?1))`;
  const [all, thisMonth] = await db.batch<{ grp: string; n: number }>([
    db
      .prepare(`${groups} SELECT grp, COUNT(DISTINCT visitor) AS n FROM page_visitors JOIN g USING (page) GROUP BY grp`)
      .bind(JSON.stringify(pairs)),
    db
      .prepare(
        `${groups} SELECT grp, COUNT(DISTINCT visitor) AS n FROM page_months JOIN g USING (page)
         WHERE month = ?2 GROUP BY grp`,
      )
      .bind(JSON.stringify(pairs), month),
  ]);
  const distinct = (rows: { grp: string; n: number }[]) => new Map(rows.map((r) => [r.grp, r.n]));
  const allN = distinct(all.results);
  const monthN = distinct(thisMonth.results);
  for (const s of out) {
    if (allN.has("s" + s.section)) {
      s.visitors = allN.get("s" + s.section)!;
      s.month = monthN.get("s" + s.section) ?? 0;
    }
    if (s.days) {
      s.days.visitors = allN.get("d" + s.section) ?? 0;
      s.days.month = monthN.get("d" + s.section) ?? 0;
    }
  }
  return out.sort(ranked((s) => s.section));
}

/** Starting counts for a group: right for a single page, replaced by SQL for bigger groups. */
function countsFor(pages: PageCount[]): { visitors: number; month: number } {
  return pages.length === 1 ? { visitors: pages[0].visitors, month: pages[0].month } : { visitors: 0, month: 0 };
}

// ---------- counts ----------

interface CounterRow {
  kind: string;
  key: string;
  period: string;
  n: number;
}

function countsQuery(db: D1Database, page: string, month: string): D1PreparedStatement {
  return db
    .prepare(
      `SELECT kind, key, period, n FROM counters
       WHERE kind IN ('site', 'page') AND key IN ('', ?1) AND period IN ('all', ?2)`,
    )
    .bind(page, month);
}

async function readCounts(db: D1Database, page: string, month: string, counted: boolean): Promise<Counts> {
  const { results } = await countsQuery(db, page, month).all<CounterRow>();
  return toCounts(results, month, counted);
}

function toCounts(rows: CounterRow[], month: string, counted: boolean): Counts {
  const get = (kind: string, period: string) =>
    rows.find((r) => r.kind === kind && r.period === period && (kind === "site") === (r.key === ""))?.n ?? 0;
  return {
    site: { total: get("site", "all"), month: get("site", month) },
    page: { total: get("page", "all"), month: get("page", month) },
    counted,
  };
}

// ---------- checks ----------

/**
 * Only real pages get counted, so nobody can put made-up paths on the public stats page.
 * A page that's already in the counters is known; a new one must exist on the live site.
 */
async function pageExists(page: string, env: Env): Promise<boolean> {
  if (env.CHECK_PAGES !== "true") return true;
  const known = await env.DB.prepare("SELECT 1 FROM counters WHERE kind = 'page' AND key = ?1 LIMIT 1")
    .bind(page)
    .first();
  if (known) return true;
  const res = await fetch(env.SITE_ORIGIN + page, { method: "HEAD", redirect: "manual" });
  return res.ok;
}

// ---------- helpers ----------

function currentMonth(): string {
  return new Date().toISOString().slice(0, 7);
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function allowedOrigins(env: Env): string[] {
  return env.ALLOWED_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean);
}

/** CORS headers for POST /hit, or null if the origin isn't the site. */
function privateCors(origin: string | null, env: Env): Record<string, string> | null {
  if (!origin || !allowedOrigins(env).includes(origin)) return null;
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

/** The stats are public: anyone may read them. */
function publicCors(): Record<string, string> {
  return { "Access-Control-Allow-Origin": "*" };
}

function preflight(origin: string | null, env: Env): Response {
  const cors = privateCors(origin, env);
  return new Response(null, { status: cors ? 204 : 403, headers: cors ?? {} });
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}
