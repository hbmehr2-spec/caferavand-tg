// ADR 1019 (phase 1): collects the recent posts of public Telegram channels from the PUBLIC web preview `https://t.me/s/<channel>`.
// Runs on a GitHub Actions runner (outside Iran), NOT on the Iranian VPS and NOT on Cloudflare. No dependencies; Node 18+.
//
// Output (one folder, published by the workflow to a `data` branch):
//   <channel>.json : { channel, title (display name, ADR 1035), fetchedAt, backfillDone, posts: [{ id, t, v, x, h }] }   newest first
//     id = Telegram post number, t = ISO time, v = views (number|null), x = text cut at MAX_TEXT chars, h = ALL hashtags of the full text
//   index.json     : { generatedAt, keepDays, channels: [{ channel, title, ok, count, newestId, newestT, backfillDone, error? }] }
// The symbol matching is NOT done here: the VPS has the catalog and can improve its rules without refetching (phase 2).
//
// The channel list comes from the owner's admin dashboard through the public route `GET <api>/v1/tg-channels/public` (--channels-url or
// CHANNELS_URL); `channels.json` is only the fallback and holds `keepDays` and `onlyHashtagged`. A channel that left the list has its file removed.
// `onlyHashtagged` (default true): only posts with at least one hashtag are kept, because the symbol page looks for hashtags (symbol,
// index, industry...). This keeps hundreds of channels small. Set it to false in channels.json to keep every post that has text.
// A run stops starting new work after --budget-min minutes (default 35) and goes through the channels least recently fetched first,
// so a list of hundreds is completed over a few runs.
//
// How it walks: newest page first, then `?before=<smallest id>` pages back until it meets a post it already has (catch-up),
// then, if the 3-month backfill is not finished, keeps going back until keepDays or the end of the channel. A run stops at MAX_PAGES
// pages per channel, so a busy channel is completed over a few runs. A failed channel keeps its old file untouched.
//
// NOT verified against the live site from the build machine: the HTML class names below come from the public preview as known
// at the time of writing. The workflow prints counts per channel, so a change on Telegram's side shows up as «posts=0».
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_TEXT = 700;
const NAME_RE = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;
const UA = "Mozilla/5.0 (compatible; CafeRavandCollector/1)";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return ENT[e.toLowerCase()] ?? m;
  });
}

export function htmlToText(html) {
  const t = html.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|blockquote|pre)>/gi, "\n").replace(/<[^>]*>/g, "");
  return decodeEntities(t).replace(/[ \t\u00a0]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function parseViews(s) {
  const m = /^\s*([\d.,]+)\s*([KkMm]?)\s*$/.exec(s ?? "");
  if (!m) return null;
  const n = parseFloat(m[1].replace(/,/g, ""));
  if (!Number.isFinite(n)) return null;
  return Math.round(n * (m[2] ? (m[2].toLowerCase() === "k" ? 1e3 : 1e6) : 1));
}

export function hashtags(text) {
  const out = new Set();
  for (const m of text.matchAll(/#([\p{L}\p{N}_\u200c]{2,40})/gu)) out.add(m[1]);
  return [...out];
}

// The channel's display name (ADR 1035) from the preview header: <div class="tgme_channel_info_header_title"><span dir="auto">NAME</span></div>.
// Not verified against the live site (like the other class names); null when not found, and the old name is kept.
export function parseTitle(html) {
  const m = /<div class="tgme_channel_info_header_title"[^>]*>([\s\S]*?)<\/div>/.exec(html);
  if (!m) return null;
  const t = htmlToText(m[1]).replace(/\s+/g, " ").trim();
  return t ? t.slice(0, 80) : null;
}

// ids = EVERY message number on the page (media-only ones too, they drive the paging); posts = only those with text.
export function parsePage(html) {
  const ids = [];
  const posts = [];
  const parts = html.split(/<div class="tgme_widget_message_wrap/).slice(1);
  for (const chunk of parts) {
    const dp = /data-post="[^"\/]+\/(\d+)"/.exec(chunk);
    if (!dp) continue;
    const id = Number(dp[1]);
    ids.push(id);
    const start = /<div class="tgme_widget_message_text js-message_text"[^>]*>/.exec(chunk);
    if (!start) continue; // photo/video/sticker without text (a reply preview uses js-message_reply_text and is skipped on purpose)
    const rest = chunk.slice(start.index + start[0].length);
    const end = rest.indexOf("</div>");
    const full = htmlToText(end < 0 ? rest : rest.slice(0, end));
    if (!full) continue;
    const tm = /<time[^>]*datetime="([^"]+)"/.exec(chunk);
    const vm = /<span class="tgme_widget_message_views">([^<]*)<\/span>/.exec(chunk);
    posts.push({
      id,
      t: tm ? tm[1] : null,
      v: vm ? parseViews(vm[1]) : null,
      x: full.length > MAX_TEXT ? full.slice(0, MAX_TEXT - 1) + "…" : full,
      h: hashtags(full),
    });
  }
  return { ids, posts };
}

export async function fetchPage(channel, before, { timeoutMs = 20000, tries = 3 } = {}) {
  const url = `https://t.me/s/${channel}` + (before ? `?before=${before}` : "");
  let lastErr = "";
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA, "Accept-Language": "fa,en;q=0.8" }, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
      if (res.status === 200) return await res.text();
      lastErr = `HTTP ${res.status}`;
      if (res.status === 429) await sleep(Math.min(60, Number(res.headers.get("retry-after")) || 20) * 1000);
      else if (res.status >= 400 && res.status < 500) break; // 404 / 403 will not get better
    } catch (e) {
      lastErr = String(e && e.message ? e.message : e);
      await sleep(2000);
    }
  }
  throw new Error(lastErr || "fetch failed");
}

// existing = the channel file's content (or null). Returns the new file content; throws when the very first page fails or shows no posts.
export async function collectChannel(channel, existing, opts = {}) {
  const { now = Date.now(), keepDays = 183, maxPages = 150, gapMs = 800, getPage = fetchPage, onlyHashtagged = false, deadline = Infinity } = opts;
  const cutoff = now - keepDays * 86400000;
  let byId = new Map((existing?.posts ?? []).map((p) => [p.id, p]));
  const storedMax = byId.size ? Math.max(...byId.keys()) : 0;
  const knownMax = Math.max(storedMax, Number(existing?.newestSeen) || 0);
  let seenMax = knownMax;
  let seenMin = Number(existing?.oldestSeen) || (byId.size ? Math.min(...byId.keys()) : Infinity);
  let runMin = Infinity;
  const fetched = new Map();
  let pages = 0;
  let backfillDone = existing?.backfillDone === true;
  let title = null;
  const keep = (p) => !onlyHashtagged || p.h.length > 0;

  const walk = async (startBefore, stopOnKnown, useDeadline) => {
    let before = startBefore;
    while (pages < maxPages) {
      if (pages > 0) {
        if (useDeadline && Date.now() > deadline) return "budget";
        await sleep(gapMs);
      }
      const html = await getPage(channel, before);
      pages++;
      if (title === null) title = parseTitle(html);
      const { ids, posts } = parsePage(html);
      if (ids.length === 0) {
        if (pages === 1) throw new Error("no posts on the preview (private channel, or the web preview is off)");
        return "end";
      }
      for (const p of posts) if (keep(p)) { byId.set(p.id, p); fetched.set(p.id, p); }
      const minId = Math.min(...ids);
      seenMax = Math.max(seenMax, ...ids);
      seenMin = Math.min(seenMin, minId);
      runMin = Math.min(runMin, minId);
      if (before && minId >= before) return "stuck";
      const times = posts.map((p) => Date.parse(p.t ?? "")).filter(Number.isFinite);
      if (times.length && Math.min(...times) < cutoff) return "cutoff";
      if (stopOnKnown && knownMax && minId <= knownMax) return "known";
      if (minId <= 1) return "end";
      before = minId;
    }
    return "pages";
  };

  const a = await walk(undefined, true, false); // catch-up (never stopped by the budget, so no hole is left); a first-page failure throws
  if (a === "pages" && existing?.posts?.length) {
    // The channel moved on by more than one run can walk: what we hold is cut off from the new posts by a hole. Start over from what we just read.
    byId = new Map(fetched);
    seenMin = runMin;
    backfillDone = false;
  } else if (a === "cutoff" || a === "end") backfillDone = true;
  else if (a === "pages") backfillDone = false;
  else if (!backfillDone) {
    try {
      const b = await walk(Number.isFinite(seenMin) ? seenMin : undefined, false, true);
      backfillDone = b === "cutoff" || b === "end";
    } catch { backfillDone = false; } // keep what we got; the next run continues
  }

  const posts = [...byId.values()]
    .filter((p) => { const ms = Date.parse(p.t ?? ""); return !Number.isFinite(ms) || ms >= cutoff; })
    .sort((x, y) => y.id - x.id);
  return { channel, title: title ?? existing?.title ?? null, fetchedAt: new Date(now).toISOString(), backfillDone, newestSeen: seenMax || null, oldestSeen: Number.isFinite(seenMin) ? seenMin : null, posts, pages };
}

async function readJson(file) {
  try { return JSON.parse(await fs.readFile(file, "utf8")); } catch { return null; }
}

// The owner's list, from the admin dashboard through the public route. Throws on any problem (the caller falls back).
export async function loadChannelList(url, { timeoutMs = 20000 } = {}) {
  const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  const body = await res.json();
  if (!body || !Array.isArray(body.channels)) throw new Error("unexpected answer");
  return body.channels;
}

export async function run({ configPath, outDir, listUrl = "", loadList = loadChannelList, now = Date.now(), getPage = fetchPage, gapMs = 800, budgetMs = 35 * 60000 }) {
  const startedAt = Date.now();
  const deadline = startedAt + budgetMs;
  const cfg = (await readJson(configPath)) ?? {};
  const keepDays = Number.isInteger(cfg.keepDays) && cfg.keepDays > 0 && cfg.keepDays <= 190 ? cfg.keepDays : 183; // ADR 1053: six months
  const onlyHashtagged = cfg.onlyHashtagged !== false;
  const clean = (list) => {
    const seen = new Set();
    const out = [];
    for (const c of list ?? []) {
      if (typeof c !== "string" || !NAME_RE.test(c) || seen.has(c.toLowerCase())) continue;
      seen.add(c.toLowerCase());
      out.push(c);
    }
    return out;
  };
  let channels = [];
  let fromList = false;
  if (listUrl) {
    try {
      channels = clean(await loadList(listUrl));
      fromList = channels.length > 0; // an empty answer is never trusted to delete everything
      if (!fromList) console.log("channel list: empty answer — using channels.json and keeping every file");
    } catch (e) {
      console.log(`channel list: could not be read (${String(e && e.message ? e.message : e)}) — using channels.json and keeping every file`);
    }
  }
  if (!fromList) {
    channels = clean(cfg.channels);
    console.log(`WARNING: the channel list from the dashboard was NOT used; only the ${channels.length} channel(s) of channels.json are collected (ADR 1053). Set the repo variable CHANNELS_URL.`);
  }
  await fs.mkdir(outDir, { recursive: true });

  if (fromList) {
    const keepNames = new Set(channels.map((c) => c.toLowerCase()));
    for (const f of await fs.readdir(outDir)) {
      if (f === "index.json" || !f.endsWith(".json")) continue;
      if (!keepNames.has(f.slice(0, -5).toLowerCase())) { await fs.rm(path.join(outDir, f), { force: true }); console.log(`${f}: not in the list any more — removed`); }
    }
  }

  const olds = new Map();
  for (const channel of channels) olds.set(channel, await readJson(path.join(outDir, `${channel}.json`)));
  // Least recently fetched first (never fetched = first), so a long list is finished over a few runs.
  const order = [...channels].sort((x, y) => String(olds.get(x)?.fetchedAt ?? "").localeCompare(String(olds.get(y)?.fetchedAt ?? "")));
  const entries = new Map();
  for (const channel of order) {
    const file = path.join(outDir, `${channel}.json`);
    const old = olds.get(channel);
    const oldEntry = { channel, title: old?.title ?? null, ok: true, count: old?.posts?.length ?? 0, newestId: old?.posts?.[0]?.id ?? null, newestT: old?.posts?.[0]?.t ?? null, backfillDone: old?.backfillDone === true };
    if (Date.now() > deadline) { entries.set(channel, { ...oldEntry, skipped: true }); continue; }
    try {
      const res = await collectChannel(channel, old, { now, keepDays, getPage, gapMs, onlyHashtagged, deadline });
      const { pages, ...saved } = res;
      await fs.writeFile(file, JSON.stringify(saved));
      entries.set(channel, { channel, title: saved.title ?? null, ok: true, count: saved.posts.length, newestId: saved.posts[0]?.id ?? null, newestT: saved.posts[0]?.t ?? null, backfillDone: saved.backfillDone });
      console.log(`${channel}: posts=${saved.posts.length} pages=${pages} backfillDone=${saved.backfillDone}`);
    } catch (e) {
      const err = String(e && e.message ? e.message : e);
      entries.set(channel, { ...oldEntry, ok: false, error: err });
      console.log(`${channel}: FAILED (${err}) — old file kept`);
    }
    await sleep(gapMs);
  }
  const index = { generatedAt: new Date(now).toISOString(), keepDays, onlyHashtagged, channels: channels.map((c) => entries.get(c)) };
  await fs.writeFile(path.join(outDir, "index.json"), JSON.stringify(index));
  const skipped = index.channels.filter((c) => c.skipped).length;
  console.log(`done: channels=${index.channels.length} failed=${index.channels.filter((c) => !c.ok).length} skippedByBudget=${skipped}`);
  return index;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : d; };
  const idx = await run({
    configPath: arg("--config", "channels.json"),
    outDir: arg("--out", "out"),
    listUrl: arg("--channels-url", process.env.CHANNELS_URL ?? ""),
    budgetMs: (Number(arg("--budget-min", process.env.BUDGET_MIN ?? "35")) || 35) * 60000,
  });
  if (idx.channels.length && idx.channels.every((c) => !c.ok)) process.exitCode = 1; // every channel failed: make the run red
}
