// Visitor counter badge for daplein.github.io. https://github.com/daplein/site-visitors
//
// Add to a page, just before </body>:
//   <script src="/visitors.js" defer></script>
// Options on the script tag:
//   data-badge="off"   count the visit but show no badge (full-screen games, etc.)
// The badge goes into <div id="site-visitors"> if the page has one, else at the end of <body>.
//
// Counting happens in a Cloudflare Worker. It stores a salted hash instead of your IP,
// plus country/region/city. No cookies. Browsers that opted out (stats.html?me) are not counted.
// It also says how you arrived: the referring site's name only (never the full address),
// or the ?ref= tag of a shared link. Bots and scripted browsers are counted apart from people.
(() => {
  const local = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
  const API = local ? "http://localhost:8787" : "https://site-visitors.game-scores.workers.dev";
  const IGNORE_KEY = "site-visitors:ignore";

  const script = document.currentScript;
  const showBadge = script?.dataset.badge !== "off";
  const page = location.pathname.replace(/(^|\/)index\.html$/, "$1");

  let ignored = false;
  try {
    ignored = localStorage.getItem(IGNORE_KEY) === "1";
  } catch {
    // Storage blocked: count as normal.
  }

  window.siteVisitors = { api: API, ignoreKey: IGNORE_KEY, page };
  if (location.protocol === "file:") return;

  const request = ignored
    ? fetch(`${API}/count?page=${encodeURIComponent(page)}`)
    : fetch(`${API}/hit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ page, ...arrival(), automated: navigator.webdriver === true }),
      });

  request
    .then((res) => (res.ok ? res.json() : null))
    .then((counts) => {
      if (counts && showBadge) render(counts);
      document.dispatchEvent(new CustomEvent("site-visitors", { detail: counts }));
    })
    .catch(() => {
      // The counter must never break a page.
      document.dispatchEvent(new CustomEvent("site-visitors", { detail: null }));
    });

  // How this visit arrived: {ref} from a tagged link (?ref=linkedin or utm_source), else
  // {referrer} with just the other site's host ("" when there's none: typed, bookmarked,
  // or an app that sends nothing). Nothing at all for a click from one page here to another.
  function arrival() {
    const params = new URLSearchParams(location.search);
    const ref = params.get("ref") || params.get("utm_source");
    if (ref) return { ref: ref.slice(0, 40) };
    if (!document.referrer) return { referrer: "" };
    try {
      const host = new URL(document.referrer).hostname;
      return host === location.hostname ? {} : { referrer: host };
    } catch {
      return {};
    }
  }

  function render(counts) {
    const n = (x) => new Intl.NumberFormat().format(x);
    const plural = (x, word) => `${n(x)} ${word}${x === 1 ? "" : "s"}`;
    const onStats = /\/stats\.html$/.test(page);

    const el = document.getElementById("site-visitors") || document.createElement("p");
    if (!el.id) {
      el.id = "site-visitors";
      el.style.cssText = "text-align:center;font-size:14px;color:#666;margin:18px 0 24px;";
      const host = document.querySelector("main") || document.body;
      host.appendChild(el);
      // Apps like GamePlan draw into <main> after us: stay at the bottom when they do.
      new MutationObserver(() => {
        if (el.parentNode === host && host.lastElementChild !== el) host.appendChild(el);
      }).observe(host, { childList: true });
    }
    if (onStats) {
      const seen = counts.page.total;
      el.textContent = seen
        ? `👀 ${seen === 1 ? "1 person has" : `${n(seen)} people have`} looked at these stats`
        : "👀 Nobody has looked at these stats yet";
      return;
    }
    el.textContent = `👋 ${plural(counts.site.total, "visitor")}`;
    if (counts.page.total !== counts.site.total) {
      el.append(` · ${n(counts.page.total)} on this page`);
    }
    const a = document.createElement("a");
    a.href = "/stats.html";
    a.textContent = "where from?";
    a.style.color = "inherit";
    el.append(" · ", a);
  }
})();
