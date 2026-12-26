// Hazard backend (one file, runs on Cloudflare)
//
// Needs in the Cloudflare project settings:
//   D1 binding      DB              -> your D1 database (hazard-db)
//   Secret          ADMIN_PASSWORD  -> password for /admin/
//   Secret          RESEND_API_KEY  -> API key from resend.com (to send emails)
//   Optional        NOTIFY_EMAIL    -> where tickets/messages are sent (default below)
//   Optional        MAIL_FROM       -> sender on your own verified domain,
//                                      e.g. "Hazard <tickets@yourdomain.com>".
//                                      Needed to email visitors. Without it, emails only reach you.

const DEFAULT_NOTIFY_EMAIL = "haazard.official@gmail.com";
const SECTIONS = ["top", "catalog", "about", "socials"];
const STATUSES = ["open", "confirmed", "done", "rejected"];
const CHAT_OPEN = ["open", "confirmed"];
const ID_RULE = /^[A-Z]{3}-[A-Z0-9]{5}$/;
const TOKEN_RULE = /^[a-f0-9]{32}$/;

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
      if (url.pathname === "/api/my") return await handleMy(request, env);
      if (url.pathname === "/api/chat") return await handleChat(request, env, url);
      if (url.pathname === "/api/admin") return await handleAdmin(request, env, url);
      if (url.pathname === "/api/posts") return await handlePosts(request, env);
      if (url.pathname === "/api/photo") return await handlePhoto(request, env, url);
      if (url.pathname === "/api/me-photos") return await handleMePhotos(request, env);
      if (url.pathname === "/api/content") return await handleContent(request, env, url);
      if (url.pathname === "/api/archive") return await handleArchive(request, env, url);
      if (url.pathname === "/api/media") return await handleMedia(request, env, url);
    } catch (err) {
      console.error(err);
      return json({ ok: false, error: "Server error" }, 500);
    }
    return env.ASSETS.fetch(request);
  }
};

const clamp = (n, min, max) => Math.max(min, Math.min(max, Math.round(Number(n) || 0)));
const clean = (v, max) => String(v ?? "").trim().slice(0, max);
const isEmail = (v) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(v || ""));
const notifyAddress = (env) => env.NOTIFY_EMAIL || DEFAULT_NOTIFY_EMAIL;

/* ----------------------------------------------------------------- email */

async function sendMail(env, { to, subject, text, replyTo }) {
  if (!env.RESEND_API_KEY) return false;
  const body = {
    from: env.MAIL_FROM || "Hazard Site <onboarding@resend.dev>",
    to: [to],
    subject,
    text
  };
  if (replyTo && isEmail(replyTo)) body.reply_to = replyTo;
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
function makeToken() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) => x.toString(16).padStart(2, "0")).join("");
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
  const token = makeToken();
  let id = "";
  for (let i = 0; i < 6 && !id; i++) {
    const candidate = makeId(prefix);
    try {
      await env.DB.prepare(
        `INSERT INTO tickets (id, kind, role, name, contact, service, target_date, budget, currency, notes, status, emailed, created_at, token)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 0, ?, ?)`
      ).bind(candidate, kind, role, name, contact, service, targetDate, budget, currency, notes, createdAt, token).run();
      id = candidate;
    } catch (err) {
      if (!String(err).includes("UNIQUE")) throw err;
    }
  }
  if (!id) return json({ ok: false, error: "Server error" }, 500);

  const emailed = await emailTicket(env, url, { id, kind, role, name, contact, service, targetDate, budget, currency, notes, createdAt });
  if (emailed) await env.DB.prepare("UPDATE tickets SET emailed = 1 WHERE id = ?").bind(id).run();

  return json({ ok: true, id, token, emailed });
}

async function emailTicket(env, url, t) {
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
  return sendMail(env, {
    to: notifyAddress(env),
    subject: `${t.kind === "business" ? "Business request" : "Booking ticket"} #${t.id} - ${t.name}`,
    text: lines.join("\n"),
    replyTo: t.contact
  });
}

/* ------------------------------------------- visitor side: status + chat */

async function findTicket(env, id, token) {
  if (!ID_RULE.test(String(id || "")) || !TOKEN_RULE.test(String(token || ""))) return null;
  const t = await env.DB.prepare("SELECT * FROM tickets WHERE id = ?").bind(id).first();
  if (!t || !t.token || !(await safeEqual(String(token), t.token))) return null;
  return t;
}

// "My tickets" list: status of several tickets at once
async function handleMy(request, env) {
  if (request.method !== "POST") return json({ ok: false }, 405);
  let b;
  try { b = await request.json(); } catch { return json({ ok: false }, 400); }
  const items = Array.isArray(b.list) ? b.list.slice(0, 20) : [];
  const out = [];
  for (const it of items) {
    const t = await findTicket(env, it && it.id, it && it.token);
    if (!t) { out.push({ id: String((it && it.id) || ""), gone: true }); continue; }
    const c = await env.DB.prepare("SELECT COUNT(*) n FROM messages WHERE ticket_id = ? AND sender = 'admin'").bind(t.id).first();
    out.push({ id: t.id, kind: t.kind, service: t.service, status: t.status, created_at: t.created_at, admin_msgs: c?.n || 0 });
  }
  return json({ ok: true, tickets: out });
}

// One ticket: details + messages, and sending a message
async function handleChat(request, env, url) {
  if (request.method !== "POST") return json({ ok: false }, 405);
  let b;
  try { b = await request.json(); } catch { return json({ ok: false }, 400); }

  const t = await findTicket(env, b.id, b.token);
  if (!t) return json({ ok: false, error: "Ticket not found." }, 404);

  if (b.action === "send") {
    if (!CHAT_OPEN.includes(t.status)) return json({ ok: false, error: "This ticket is closed." }, 400);
    const body = clean(b.body, 1000);
    if (!body) return json({ ok: false, error: "Write a message first." }, 400);

    const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const recent = await env.DB.prepare("SELECT COUNT(*) n FROM messages WHERE ticket_id = ? AND sender = 'visitor' AND created_at > ?").bind(t.id, tenMinAgo).first();
    const total = await env.DB.prepare("SELECT COUNT(*) n FROM messages WHERE ticket_id = ?").bind(t.id).first();
    if ((recent?.n || 0) >= 10 || (total?.n || 0) >= 300) {
      return json({ ok: false, error: "Too many messages. Please wait a little." }, 429);
    }

    await env.DB.prepare("INSERT INTO messages (ticket_id, sender, body, created_at, read_by_admin) VALUES (?, 'visitor', ?, ?, 0)")
      .bind(t.id, body, new Date().toISOString()).run();

    await sendMail(env, {
      to: notifyAddress(env),
      subject: `New message on #${t.id} - ${t.name}`,
      text: `${t.name} wrote on ticket #${t.id}:\n\n${body}\n\nReply here: ${url.origin}/admin/`,
      replyTo: t.contact
    });
  }

  const { results } = await env.DB.prepare("SELECT id, sender, body, created_at FROM messages WHERE ticket_id = ? ORDER BY id LIMIT 300").bind(t.id).all();
  return json({
    ok: true,
    ticket: {
      id: t.id, kind: t.kind, role: t.role, name: t.name, service: t.service, status: t.status,
      budget: t.budget, currency: t.currency, target_date: t.target_date, notes: t.notes,
      created_at: t.created_at, chat_open: CHAT_OPEN.includes(t.status),
      can_email: isEmail(t.contact), mail_replies: !!env.MAIL_FROM
    },
    messages: results
  });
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
    const id = String(b.id || "");
    if (!ID_RULE.test(id)) return json({ ok: false, error: "Bad request" }, 400);
    const action = b.action || "status";

    if (action === "status") {
      if (!STATUSES.includes(b.status)) return json({ ok: false, error: "Bad request" }, 400);
      await env.DB.prepare("UPDATE tickets SET status = ? WHERE id = ?").bind(b.status, id).run();
      return json({ ok: true });
    }

    if (action === "delete") {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM messages WHERE ticket_id = ?").bind(id),
        env.DB.prepare("DELETE FROM tickets WHERE id = ?").bind(id)
      ]);
      return json({ ok: true });
    }

    if (action === "reply") {
      const body = clean(b.body, 2000);
      if (!body) return json({ ok: false, error: "Write a message first." }, 400);
      const t = await env.DB.prepare("SELECT * FROM tickets WHERE id = ?").bind(id).first();
      if (!t) return json({ ok: false, error: "Ticket not found." }, 404);
      await env.DB.prepare("INSERT INTO messages (ticket_id, sender, body, created_at, read_by_admin) VALUES (?, 'admin', ?, ?, 1)")
        .bind(id, body, new Date().toISOString()).run();
      let emailed = false;
      if (t.token && isEmail(t.contact) && env.MAIL_FROM) {
        emailed = await sendMail(env, {
          to: t.contact,
          subject: `Hazard replied to your ticket #${t.id}`,
          text: `Hi ${t.name},\n\nHazard replied on your ticket #${t.id}:\n\n${body}\n\nOpen your ticket to answer: ${url.origin}/ticket/#${t.id}.${t.token}`,
          replyTo: notifyAddress(env)
        });
      }
      return json({ ok: true, emailed });
    }

    return json({ ok: false, error: "Bad request" }, 400);
  }

  const view = url.searchParams.get("view") || "stats";

  if (view === "tickets") {
    const { results } = await env.DB.prepare(
      `SELECT t.id, t.kind, t.role, t.name, t.contact, t.service, t.target_date, t.budget, t.currency, t.notes, t.status, t.emailed, t.created_at,
         (SELECT COUNT(*) FROM messages m WHERE m.ticket_id = t.id) msgs,
         (SELECT COUNT(*) FROM messages m WHERE m.ticket_id = t.id AND m.sender = 'visitor' AND m.read_by_admin = 0) unread
       FROM tickets t ORDER BY t.created_at DESC LIMIT 200`
    ).all();
    return json({ ok: true, tickets: results });
  }

  if (view === "messages") {
    const id = String(url.searchParams.get("id") || "");
    if (!ID_RULE.test(id)) return json({ ok: false, error: "Bad request" }, 400);
    const t = await env.DB.prepare("SELECT status, token FROM tickets WHERE id = ?").bind(id).first();
    if (!t) return json({ ok: false, error: "Ticket not found." }, 404);
    const { results } = await env.DB.prepare("SELECT id, sender, body, created_at FROM messages WHERE ticket_id = ? ORDER BY id LIMIT 300").bind(id).all();
    await env.DB.prepare("UPDATE messages SET read_by_admin = 1 WHERE ticket_id = ? AND sender = 'visitor'").bind(id).run();
    return json({ ok: true, status: t.status, has_link: !!t.token, mail_replies: !!env.MAIL_FROM, messages: results });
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
    countries, devices, referrers, events, recent, openTickets, unreadMsgs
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
    P(`SELECT COUNT(*) n FROM tickets WHERE status = 'open'`),
    P(`SELECT COUNT(*) n FROM messages WHERE sender = 'visitor' AND read_by_admin = 0`)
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
      open_tickets: openTickets.results[0].n,
      unread_messages: unreadMsgs.results[0].n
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


/* ------------------------------------------------------- posts & photos */

const POST_CATS = ["upcoming-events", "future-projects", "small-talk", "instagram"];
const PHOTO_MIMES = ["image/jpeg", "image/png", "image/webp"];
const MAX_PHOTO_B64 = 900000;
const MAX_ME_PHOTOS = 40;

const publicJson = (data) =>
  new Response(JSON.stringify(data), {
    headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=60" }
  });

async function isAdmin(request, env) {
  const given = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  return !!env.ADMIN_PASSWORD && (await safeEqual(given, env.ADMIN_PASSWORD));
}

const safeLink = (v) => {
  const s = clean(v, 500);
  return /^https?:\/\/[^\s]+$/i.test(s) ? s : "";
};
const igUrl = (v) => {
  const m = String(v || "").match(/^https?:\/\/(?:www\.)?instagram\.com\/(?:[A-Za-z0-9._]+\/)?(p|reel|reels|tv)\/([A-Za-z0-9_-]{5,20})/i);
  if (!m) return "";
  const kind = m[1].toLowerCase() === "reels" ? "reel" : m[1].toLowerCase();
  return `https://www.instagram.com/${kind}/${m[2]}/`;
};
const validDate = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v) ? v : "");

async function handlePosts(request, env) {
  if (request.method !== "GET") return json({ ok: false }, 405);
  const { results } = await env.DB.prepare(
    "SELECT id, cat, title, body, event_date, link, photo_id, created_at FROM posts WHERE cat != 'instagram' ORDER BY id DESC LIMIT 50"
  ).all();
  const ig = await env.DB.prepare(
    "SELECT id, cat, title, body, event_date, link, photo_id, created_at FROM posts WHERE cat = 'instagram' ORDER BY id DESC LIMIT 1"
  ).first();
  return publicJson({ ok: true, posts: (results || []).concat(ig ? [ig] : []) });
}

async function handlePhoto(request, env, url) {
  if (request.method !== "GET") return json({ ok: false }, 405);
  const id = Number(url.searchParams.get("id"));
  if (!Number.isInteger(id) || id < 1) return new Response("Not found", { status: 404 });
  const row = await env.DB.prepare("SELECT mime, data FROM photos WHERE id = ?").bind(id).first();
  if (!row) return new Response("Not found", { status: 404 });
  const bytes = b64ToBytes(row.data);
  return new Response(bytes, {
    headers: {
      "Content-Type": row.mime,
      "Cache-Control": "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff"
    }
  });
}

async function handleMePhotos(request, env) {
  if (request.method !== "GET") return json({ ok: false }, 405);
  const { results } = await env.DB.prepare("SELECT id FROM photos WHERE scope = 'me' ORDER BY id ASC LIMIT ?")
    .bind(MAX_ME_PHOTOS).all();
  return publicJson({ ok: true, ids: (results || []).map((r) => r.id) });
}

async function savePhoto(env, scope, photo) {
  if (!photo || !PHOTO_MIMES.includes(photo.mime)) return null;
  const data = String(photo.data || "");
  if (!data || data.length > MAX_PHOTO_B64 || !/^[A-Za-z0-9+/=]+$/.test(data)) return null;
  const res = await env.DB.prepare("INSERT INTO photos (scope, mime, data, created_at) VALUES (?, ?, ?, ?)")
    .bind(scope, photo.mime, data, new Date().toISOString()).run();
  return res.meta.last_row_id;
}

async function handleContent(request, env, url) {
  if (!(await isAdmin(request, env))) {
    await new Promise((r) => setTimeout(r, 500));
    return json({ ok: false, error: "Unauthorized" }, 401);
  }

  if (request.method === "GET") {
    const posts = (await env.DB.prepare(
      "SELECT id, cat, title, body, event_date, link, photo_id, created_at FROM posts WHERE cat != 'instagram' ORDER BY id DESC LIMIT 100"
    ).all()).results || [];
    const instagram = await env.DB.prepare(
      "SELECT id, link, created_at FROM posts WHERE cat = 'instagram' ORDER BY id DESC LIMIT 1"
    ).first();
    const me = (await env.DB.prepare("SELECT id FROM photos WHERE scope = 'me' ORDER BY id ASC").all()).results || [];
    let archive = null;
    try { archive = await archiveAdminState(env); } catch (err) { console.error("Archive state failed", err); }
    return json({ ok: true, posts, instagram: instagram || null, me: me.map((r) => r.id), webhook: !!env.SOCIAL_WEBHOOK_URL, archive });
  }
  if (request.method !== "POST") return json({ ok: false }, 405);

  let b;
  try { b = await request.json(); } catch { return json({ ok: false, error: "Bad request" }, 400); }
  const action = b.action;

  if (action === "post_add") {
    const cat = POST_CATS.includes(b.cat) ? b.cat : null;
    if (cat === "instagram") {
      const igLink = igUrl(b.link);
      if (!igLink) return json({ ok: false, error: "Paste the link of an Instagram post or reel, like https://www.instagram.com/p/XXXXX/" }, 400);
      const ins = await env.DB.prepare(
        "INSERT INTO posts (cat, title, body, event_date, link, photo_id, created_at) VALUES ('instagram', 'Instagram post', '', NULL, ?, NULL, ?)"
      ).bind(igLink, new Date().toISOString()).run();
      await env.DB.prepare("DELETE FROM posts WHERE cat = 'instagram' AND id != ?").bind(ins.meta.last_row_id).run();
      return json({ ok: true, id: ins.meta.last_row_id, broadcast: "off", link: igLink });
    }
    const title = clean(b.title, 120);
    if (!cat || !title) return json({ ok: false, error: "Add a title and pick a type." }, 400);
    const body = clean(b.body, 5000);
    const eventDate = cat === "upcoming-events" ? validDate(clean(b.event_date, 10)) : "";
    const link = safeLink(b.link);
    let photoId = null;
    if (b.photo) {
      photoId = await savePhoto(env, "post", b.photo);
      if (!photoId) return json({ ok: false, error: "That photo is invalid or too big." }, 400);
    }
    const res = await env.DB.prepare(
      "INSERT INTO posts (cat, title, body, event_date, link, photo_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).bind(cat, title, body, eventDate || null, link || null, photoId, new Date().toISOString()).run();

    let broadcast = "off";
    if (b.broadcast) {
      if (!env.SOCIAL_WEBHOOK_URL) broadcast = "not_configured";
      else {
        try {
          const r = await fetch(env.SOCIAL_WEBHOOK_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              type: cat === "upcoming-events" ? "event" : "project",
              title,
              text: body,
              date: eventDate || "",
              link: link || url.origin + "/",
              site: url.origin + "/",
              image: photoId ? `${url.origin}/api/photo?id=${photoId}` : ""
            }),
            signal: AbortSignal.timeout(8000)
          });
          broadcast = r.ok ? "sent" : "failed";
        } catch (err) {
          console.error("Social webhook failed", err);
          broadcast = "failed";
        }
      }
    }
    return json({ ok: true, id: res.meta.last_row_id, broadcast });
  }

  if (action === "post_delete") {
    const id = Number(b.id);
    if (!Number.isInteger(id) || id < 1) return json({ ok: false, error: "Bad request" }, 400);
    const row = await env.DB.prepare("SELECT photo_id FROM posts WHERE id = ?").bind(id).first();
    await env.DB.prepare("DELETE FROM posts WHERE id = ?").bind(id).run();
    if (row && row.photo_id) await env.DB.prepare("DELETE FROM photos WHERE id = ? AND scope = 'post'").bind(row.photo_id).run();
    return json({ ok: true });
  }

  if (action === "photo_add") {
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM photos WHERE scope = 'me'").first();
    if (count && count.n >= MAX_ME_PHOTOS) return json({ ok: false, error: `You can keep up to ${MAX_ME_PHOTOS} photos. Delete one first.` }, 400);
    const id = await savePhoto(env, "me", b.photo);
    if (!id) return json({ ok: false, error: "That photo is invalid or too big." }, 400);
    return json({ ok: true, id });
  }

  if (action === "photo_delete") {
    const id = Number(b.id);
    if (!Number.isInteger(id) || id < 1) return json({ ok: false, error: "Bad request" }, 400);
    await env.DB.prepare("DELETE FROM photos WHERE id = ? AND scope = 'me'").bind(id).run();
    return json({ ok: true });
  }

  const archiveReply = await archiveAction(env, b, action);
  if (archiveReply) return archiveReply;

  return json({ ok: false, error: "Bad request" }, 400);
}


/* ----------------------------------------------------------- 3D archive */

// Starting releases. They are copied into the database once, the first time the archive is used.
const ARCHIVE_SEED = [
  { slug: "el-lila-el-mozlema", title: "El Lila El Mozlema", date: "2027-01-04", genre: "Electronic", sub: "Synthwave", lang: "Arabic", dur: "3:32",
    cover: "/archive/covers/el-lila-el-mozlema.jpg", audio: "/archive/audio/el-lila-el-mozlema-preview.mp3", video: "/archive/video/el-lila-motion.mp4" },
  { slug: "takser-3ezam", title: "Takser 3ezam", date: "2027-01-20", genre: "Hip Hop/Rap", sub: "Trap", lang: "Arabic", dur: "2:54",
    cover: "/archive/covers/takser-3ezam.jpg", audio: "/archive/audio/takser-3ezam-preview.mp3", video: "/archive/video/takser-3ezam-motion.mp4" }
];
const MAX_AUDIO_BYTES = 4000000;
const MAX_VIDEO_BYTES = 5000000;
const MEDIA_CHUNK = 510000; // raw bytes per upload piece (a multiple of 3, so every piece is clean base64)
const MEDIA_MIMES = { "audio/mpeg": "audio", "audio/mp4": "audio", "video/mp4": "video", "video/webm": "video" };
const ASSET_URL = /^\/api\/(photo|media)\?id=\d+$/;
let archiveReady = false;

function b64ToBytes(s) {
  if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(s);
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Creates the archive tables the first time they are needed, so no manual database step is required.
async function ensureArchive(env) {
  if (archiveReady) return;
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS archive_tracks (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT, title TEXT NOT NULL, release_date TEXT NOT NULL, genre TEXT, subgenre TEXT, language TEXT, duration TEXT, spotify TEXT, cover_url TEXT, audio_url TEXT, video_url TEXT, created_at TEXT NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS site_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS media (id INTEGER PRIMARY KEY AUTOINCREMENT, mime TEXT NOT NULL, size INTEGER NOT NULL, created_at TEXT NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS media_chunks (media_id INTEGER NOT NULL, idx INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (media_id, idx))")
  ]);
  const seeded = await env.DB.prepare("SELECT value FROM site_settings WHERE key = 'archive_seeded'").first();
  if (!seeded) {
    const now = new Date().toISOString();
    const stmts = ARCHIVE_SEED.map((s) => env.DB.prepare(
      "INSERT INTO archive_tracks (slug, title, release_date, genre, subgenre, language, duration, spotify, cover_url, audio_url, video_url, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM archive_tracks WHERE slug = ?)"
    ).bind(s.slug, s.title, s.date, s.genre, s.sub, s.lang, s.dur, s.cover, s.audio, s.video, now, s.slug));
    stmts.push(env.DB.prepare("INSERT OR IGNORE INTO site_settings (key, value) VALUES ('archive_seeded', '1')"));
    stmts.push(env.DB.prepare("INSERT OR IGNORE INTO site_settings (key, value) VALUES ('archive_enabled', '1')"));
    await env.DB.batch(stmts);
  }
  // Adds the "hide on release date" choice once, to databases made before it existed
  try {
    await env.DB.prepare("ALTER TABLE archive_tracks ADD COLUMN hide_after INTEGER NOT NULL DEFAULT 0").run();
    await env.DB.prepare("UPDATE archive_tracks SET duration = '2:45' WHERE slug = 'takser-3ezam' AND duration = '2:54'").run();
  } catch (_) {} // already added
  archiveReady = true;
}

const archiveJson = (data) =>
  new Response(JSON.stringify(data), {
    headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=20" }
  });

const mapTrack = (r) => ({
  id: r.id,
  slug: r.slug || "t" + r.id,
  title: r.title,
  date: r.release_date + "T00:00:00+02:00",
  genre: r.genre || "",
  subgenre: r.subgenre || "",
  language: r.language || "",
  tracks: 1,
  length: r.duration || "",
  cover: r.cover_url || "",
  audio: r.audio_url || "",
  video: r.video_url || "",
  spotify: r.spotify || ""
});

async function archiveEnabled(env) {
  const row = await env.DB.prepare("SELECT value FROM site_settings WHERE key = 'archive_enabled'").first();
  return !row || row.value !== "0";
}

async function handleArchive(request, env, url) {
  if (request.method !== "GET") return json({ ok: false }, 405);
  await ensureArchive(env);
  const enabled = await archiveEnabled(env);
  if (!enabled) return archiveJson({ ok: true, enabled, count: 0, tracks: [] });
  const { results } = await env.DB.prepare("SELECT * FROM archive_tracks ORDER BY release_date ASC, id ASC").all();
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(new Date());
  const visible = (results || []).filter((r) => !(r.hide_after && r.release_date <= today));
  const tracks = url.searchParams.get("lite") ? [] : visible.map(mapTrack);
  return archiveJson({ ok: true, enabled: true, count: visible.length, tracks });
}

async function archiveAdminState(env) {
  await ensureArchive(env);
  const { results } = await env.DB.prepare("SELECT * FROM archive_tracks ORDER BY release_date ASC, id ASC").all();
  return {
    enabled: await archiveEnabled(env),
    tracks: (results || []).map((r) => Object.assign(mapTrack(r), { release_date: r.release_date, hide_after: r.hide_after }))
  };
}

// Deletes an uploaded file (cover image or audio/video). Files that ship with the site are never touched.
async function dropAsset(env, url) {
  const m = ASSET_URL.exec(String(url || ""));
  if (!m) return;
  const id = Number(String(url).split("=")[1]);
  if (m[1] === "media") {
    await env.DB.prepare("DELETE FROM media_chunks WHERE media_id = ?").bind(id).run();
    await env.DB.prepare("DELETE FROM media WHERE id = ?").bind(id).run();
  } else {
    await env.DB.prepare("DELETE FROM photos WHERE id = ? AND scope = 'cover'").bind(id).run();
  }
}

async function handleMedia(request, env, url) {
  if (request.method !== "GET" && request.method !== "HEAD") return json({ ok: false }, 405);
  const id = Number(url.searchParams.get("id"));
  if (!Number.isInteger(id) || id < 1) return new Response("Not found", { status: 404 });
  const meta = await env.DB.prepare("SELECT mime, size FROM media WHERE id = ?").bind(id).first();
  if (!meta) return new Response("Not found", { status: 404 });
  const { results } = await env.DB.prepare("SELECT data FROM media_chunks WHERE media_id = ? ORDER BY idx ASC").bind(id).all();
  const bytes = new Uint8Array(meta.size);
  let off = 0;
  for (const row of results || []) {
    const part = b64ToBytes(row.data);
    if (off + part.length > bytes.length) return new Response("Not found", { status: 404 });
    bytes.set(part, off);
    off += part.length;
  }
  if (off !== meta.size) return new Response("Not found", { status: 404 });

  const base = {
    "Content-Type": meta.mime,
    "Accept-Ranges": "bytes",
    "Cache-Control": "public, max-age=31536000, immutable",
    "X-Content-Type-Options": "nosniff"
  };
  const range = request.headers.get("range");
  const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
  if (m && (m[1] !== "" || m[2] !== "")) {
    let start, end;
    if (m[1] === "") { start = Math.max(0, meta.size - Number(m[2])); end = meta.size - 1; }
    else { start = Number(m[1]); end = m[2] === "" ? meta.size - 1 : Math.min(Number(m[2]), meta.size - 1); }
    if (start > end || start >= meta.size) {
      return new Response(null, { status: 416, headers: Object.assign({ "Content-Range": `bytes */${meta.size}` }, base) });
    }
    return new Response(bytes.slice(start, end + 1), {
      status: 206,
      headers: Object.assign({ "Content-Range": `bytes ${start}-${end}/${meta.size}`, "Content-Length": String(end - start + 1) }, base)
    });
  }
  return new Response(bytes, { headers: Object.assign({ "Content-Length": String(meta.size) }, base) });
}

async function archiveAction(env, b, action) {
  const mine = ["archive_set", "archive_save", "archive_delete", "cover_add", "media_start", "media_chunk", "media_finish"];
  if (!mine.includes(action)) return null;
  await ensureArchive(env);

  if (action === "archive_set") {
    await env.DB.prepare(
      "INSERT INTO site_settings (key, value) VALUES ('archive_enabled', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).bind(b.enabled ? "1" : "0").run();
    return json({ ok: true, enabled: !!b.enabled });
  }

  if (action === "cover_add") {
    const id = await savePhoto(env, "cover", b.photo);
    if (!id) return json({ ok: false, error: "That cover image is invalid or too big." }, 400);
    return json({ ok: true, url: `/api/photo?id=${id}` });
  }

  if (action === "media_start") {
    const mime = String(b.mime || "");
    const kind = MEDIA_MIMES[mime];
    const size = Number(b.size);
    if (!kind) return json({ ok: false, error: "Use an MP3 or M4A for audio, and an MP4 for video." }, 400);
    const max = kind === "audio" ? MAX_AUDIO_BYTES : MAX_VIDEO_BYTES;
    if (!Number.isInteger(size) || size < 1 || size > max) {
      return json({ ok: false, error: `That ${kind} file is too big. Keep it under ${Math.round(max / 1000000)} MB (a short preview is best).` }, 400);
    }
    const res = await env.DB.prepare("INSERT INTO media (mime, size, created_at) VALUES (?, ?, ?)")
      .bind(mime, size, new Date().toISOString()).run();
    return json({ ok: true, id: res.meta.last_row_id, chunk: MEDIA_CHUNK });
  }

  if (action === "media_chunk") {
    const id = Number(b.id), idx = Number(b.idx), data = String(b.data || "");
    if (!Number.isInteger(id) || id < 1 || !Number.isInteger(idx) || idx < 0 || idx > 20 ||
        !data || data.length > 700000 || !/^[A-Za-z0-9+/=]+$/.test(data)) {
      return json({ ok: false, error: "Bad upload piece." }, 400);
    }
    const m = await env.DB.prepare("SELECT id FROM media WHERE id = ?").bind(id).first();
    if (!m) return json({ ok: false, error: "Upload not found." }, 404);
    await env.DB.prepare("INSERT OR REPLACE INTO media_chunks (media_id, idx, data) VALUES (?, ?, ?)").bind(id, idx, data).run();
    return json({ ok: true });
  }

  if (action === "media_finish") {
    const id = Number(b.id);
    const m = await env.DB.prepare("SELECT size FROM media WHERE id = ?").bind(id).first();
    const c = await env.DB.prepare("SELECT COUNT(*) AS n FROM media_chunks WHERE media_id = ?").bind(id).first();
    if (!m || !c || c.n !== Math.ceil(m.size / MEDIA_CHUNK)) {
      if (Number.isInteger(id) && id > 0) await dropAsset(env, `/api/media?id=${id}`);
      return json({ ok: false, error: "The upload was incomplete. Please try again." }, 400);
    }
    return json({ ok: true, url: `/api/media?id=${id}` });
  }

  if (action === "archive_save") {
    const id = b.id == null ? null : Number(b.id);
    const title = clean(b.title, 80);
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.release_date || "")) ? String(b.release_date) : "";
    if (!title || !date) return json({ ok: false, error: "Add a title and a release date." }, 400);
    const year = Number(date.slice(0, 4));
    if (year < 2000 || year > 2100) return json({ ok: false, error: "That release date doesn't look right." }, 400);
    const duration = /^\d{1,2}:\d{2}$/.test(String(b.duration || "")) ? String(b.duration) : "";
    const genre = clean(b.genre, 40), subgenre = clean(b.subgenre, 40), language = clean(b.language, 40);
    const spotify = safeLink(b.spotify);
    const hideAfter = b.hide_after ? 1 : 0;
    for (const u of [b.cover_url, b.audio_url, b.video_url]) {
      if (u != null && u !== "" && !ASSET_URL.test(String(u))) return json({ ok: false, error: "Bad request" }, 400);
    }

    if (id == null) {
      if (!b.cover_url || !b.audio_url) return json({ ok: false, error: "Add a cover image and a preview audio file." }, 400);
      const res = await env.DB.prepare(
        "INSERT INTO archive_tracks (slug, title, release_date, genre, subgenre, language, duration, spotify, cover_url, audio_url, video_url, created_at, hide_after) VALUES ('', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).bind(title, date, genre, subgenre, language, duration, spotify, String(b.cover_url), String(b.audio_url), String(b.video_url || ""), new Date().toISOString(), hideAfter).run();
      return json({ ok: true, id: res.meta.last_row_id });
    }

    if (!Number.isInteger(id) || id < 1) return json({ ok: false, error: "Bad request" }, 400);
    const old = await env.DB.prepare("SELECT * FROM archive_tracks WHERE id = ?").bind(id).first();
    if (!old) return json({ ok: false, error: "That release no longer exists." }, 404);
    const cover = b.cover_url ? String(b.cover_url) : old.cover_url;
    const audio = b.audio_url ? String(b.audio_url) : old.audio_url;
    const video = b.remove_video ? "" : (b.video_url ? String(b.video_url) : (old.video_url || ""));
    await env.DB.prepare(
      "UPDATE archive_tracks SET title = ?, release_date = ?, genre = ?, subgenre = ?, language = ?, duration = ?, spotify = ?, cover_url = ?, audio_url = ?, video_url = ?, hide_after = ? WHERE id = ?"
    ).bind(title, date, genre, subgenre, language, duration, spotify, cover, audio, video, hideAfter, id).run();
    if (cover !== old.cover_url) await dropAsset(env, old.cover_url);
    if (audio !== old.audio_url) await dropAsset(env, old.audio_url);
    if (video !== (old.video_url || "")) await dropAsset(env, old.video_url);
    return json({ ok: true, id });
  }

  if (action === "archive_delete") {
    const id = Number(b.id);
    if (!Number.isInteger(id) || id < 1) return json({ ok: false, error: "Bad request" }, 400);
    const old = await env.DB.prepare("SELECT * FROM archive_tracks WHERE id = ?").bind(id).first();
    await env.DB.prepare("DELETE FROM archive_tracks WHERE id = ?").bind(id).run();
    if (old) for (const u of [old.cover_url, old.audio_url, old.video_url]) await dropAsset(env, u);
    return json({ ok: true });
  }

  return null;
}
