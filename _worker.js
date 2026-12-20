// Hazard backend (Cloudflare Pages "advanced mode": one file, works with drag-and-drop uploads)
//
// Needs in the Pages project settings:
//   D1 binding      DB              -> your D1 database
//   Secret          ADMIN_PASSWORD  -> password for /admin/
//   Secret          RESEND_API_KEY  -> API key from resend.com (to email tickets)
//   Optional        NOTIFY_EMAIL    -> where tickets are sent (default below)
//   Optional        MAIL_FROM       -> sender (default: onboarding@resend.dev)

const DEFAULT_NOTIFY_EMAIL = "haazard.official@gmail.com";
const SECTIONS = ["top", "catalog", "about", "socials"];
const STATUSES = ["open", "confirmed", "done", "rejected"];

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
  });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/track") return await handleTrack(request, env);
      if (url.pathname === "/api/ticket") return await handleTicket(request, env, url);
      if (url.pathname === "/api/admin") return await handleAdmin(request, env, url);
    } catch (err) {
      console.error(err);
      return json({ ok: false, error: "Server error" }, 500);
    }
    return env.ASSETS.fetch(request);
  }
};

const clamp = (n, min, max) => Math.max(min, Math.min(max, Math.round(Number(n) || 0)));
const clean = (v, max) => String(v ?? "").trim().slice(0, max);

/* ---------------------------------------------------------------- visits */

async function handleTrack(request, env) {
  if (request.method !== "POST") return json({ ok: false }, 405);
  const ua = request.headers.get("user-agent") || "";
  if (/bot|crawl|spider|slurp|preview|headless|lighthouse|monitor|facebookexternalhit/i.test(ua)) {
    return json({ ok: true, skipped: true });
  }

  let b;
  try { b = JSON.parse(await request.text()); } catch { return json({ ok: false }, 400); }

  const idRule = /^[A-Za-z0-9-]{8,64}$/;
  if (!idRule.test(b.sid || "") || !idRule.test(b.vid || "")) return json({ ok: false }, 400);

  const section = SECTIONS.includes(b.section) ? b.section : "top";
  const furthest = Math.max(0, SECTIONS.indexOf(b.furthest));
  const scroll = clamp(b.scroll, 0, 100);
  const secs = clamp(b.secs, 0, 86400);
  const now = new Date().toISOString();
  const country = (request.cf && request.cf.country) || "??";
  const device = /ipad|tablet/i.test(ua) ? "tablet" : /mobi|android|iphone/i.test(ua) ? "mobile" : "desktop";

  let referrer = "";
  try {
    if (b.ref) referrer = new URL(String(b.ref)).hostname.replace(/^www\./, "");
  } catch { /* ignore */ }
  if (referrer === new URL(request.url).hostname) referrer = "";
  referrer = referrer.slice(0, 80);

  await env.DB.prepare(
    `INSERT INTO sessions (sid, vid, started_at, last_seen, country, device, referrer, max_scroll, last_section, furthest, active_secs)
     VALUES (?1, ?2, ?3, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
     ON CONFLICT(sid) DO UPDATE SET
       last_seen = excluded.last_seen,
       max_scroll = MAX(sessions.max_scroll, excluded.max_scroll),
       last_section = excluded.last_section,
       furthest = MAX(sessions.furthest, excluded.furthest),
       active_secs = MAX(sessions.active_secs, excluded.active_secs)`
  ).bind(b.sid, b.vid, now, country, device, referrer, scroll, section, furthest, secs).run();

  if (b.ev && /^[a-z0-9_]{1,40}$/.test(b.ev)) {
    await env.DB.prepare("INSERT INTO events (sid, vid, name, at) VALUES (?, ?, ?, ?)")
      .bind(b.sid, b.vid, b.ev, now).run();
  }
  return json({ ok: true });
}

/* --------------------------------------------------------------- tickets */

const ID_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function makeId(prefix) {
  const bytes = crypto.getRandomValues(new Uint8Array(5));
  return prefix + "-" + Array.from(bytes, (x) => ID_CHARS[x % ID_CHARS.length]).join("");
}

const BUSINESS_OPTIONS = {
  "beat-dry": { label: "Beat Making (Without Mix & Master)", min: 500 },
  "beat-mix": { label: "Beat Making (With Mix & Master)", min: 1000 },
  "featuring": { label: "Featuring", min: 0 }
};

async function handleTicket(request, env, url) {
  if (request.method !== "POST") return json({ ok: false, error: "Method not allowed" }, 405);

  let b;
  try { b = await request.json(); } catch { return json({ ok: false, error: "Bad request" }, 400); }

  // Hidden spam-trap field: real people never fill it in. Pretend it worked.
  if (b.website) return json({ ok: true, id: "HZD-00000" });

  const kind = b.kind === "business" ? "business" : "booking";
  const name = clean(b.name, 120);
  const contact = clean(b.contact, 160);
  const notes = clean(b.notes, 2000);
  const currency = b.currency === "USD" ? "USD" : "EGP";
  if (!name || !contact) return json({ ok: false, error: "Name and contact are required." }, 400);

  let role = "", service = "", targetDate = "", budget = "";
  if (kind === "business") {
    const opt = BUSINESS_OPTIONS[b.optionKey];
    if (!opt) return json({ ok: false, error: "Please choose an option." }, 400);
    service = opt.label;
    if (opt.min > 0) {
      const n = Number(b.budget);
      if (!(n >= opt.min)) return json({ ok: false, error: `The minimum budget for this option is ${opt.min}.` }, 400);
      budget = String(Math.round(n));
    }
  } else {
    role = ["Artist", "Venue", "Organizer"].includes(b.role) ? b.role : "Artist";
    service = ["Beat License", "Party", "Event", "Live Set"].includes(b.service) ? b.service : "Beat License";
    targetDate = /^\d{4}-\d{2}-\d{2}$/.test(String(b.date || "")) ? b.date : "";
    const n = Number(b.budget);
    budget = b.budget && n > 0 ? String(Math.round(n)) : "";
  }

  // Basic flood protection
  const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const sameContact = await env.DB.prepare("SELECT COUNT(*) c FROM tickets WHERE contact = ? AND created_at > ?").bind(contact, tenMinAgo).first();
  const lastHour = await env.DB.prepare("SELECT COUNT(*) c FROM tickets WHERE created_at > ?").bind(hourAgo).first();
  if ((sameContact?.c || 0) >= 3 || (lastHour?.c || 0) >= 40) {
    return json({ ok: false, error: "Too many requests. Please try again later." }, 429);
  }

  const prefix = kind === "business" ? "BIZ" : "HZD";
  const createdAt = new Date().toISOString();
  let id = "";
  for (let i = 0; i < 6 && !id; i++) {
    const candidate = makeId(prefix);
    try {
      await env.DB.prepare(
        `INSERT INTO tickets (id, kind, role, name, contact, service, target_date, budget, currency, notes, status, emailed, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 0, ?)`
      ).bind(candidate, kind, role, name, contact, service, targetDate, budget, currency, notes, createdAt).run();
      id = candidate;
    } catch (err) {
      if (!String(err).includes("UNIQUE")) throw err;
    }
  }
  if (!id) return json({ ok: false, error: "Server error" }, 500);

  const emailed = await emailTicket(env, url, { id, kind, role, name, contact, service, targetDate, budget, currency, notes, createdAt });
  if (emailed) await env.DB.prepare("UPDATE tickets SET emailed = 1 WHERE id = ?").bind(id).run();

  return json({ ok: true, id, emailed });
}

async function emailTicket(env, url, t) {
  if (!env.RESEND_API_KEY) return false;
  const lines = [
    t.kind === "business" ? "NEW BUSINESS REQUEST" : "NEW BOOKING TICKET",
    `Ticket ID: #${t.id}`,
    `Received: ${t.createdAt}`,
    "",
    ...(t.kind === "booking" ? [`Booking as: ${t.role}`] : []),
    `Name: ${t.name}`,
    `Contact: ${t.contact}`,
    `${t.kind === "business" ? "Option" : "Service"}: ${t.service}`,
    ...(t.kind === "booking" ? [`Target date: ${t.targetDate || "Flexible"}`] : []),
    `Budget: ${t.budget ? `${t.budget} ${t.currency}` : t.kind === "business" ? "Free (featuring)" : "Open"}`,
    "",
    "Notes:",
    t.notes || "None",
    "",
    `Manage tickets: ${url.origin}/admin/`
  ];
  const body = {
    from: env.MAIL_FROM || "Hazard Site <onboarding@resend.dev>",
    to: [env.NOTIFY_EMAIL || DEFAULT_NOTIFY_EMAIL],
    subject: `${t.kind === "business" ? "Business request" : "Booking ticket"} #${t.id} - ${t.name}`,
    text: lines.join("\n")
  };
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(t.contact)) body.reply_to = t.contact;

  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    if (!r.ok) console.error("Resend error", r.status, await r.text());
    return r.ok;
  } catch (err) {
    console.error("Resend failed", err);
    return false;
  }
}

/* ----------------------------------------------------------------- admin */

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}
async function safeEqual(a, b) {
  const [x, y] = await Promise.all([sha256(a), sha256(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function handleAdmin(request, env, url) {
  const given = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!env.ADMIN_PASSWORD || !(await safeEqual(given, env.ADMIN_PASSWORD))) {
    await new Promise((r) => setTimeout(r, 500));
    return json({ ok: false, error: "Unauthorized" }, 401);
  }

  if (request.method === "POST") {
    let b;
    try { b = await request.json(); } catch { return json({ ok: false }, 400); }
    if (!/^[A-Z]{3}-[A-Z0-9]{5}$/.test(String(b.id || "")) || !STATUSES.includes(b.status)) {
      return json({ ok: false, error: "Bad request" }, 400);
    }
    await env.DB.prepare("UPDATE tickets SET status = ? WHERE id = ?").bind(b.status, b.id).run();
    return json({ ok: true });
  }

  if (url.searchParams.get("view") === "tickets") {
    const { results } = await env.DB.prepare("SELECT * FROM tickets ORDER BY created_at DESC LIMIT 200").all();
    return json({ ok: true, tickets: results });
  }

  // ---- stats ----
  const days = clamp(url.searchParams.get("days") || 30, 1, 365);
  const tz = clamp(url.searchParams.get("tz") || 0, -840, 840); // minutes ahead of UTC
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const nowMs = Date.now();
  const todayStart = new Date(Math.floor((nowMs + tz * 60000) / 86400000) * 86400000 - tz * 60000).toISOString();
  const onlineSince = new Date(nowMs - 2 * 60000).toISOString();
  const P = (sql, ...args) => env.DB.prepare(sql).bind(...args);

  const [
    totals, newVisitors, allTime, today, online, daily, depth, stopped,
    countries, devices, referrers, events, recent, openTickets
  ] = await env.DB.batch([
    P(`SELECT COUNT(*) sessions, COUNT(DISTINCT vid) visitors, ROUND(AVG(active_secs)) avg_secs,
         SUM(CASE WHEN max_scroll < 20 AND active_secs < 10 THEN 1 ELSE 0 END) quick
       FROM sessions WHERE started_at >= ?`, since),
    P(`SELECT COUNT(*) n FROM (SELECT vid, MIN(started_at) f FROM sessions GROUP BY vid) WHERE f >= ?`, since),
    P(`SELECT COUNT(DISTINCT vid) visitors, COUNT(*) sessions FROM sessions`),
    P(`SELECT COUNT(DISTINCT vid) n FROM sessions WHERE started_at >= ?`, todayStart),
    P(`SELECT COUNT(*) n FROM sessions WHERE last_seen >= ?`, onlineSince),
    P(`SELECT date(started_at, printf('%+d minutes', ?1)) d, COUNT(DISTINCT vid) visitors, COUNT(*) sessions
       FROM sessions WHERE started_at >= ?2 GROUP BY d ORDER BY d`, tz, since),
    P(`SELECT furthest f, COUNT(*) c FROM sessions WHERE started_at >= ? GROUP BY furthest`, since),
    P(`SELECT last_section s, COUNT(*) c FROM sessions WHERE started_at >= ? GROUP BY last_section`, since),
    P(`SELECT country, COUNT(DISTINCT vid) c FROM sessions WHERE started_at >= ? GROUP BY country ORDER BY c DESC LIMIT 10`, since),
    P(`SELECT device, COUNT(*) c FROM sessions WHERE started_at >= ? GROUP BY device ORDER BY c DESC`, since),
    P(`SELECT CASE WHEN referrer = '' THEN '(direct / unknown)' ELSE referrer END r, COUNT(*) c
       FROM sessions WHERE started_at >= ? GROUP BY r ORDER BY c DESC LIMIT 10`, since),
    P(`SELECT name, COUNT(*) c, COUNT(DISTINCT sid) s FROM events WHERE at >= ? GROUP BY name ORDER BY c DESC`, since),
    P(`SELECT s.vid, s.started_at, s.last_seen, s.country, s.device, s.referrer, s.max_scroll, s.last_section, s.furthest, s.active_secs,
         (SELECT COUNT(*) FROM sessions x WHERE x.vid = s.vid) visits,
         (SELECT group_concat(name, ', ') FROM (SELECT name FROM events e WHERE e.sid = s.sid ORDER BY e.id LIMIT 12)) ev
       FROM sessions s WHERE s.started_at >= ? ORDER BY s.last_seen DESC LIMIT 60`, since),
    P(`SELECT COUNT(*) n FROM tickets WHERE status = 'open'`)
  ]);

  const f = [0, 0, 0, 0];
  for (const r of depth.results) f[r.f] = r.c;

  return json({
    ok: true,
    days,
    totals: {
      ...totals.results[0],
      new_visitors: newVisitors.results[0].n,
      all_time_visitors: allTime.results[0].visitors,
      all_time_sessions: allTime.results[0].sessions,
      today: today.results[0].n,
      online: online.results[0].n,
      open_tickets: openTickets.results[0].n
    },
    reach: { saw_top: f[0] + f[1] + f[2] + f[3], saw_catalog: f[1] + f[2] + f[3], saw_about: f[2] + f[3], saw_socials: f[3] },
    stopped: stopped.results,
    daily: daily.results,
    countries: countries.results,
    devices: devices.results,
    referrers: referrers.results,
    events: events.results,
    recent: recent.results
  });
}
