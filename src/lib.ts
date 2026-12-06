// Pure helpers, kept out of index.ts: a Worker's main module may only export handlers.

/** Distinct visitors one IP may add per month (people sharing Wi-Fi, an office, a carrier). */
export const MAX_VISITORS_PER_IP = 20;
/** Cities with fewer visitors stay off the public stats so nobody can be singled out. */
export const MIN_CITY_VISITORS = 3;
const BOT_UA = /bot|crawl|spider|slurp|headless|preview|lighthouse|monitor|curl|wget|python|httpclient|java\/|go-http/i;

/** Canonical page path, or null if it isn't one we'd count. "/x/index.html" → "/x/". */
export function normalizePage(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 200) return null;
  if (!/^\/[A-Za-z0-9/._~%-]*$/.test(value) || value.includes("//") || value.includes("..")) return null;
  return value.replace(/(^|\/)index\.html$/, "$1");
}

export function isBot(ua: string): boolean {
  return ua.length < 10 || BOT_UA.test(ua);
}

/** The last `n` months, oldest first, ending with the current one: ["2025-12", …, "2026-11"]. */
export function lastMonths(n: number, now = new Date()): string[] {
  const out: string[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    out.push(d.toISOString().slice(0, 7));
  }
  return out;
}

export type Device = "mobile" | "desktop";

/**
 * Phones and tablets are "mobile". iPads that ask for the desktop site look like a Mac
 * and count as desktop; that's the best the User-Agent can tell.
 */
export function deviceType(ua: string): Device {
  return /Mobi|Android|iPhone|iPad|iPod|Windows Phone|webOS|BlackBerry|Opera Mini|IEMobile|Silk/i.test(ua)
    ? "mobile"
    : "desktop";
}

/**
 * The part of the site a page belongs to, for grouping the stats page's Pages list:
 * its top folder ("/wing-alert/days/2026-11-29.html" → "/wing-alert/"), or the page
 * itself when it sits at the root ("/", "/stats.html").
 */
export function sectionOf(page: string): string {
  const slash = page.indexOf("/", 1);
  return slash === -1 ? page : page.slice(0, slash + 1);
}

/** A page named after a date, like Wing Alert's daily forecasts ("/wing-alert/days/2026-11-29.html"). */
export function isDayPage(page: string): boolean {
  return /\/\d{4}-\d{2}-\d{2}(\.html|\/)?$/.test(page);
}

// ---------- automated visits ----------

/**
 * Cloud and hosting networks by ASN (Cloudflare's request.cf.asn). People browse from
 * home, mobile and office networks; a visit from one of these is almost always a link
 * preview, a security scanner or a script (or someone on a VPN). Cloudflare, Fastly and
 * Akamai's AS36183 are left out on purpose: iCloud Private Relay and WARP users come
 * through them.
 */
const CLOUD_NETWORKS: Record<number, string> = {
  15169: "Google", 396982: "Google",
  16509: "Amazon", 14618: "Amazon",
  8075: "Microsoft",
  31898: "Oracle",
  32934: "Meta",
  14061: "DigitalOcean",
  24940: "Hetzner", 213230: "Hetzner",
  16276: "OVH",
  63949: "Linode",
  20473: "Vultr",
  12876: "Scaleway",
  51167: "Contabo",
  9009: "M247",
  60781: "Leaseweb", 28753: "Leaseweb",
  45102: "Alibaba",
  132203: "Tencent",
};

export function cloudNetwork(asn: unknown): string | null {
  return typeof asn === "number" ? (CLOUD_NETWORKS[asn] ?? null) : null;
}

/**
 * Why a visit looks automated, or null if it looks like a person:
 * 'crawler' (the User-Agent says so), 'automated' (the browser reports it's driven by
 * a script, navigator.webdriver) or the cloud network it came from.
 */
export function botKind(ua: string, asn: unknown, automated: boolean): string | null {
  if (isBot(ua)) return "crawler";
  if (automated) return "automated";
  return cloudNetwork(asn);
}

// ---------- where people came from ----------

/** Unknown sources and link tags stay off the public stats until this many visitors used them. */
export const MIN_SOURCE_VISITORS = 3;

/**
 * Well-known public sites, always listed. A host on one of these or its subdomains
 * (old.reddit.com, l.facebook.com) is filed under it.
 */
export const KNOWN_SOURCES = [
  "google.com", "bing.com", "duckduckgo.com", "ecosia.org", "search.brave.com", "yahoo.com", "yandex.com",
  "chatgpt.com", "perplexity.ai", "claude.ai", "gemini.google.com",
  "news.ycombinator.com", "reddit.com", "lobste.rs", "producthunt.com",
  "x.com", "bsky.app", "mastodon.social", "threads.net", "facebook.com", "instagram.com", "linkedin.com",
  "youtube.com", "tiktok.com", "github.com", "itch.io", "discord.com", "slack.com", "teams.microsoft.com",
  "gmail", "outlook",
];

/** Other names for a known site: shorteners, old domains and Android app ids. */
const ALIASES: Record<string, string> = {
  "t.co": "x.com",
  "twitter.com": "x.com",
  "lnkd.in": "linkedin.com",
  "com.linkedin.android": "linkedin.com",
  "com.google.android.gm": "gmail",
  "mail.google.com": "gmail",
  "com.google.android.googlequicksearchbox": "google.com",
  "com.reddit.frontpage": "reddit.com",
  "com.slack": "slack.com",
  "outlook.live.com": "outlook",
  "outlook.office.com": "outlook",
  "outlook.office365.com": "outlook",
  "discordapp.com": "discord.com",
  "youtu.be": "youtube.com",
};

/**
 * How a visitor arrived, from what the badge sends: a `ref` tag from the link
 * (?ref=linkedin → "ref:linkedin"), else the referring site's host ("" → "direct").
 * Returns null when there's nothing to record (a click within the site, or junk).
 */
export function sourceOf(body: { ref?: unknown; referrer?: unknown }): string | null {
  if (typeof body.ref === "string" && body.ref) {
    const tag = body.ref.trim().toLowerCase();
    return /^[a-z0-9._-]{1,40}$/.test(tag) ? "ref:" + tag : null;
  }
  if (typeof body.referrer !== "string") return null;
  if (body.referrer === "") return "direct";
  return siteOf(body.referrer);
}

/** A referring host, tidied: "www.google.ie" → "google.com", "old.reddit.com" → "reddit.com". */
export function siteOf(value: string): string | null {
  let host = value.trim().toLowerCase().replace(/\.$/, "");
  if (host.length > 100 || !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host) || host.includes("..")) return null;
  if (ALIASES[host]) return ALIASES[host];
  if (/^(www\.)?google(\.com?)?\.[a-z]{2,3}$/.test(host)) return "google.com"; // google.ie, google.co.uk
  host = host.replace(/^(www|m|l|lm|mobile|out|old|new)\./, "");
  if (ALIASES[host]) return ALIASES[host];
  // Longest match first, so gemini.google.com isn't filed under google.com.
  const known = [...KNOWN_SOURCES]
    .sort((a, b) => b.length - a.length)
    .find((k) => host === k || host.endsWith("." + k));
  return known ?? host;
}
