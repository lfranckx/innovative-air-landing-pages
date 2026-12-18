/*
  POST /api/lead
  Innovative Air water heater landing page: lead form handler.

  Same pattern as the Pilgrim Place Worker, running as a Vercel function on the page's own domain:
    browser -> this function -> (spam checks) -> ServiceTitan + EmailJS, in parallel
  One destination failing never blocks the other. The visitor only sees an error if the lead
  reached nobody. CallRail is not sent from here: its script on the page captures the form itself.

  Nothing secret lives in this repo or in the page. Everything below is set in
  Vercel > Project > Settings > Environment Variables, then the project is redeployed.

  EmailJS (notification email)
    EMAILJS_SERVICE_ID      required
    EMAILJS_TEMPLATE_ID     required
    EMAILJS_PUBLIC_KEY      required
    EMAILJS_PRIVATE_KEY     recommended. Turn on "Use Private Key" in EmailJS > Account > Security.
    EMAILJS_ENABLED         optional. "false" switches the email off without a code change.
    In EmailJS > Account > Security, "Allow EmailJS API for non-browser applications" must be on.

  ServiceTitan (booking on the Call Booking screen)
    ST_CLIENT_ID            required
    ST_CLIENT_SECRET        required
    ST_APP_KEY              required
    ST_TENANT_ID            required
    ST_BOOKING_PROVIDER_ID  required. The Booking Provider tag created for this page.
    ST_CAMPAIGN_ID          optional. Marketing campaign ID to attach to each booking.
    ST_SOURCE               optional. Source label on the booking (default "LFX Landing Page").
    ST_ENV                  optional. "integration" uses ServiceTitan's test environment.
    ST_ENABLED              optional. "false" switches ServiceTitan off without a code change.

  reCAPTCHA v3 (optional, off until both keys exist)
    RECAPTCHA_SECRET        secret key. The site key goes in CONFIG.recaptchaSiteKey in index.html.

  Other
    IP_HASH_SALT            optional. Salts the visitor IP hash shown in the email.

  A destination with missing required values is skipped. With no destination set up at all,
  this endpoint answers 501 and the page still shows its thank-you (CallRail has the lead).
*/

const crypto = require("crypto");

const ALLOWED_HOSTS    = ["offers.innovativeairsolutions.com"];
const SITE_DOMAIN      = "innovativeairsolutions.com";
const RECAPTCHA_ACTION = "lead_form";
const MIN_FILL_SECONDS = 3;
const HONEYPOT_TRUST_SCORE = 0.7;    // honeypot filled + score at/above this = real person with autofill
const RATE_LIMIT_MAX    = 10;        // form attempts per IP...
const RATE_LIMIT_WINDOW = 3600;      // ...per hour (seconds)
const DUPLICATE_WINDOW  = 1800;      // identical submission within 30 min = duplicate (seconds)

// Placeholder domains people (and form-filler tools) type when they don't want to give an email
const FAKE_EMAIL_DOMAINS = [
  "test.com", "test.test", "example.com", "example.org", "example.net", "domain.com",
  "yourdomain.com", "sample.com", "fake.com", "nomail.com", "noemail.com", "none.com",
  "asdf.com", "abc.com", "xyz.com"
];

const DISPOSABLE_DOMAINS = [
  "mailinator.com", "guerrillamail.com", "10minutemail.com", "tempmail.com", "temp-mail.org",
  "yopmail.com", "trashmail.com", "sharklasers.com", "getnada.com", "dispostable.com",
  "throwawaymail.com", "fakeinbox.com", "maildrop.cc", "mintemail.com", "spamgourmet.com",
  "mailnesia.com", "emailondeck.com", "moakt.com", "tempinbox.com", "tmpmail.net", "anonbox.net"
];

const SPAM_KEYWORDS = [
  "seo service", "seo services", "backlink", "link building", "guest post", "crypto", "bitcoin",
  "forex", "casino", "viagra", "cialis", "loan offer", "make money fast", "rank your website",
  "web design service", "increase traffic", "digital marketing agency", "buy followers",
  "sms marketing", "bulk email", "click here now"
];

// Distinctive lorem-ipsum words used by bots and form fillers (none are common English words)
const LOREM_WORDS = new Set([
  "lorem", "ipsum", "dolor", "amet", "consectetur", "adipiscing", "eiusmod", "tempor", "incididunt",
  "labore", "dolore", "aliqua", "veniam", "nostrud", "exercitation", "ullamco", "laboris", "aliquip",
  "commodo", "consequat", "aute", "irure", "reprehenderit", "voluptate", "velit", "cillum", "fugiat",
  "nulla", "pariatur", "excepteur", "occaecat", "cupidatat", "proident", "culpa", "officia", "deserunt",
  "mollit", "laborum", "voluptatem", "eaque", "aperiam", "nesciunt", "quaerat", "dolorem", "eligendi",
  "perspiciatis", "accusantium", "laudantium", "veritatis", "architecto", "beatae", "explicabo",
  "consequuntur", "magni", "ratione", "sequi", "neque", "porro", "quisquam", "numquam", "tempora"
]);

// Kept while the function instance stays warm. Vercel has no built-in store, so the rate limit and
// duplicate filter are best effort: they catch double-clicks and bursts, not a determined sender.
const rateHits = new Map();   // ip -> { count, resetAt }
const recent   = new Map();   // submission hash -> expiresAt
let cachedToken = null;       // ServiceTitan access token: { value, expiresAt }

// ---------- Handler ----------

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "method_not_allowed" });
  if (!originAllowed(req)) return res.status(403).json({ ok: false, error: "forbidden" });

  const env = process.env;
  const stOn = env.ST_ENABLED !== "false" &&
    ["ST_CLIENT_ID", "ST_CLIENT_SECRET", "ST_APP_KEY", "ST_TENANT_ID", "ST_BOOKING_PROVIDER_ID"].every(k => env[k]);
  const ejOn = env.EMAILJS_ENABLED !== "false" &&
    ["EMAILJS_SERVICE_ID", "EMAILJS_TEMPLATE_ID", "EMAILJS_PUBLIC_KEY"].every(k => env[k]);
  if (!stOn && !ejOn) return res.status(501).json({ ok: false, error: "not_configured" });

  let data = req.body || {};
  if (typeof data === "string") {
    try { data = JSON.parse(data); } catch (_) { return res.status(400).json({ ok: false, error: "bad_request" }); }
  }
  if (!data || typeof data !== "object") return res.status(400).json({ ok: false, error: "bad_request" });

  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();

  // 0. Per-IP rate limit
  if (overRateLimit(ip)) {
    console.log("[lead] rate limited");
    return res.status(429).json({ ok: false, error: "rate_limited" });
  }

  // 1. Honeypot is judged after reCAPTCHA (step 3b): browser autofill can fill it for real people.
  const honeypotFilled = !!(clean(data.ia_hp_a) || clean(data.ia_hp_b));

  // 2. Time trap
  const started = Number(data.form_ts) || 0;
  if (!started || (Date.now() - started) / 1000 < MIN_FILL_SECONDS) {
    return res.status(400).json({ ok: false, error: "too_fast" });
  }

  // 3. reCAPTCHA v3, only when a secret is set. The score is a signal here, not a gate: this page
  //    takes emergency calls, so a low score alone never blocks a lead. It is shown in the email.
  let score = "";
  if (env.RECAPTCHA_SECRET) {
    const verdict = await verifyRecaptcha(data.recaptcha_token, ip, env, req.headers.host);
    score = verdict.ok ? verdict.score : "unverified (" + verdict.reason + ")";
    if (!verdict.ok) console.log("[lead] reCAPTCHA not verified:", verdict.reason);
  }

  // 3b. Honeypot filled: deliver only if reCAPTCHA vouches for the visitor. Otherwise fake success.
  if (honeypotFilled) {
    const trusted = typeof score === "number" && score >= HONEYPOT_TRUST_SCORE;
    console.log("[lead] honeypot filled", JSON.stringify({ score, trusted }));
    if (!trusted) return res.status(200).json({ ok: true, lead: false });
  }

  // 4. Content checks (same rules as the browser, but bots can't skip these)
  const f = normalize(data);
  const problem = contentProblem(f);
  if (problem) {
    console.log("[lead] content reject:", problem);
    return res.status(400).json({ ok: false, error: problem });
  }

  // 4b. Junk text (lorem ipsum, keyboard mashing): fake success so the sender learns nothing
  const junk = junkProblem(f);
  if (junk) {
    console.log("[lead] junk reject:", junk);
    return res.status(200).json({ ok: true, lead: false });
  }

  // 4c. Duplicate: identical submission already delivered recently (double-click, resubmit)
  const dupKey = duplicateKey(f);
  if (isDuplicate(dupKey)) {
    console.log("[lead] duplicate skipped");
    return res.status(200).json({ ok: true, lead: false });
  }

  // 5. Deliver to every destination. One failing never blocks the other.
  f.lead_source  = detectLeadSource(f);
  f.submitted_at = new Date().toLocaleString("en-US",
    { timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short" }) + " ET";

  const [st, ej] = await Promise.allSettled([
    stOn ? sendToServiceTitan(f, env) : Promise.resolve("off"),
    ejOn ? sendToEmailJS(f, score, env, visitorInfo(req, ip, env)) : Promise.resolve("off")
  ]);
  if (st.status === "rejected") console.error("[lead] ServiceTitan failed:", st.reason && st.reason.message);
  if (ej.status === "rejected") console.error("[lead] EmailJS failed:", ej.reason && ej.reason.message);

  // Tell the visitor it failed only when the lead reached nobody
  const delivered = [stOn && st, ejOn && ej].filter(r => r && r.status === "fulfilled").length;
  if (!delivered) return res.status(502).json({ ok: false, error: "delivery_failed" });

  rememberSubmission(dupKey);
  return res.status(200).json({ ok: true, lead: true });
};

// ---------- Request checks ----------

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // some browsers omit it on same-origin requests
  try {
    const host = new URL(origin).host;
    return host === req.headers.host || ALLOWED_HOSTS.includes(host);
  } catch (_) {
    return false;
  }
}

function overRateLimit(ip) {
  if (!ip) return false;
  const now = Date.now();
  const hit = rateHits.get(ip);
  if (!hit || hit.resetAt < now) {
    rateHits.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW * 1000 });
    if (rateHits.size > 5000) rateHits.clear();
    return false;
  }
  hit.count += 1;
  return hit.count > RATE_LIMIT_MAX;
}

async function verifyRecaptcha(token, ip, env, host) {
  if (!token) return { ok: false, reason: "missing_token" };
  const body = new URLSearchParams({ secret: env.RECAPTCHA_SECRET, response: token });
  if (ip) body.set("remoteip", ip);
  let r;
  try {
    const resp = await fetch("https://www.google.com/recaptcha/api/siteverify", { method: "POST", body });
    r = await resp.json();
  } catch (_) {
    return { ok: false, reason: "verify_request_failed" };
  }
  if (!r.success) return { ok: false, reason: "invalid_token" };
  if (r.action !== RECAPTCHA_ACTION) return { ok: false, reason: "action_mismatch" };
  if (r.hostname !== host && !ALLOWED_HOSTS.includes(r.hostname)) return { ok: false, reason: "hostname_mismatch" };
  if (typeof r.score !== "number") return { ok: false, reason: "no_score" };
  return { ok: true, score: r.score };
}

// ---------- Validation ----------

function clean(v, max = 1000) {
  return String(v == null ? "" : v).replace(/[\u0000-\u0008\u000b-\u001f\u007f]+/g, " ").trim().slice(0, max);
}

function normalize(d) {
  const f = {
    name:         clean(d.name, 120).replace(/\s+/g, " "),
    phone:        clean(d.phone, 40),
    email:        clean(d.email, 160).toLowerCase(),
    zip:          clean(d.zip, 10),
    message:      clean(d.message, 2000),
    heater_type:  clean(d.heater_type, 40).replace(/_/g, " "),
    page:         clean(d.page_url, 500),
    page_title:   clean(d.page_title, 200),
    gclid:        clean(d.gclid || d.gbraid || d.wbraid, 255),
    fbclid:       clean(d.fbclid, 255),
    msclkid:      clean(d.msclkid, 255),
    utm_source:   clean(d.utm_source, 255),
    utm_medium:   clean(d.utm_medium, 255),
    utm_campaign: clean(d.utm_campaign, 255),
    utm_term:     clean(d.utm_term, 255),
    utm_content:  clean(d.utm_content, 255),
    utm_ad:       clean(d.utm_ad, 255),
    utm_adset:    clean(d.utm_adset, 255),
    utm_placement: clean(d.utm_placement, 255),
    landing_page: clean(d.landing_url, 500),
    referrer:     clean(d.referrer, 500),
    searchterm:   clean(d.searchterm, 255),
    device:       clean(d.device, 50),
    matchtype:    clean(d.matchtype, 50)
  };
  const parts = f.name.split(" ");
  f.first_name = parts[0] || "";
  f.last_name  = parts.slice(1).join(" ");
  fillFromReferrer(f);
  return f;
}

// If the visitor landed on the main site with UTMs and clicked through to this page,
// the UTMs only survive in the referrer. Use them as a fallback.
function fillFromReferrer(f) {
  if (f.utm_source || f.gclid || f.fbclid || !f.referrer) return;
  try {
    const u = new URL(f.referrer);
    if (u.hostname !== SITE_DOMAIN && !u.hostname.endsWith("." + SITE_DOMAIN)) return;
    const p = u.searchParams;
    f.utm_source   = clean(p.get("utm_source"), 255);
    f.utm_medium   = clean(p.get("utm_medium"), 255);
    f.utm_campaign = clean(p.get("utm_campaign"), 255);
    f.utm_term     = clean(p.get("utm_term"), 255);
    f.utm_content  = clean(p.get("utm_content"), 255);
    f.gclid        = clean(p.get("gclid") || p.get("gbraid") || p.get("wbraid"), 255);
    if (f.utm_source || f.gclid) f.landing_page = clean(f.referrer, 500);
  } catch (_) {}
}

function contentProblem(f) {
  if (!f.name || !f.phone || !f.email || !f.zip) return "missing_fields";

  // Lenient on purpose ("Bob & Sue", "Smith, John"): a real name must never bounce on this page.
  if (!/^[\p{L}\s'.,&\-]{2,}$/u.test(f.name) || (f.name.match(/\p{L}/gu) || []).length < 2 || /(.)\1{6,}/.test(f.name)) return "invalid_name";

  const digits = f.phone.replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 15 || /^(\d)\1+$/.test(digits)) return "invalid_phone";

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(f.email)) return "invalid_email";
  const domain = f.email.split("@")[1];
  if (DISPOSABLE_DOMAINS.some(d => domain === d || domain.endsWith("." + d))) return "invalid_email";
  if (FAKE_EMAIL_DOMAINS.includes(domain)) return "invalid_email";

  if (!/^\d{5}$/.test(f.zip)) return "invalid_zip";

  if (/(https?:\/\/|www\.|<a\s|\[url)/i.test(f.message)) return "links_not_allowed";
  if (f.message.length > 1500) return "message_too_long";

  const blob = (f.name + " " + f.message).toLowerCase();
  if (SPAM_KEYWORDS.some(k => blob.includes(k))) return "blocked_content";

  return null;
}

// ---------- Junk text ----------

function words(s) {
  return s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").match(/[a-z]+/g) || [];
}
function loremCount(s) {
  return new Set(words(s).filter(w => LOREM_WORDS.has(w))).size;
}
function mashed(s) {
  // 6+ consonants in a row in a single word, e.g. "skjfhks", "qwrtzpl"
  return /[bcdfghjklmnpqrstvwxz]{6,}/i.test(s);
}
function junkProblem(f) {
  if (mashed(f.name)) return "mashed_name";
  if (loremCount(f.name) >= 2) return "lorem_name";
  if (f.message && loremCount(f.message) >= 3) return "lorem_message";
  return null;
}

// ---------- Duplicates ----------

function duplicateKey(f) {
  const raw = [f.phone.replace(/\D/g, ""), f.email, f.zip, f.message.slice(0, 300)].join("|").toLowerCase();
  return crypto.createHash("sha256").update(raw).digest("hex");
}
function isDuplicate(key) {
  const expires = recent.get(key);
  return !!expires && expires > Date.now();
}
function rememberSubmission(key) {
  const now = Date.now();
  if (recent.size > 2000) for (const [k, exp] of recent) if (exp < now) recent.delete(k);
  recent.set(key, now + DUPLICATE_WINDOW * 1000);
}

// ---------- Visitor details (from Vercel's edge, i.e. the visitor's real connection) ----------

function header(req, name) {
  const v = req.headers[name];
  try { return decodeURIComponent(v || ""); } catch (_) { return v || ""; }
}

function visitorInfo(req, ip, env) {
  const { browser, version, os, device } = parseUA(String(req.headers["user-agent"] || ""));
  return {
    visitor_city:     header(req, "x-vercel-ip-city"),
    visitor_region:   header(req, "x-vercel-ip-country-region"),
    visitor_postal:   header(req, "x-vercel-ip-postal-code"),
    visitor_country:  header(req, "x-vercel-ip-country"),
    visitor_timezone: header(req, "x-vercel-ip-timezone"),
    visitor_ip_hash:  ip ? crypto.createHash("sha256").update((env.IP_HASH_SALT || "") + ip).digest("hex").slice(0, 32) : "",
    visitor_browser:  [browser, version].filter(Boolean).join(" "),
    visitor_os:       os,
    visitor_device:   device
  };
}

function parseUA(ua) {
  let browser = "", version = "", os = "";
  const device = /iPad|Tablet/i.test(ua) ? "Tablet" : /Mobi|iPhone|Android.+Mobile/i.test(ua) ? "Mobile" : "Desktop";
  const pick = (re, name) => { const m = ua.match(re); if (m && !browser) { browser = name; version = (m[1] || "").split(".")[0]; } };
  pick(/Edg\/([\d.]+)/, "Edge");
  pick(/CriOS\/([\d.]+)/, "Chrome");
  pick(/FxiOS\/([\d.]+)/, "Firefox");
  pick(/GSA\/([\d.]+)/, "Google App");
  pick(/Ddg\/([\d.]+)/, "DuckDuckGo");
  pick(/SamsungBrowser\/([\d.]+)/, "Samsung Internet");
  pick(/Firefox\/([\d.]+)/, "Firefox");
  pick(/Chrome\/([\d.]+)/, "Chrome");
  pick(/Version\/([\d.]+).*Safari/, "Safari");
  let m;
  if ((m = ua.match(/iPhone OS ([\d_]+)/))) os = "iOS " + m[1].split("_")[0];
  else if ((m = ua.match(/iPad.*OS ([\d_]+)/))) os = "iPadOS " + m[1].split("_")[0];
  else if ((m = ua.match(/Android ([\d.]+)/))) os = "Android " + m[1].split(".")[0];
  else if (/Windows NT/.test(ua)) os = "Windows";
  else if (/Mac OS X/.test(ua)) os = "macOS";
  else if (/CrOS/.test(ua)) os = "ChromeOS";
  else if (/Linux/.test(ua)) os = "Linux";
  return { browser, version, os, device };
}

// Plain-language lead source from first-touch attribution. Order matters: paid signals win over
// referrers. Hostnames are matched as whole domains, so "reddit.com" is not mistaken for "t.co".
function detectLeadSource(f) {
  const src  = (f.utm_source || "").toLowerCase().trim();
  const med  = (f.utm_medium || "").toLowerCase().trim();
  const paid = /(^|[^a-z])(cpc|ppc|paid|pmax|display)([^a-z]|$)/.test(med);

  let host = "";
  try { host = new URL(f.referrer).hostname.toLowerCase().replace(/^www\./, ""); } catch (_) {}
  const on = (...domains) => domains.some(d => host === d || host.endsWith("." + d));
  const srcIs = (...names) => names.includes(src);

  if (f.gclid || (srcIs("google", "adwords", "googleads") && paid))                 return "Google Ads";
  if (f.fbclid || (srcIs("facebook", "fb", "instagram", "ig", "meta") && paid))      return "Paid Social";
  if (f.msclkid || (srcIs("bing", "microsoft") && paid))                             return "Microsoft Ads";
  if (/email|newsletter/.test(med) || srcIs("hubspot", "hs_email", "mailchimp", "klaviyo")) return "Email";
  if (srcIs("google", "gbp") && /gbp|local|organic|business/.test(med))             return "Google Business Profile";
  if (srcIs("chatgpt", "chatgpt.com", "openai", "perplexity", "gemini", "copilot", "claude") ||
      on("chatgpt.com", "openai.com", "perplexity.ai", "gemini.google.com", "copilot.microsoft.com", "claude.ai"))
                                                                                     return "AI Search";
  if (on("google.com", "bing.com", "yahoo.com", "duckduckgo.com", "ecosia.org") || /^google\./.test(host))
                                                                                     return "Organic Search";
  if (srcIs("facebook", "fb", "instagram", "ig", "linkedin", "youtube", "tiktok", "pinterest", "x", "twitter", "nextdoor") ||
      on("facebook.com", "instagram.com", "linkedin.com", "lnkd.in", "youtube.com", "tiktok.com",
         "pinterest.com", "t.co", "x.com", "twitter.com", "nextdoor.com"))            return "Organic Social";
  if (src && src !== "(direct)")                                                     return "Referral";
  if (host && !on(SITE_DOMAIN))                                                      return "Referral";
  return "Direct";
}

// ---------- Destinations ----------

async function serviceTitanToken(env) {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 30000) return cachedToken.value;
  const authHost = env.ST_ENV === "integration" ? "auth-integration.servicetitan.io" : "auth.servicetitan.io";
  const res = await fetch("https://" + authHost + "/connect/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: env.ST_CLIENT_ID,
      client_secret: env.ST_CLIENT_SECRET
    })
  });
  if (!res.ok) throw new Error("ServiceTitan auth HTTP " + res.status);
  const json = await res.json();
  cachedToken = { value: json.access_token, expiresAt: Date.now() + (json.expires_in || 900) * 1000 };
  return cachedToken.value;
}

// ServiceTitan has no fields for the form's extra answers or the ad data, so they go in the summary.
function bookingSummary(f) {
  return [
    "Water heater landing page lead",
    f.heater_type  ? "Interested in: " + f.heater_type : "",
    "Zip: " + f.zip,
    f.message      ? "Message: " + f.message : "",
    "",
    "Lead source: " + f.lead_source,
    f.utm_campaign ? "Campaign: " + f.utm_campaign : "",
    (f.utm_term || f.searchterm) ? "Keyword: " + (f.utm_term || f.searchterm) : "",
    f.matchtype    ? "Match type: " + f.matchtype : "",
    f.gclid        ? "GCLID: " + f.gclid : "",
    f.fbclid       ? "FBCLID: " + f.fbclid : ""
  ].filter((line, i) => line || i === 4).join("\n").trim();
}

async function sendToServiceTitan(f, env) {
  const booking = {
    source: env.ST_SOURCE || "LFX Landing Page",
    name: f.name,
    summary: bookingSummary(f),
    isFirstTimeClient: true,
    externalId: "lfx-" + Date.now() + "-" + crypto.randomBytes(4).toString("hex"),
    contacts: [
      { type: "Phone", value: f.phone.replace(/\D/g, "").slice(-10) },
      { type: "Email", value: f.email }
    ]
  };
  if (/^\d+$/.test(env.ST_CAMPAIGN_ID || "")) booking.campaignId = Number(env.ST_CAMPAIGN_ID);

  const apiHost = env.ST_ENV === "integration" ? "api-integration.servicetitan.io" : "api.servicetitan.io";
  const url = "https://" + apiHost + "/crm/v2/tenant/" + encodeURIComponent(env.ST_TENANT_ID) +
    "/booking-provider/" + encodeURIComponent(env.ST_BOOKING_PROVIDER_ID) + "/bookings";

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + (await serviceTitanToken(env)),
      "ST-App-Key": env.ST_APP_KEY,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(booking)
  });
  if (!res.ok) {
    if (res.status === 401) cachedToken = null;
    throw new Error("ServiceTitan HTTP " + res.status + " " + (await res.text()).slice(0, 500));
  }
}

async function sendToEmailJS(f, score, env, visitor) {
  const template_params = {
    name:          f.name,
    from_name:     f.name,
    full_name:     f.name,
    first_name:    f.first_name,
    last_name:     f.last_name,
    phone:         f.phone,
    email:         f.email,
    zip:           f.zip,
    interested_in: f.heater_type,
    message:       f.message,
    page:          f.page,
    submitted_at:  f.submitted_at,
    reply_to:      f.email,
    recaptcha_score: String(score),
    lead_source:   f.lead_source,
    ...visitor,
    gclid:         f.gclid,
    fbclid:        f.fbclid,
    utm_source:    f.utm_source,
    utm_medium:    f.utm_medium,
    utm_campaign:  f.utm_campaign,
    utm_term:      f.utm_term,
    utm_content:   f.utm_content,
    utm_ad:        f.utm_ad,
    utm_adset:     f.utm_adset,
    utm_placement: f.utm_placement,
    landing_page:  f.landing_page,
    referrer:      f.referrer,
    searchterm:    f.searchterm,
    device:        f.device,
    matchtype:     f.matchtype
  };

  const body = {
    service_id:  env.EMAILJS_SERVICE_ID,
    template_id: env.EMAILJS_TEMPLATE_ID,
    user_id:     env.EMAILJS_PUBLIC_KEY,
    template_params
  };
  if (env.EMAILJS_PRIVATE_KEY) body.accessToken = env.EMAILJS_PRIVATE_KEY;

  const res = await fetch("https://api.emailjs.com/api/v1.0/email/send", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!res.ok) throw new Error("EmailJS HTTP " + res.status + " " + (await res.text()).slice(0, 300));
}
