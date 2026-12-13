// Moodle → Notion Sync — background service worker
const NOTION_VERSION = "2022-06-28";
const AUTO_SYNC_MIN_GAP_MS = 30 * 60 * 1000; // auto-sync at most every 30 min
const DEFAULT_INTERVAL_MIN = 180;             // periodic sync every 3 hours unless the user picks another
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getSettings() {
  return chrome.storage.sync.get({
    moodleUrl: "", notionToken: "", notionPageUrl: "",
    databaseTitle: "", databaseId: "", lookbackDays: 7, // databaseTitle is optional: empty = the first database on the page
    courseHorizons: {}, // courseId -> how many days ahead to include (missing = everything)
    courseWatch: {},    // courseId -> { match, exclude, start, weekday, every, delays }: course-page items whose name starts with `match` are handed out one every `every` weeks, beginning with item number `start`, each due on `weekday` (0 = Sunday); `delays` maps an item's name to how many weeks it is postponed
    syncIntervalMin: DEFAULT_INTERVAL_MIN,
  });
}
const moodleBase = (u) => u.trim().replace(/\/+$/, "");
const isMoodleUrl = (url, base) => !!base && (url === base || url.startsWith(base + "/") || url.startsWith(base + "?") || url.startsWith(base + "#"));
// Links from Moodle are only ever used as web links.
const httpUrl = (u) => (/^https?:\/\//i.test(String(u || "")) ? String(u) : "");

async function setStatus(text, ok = true) {
  await chrome.storage.local.set({ status: { text, ok, at: Date.now() } });
}

// ---------------------------------------------------------------- Moodle
// Runs INSIDE a Moodle tab (MAIN world) so it can use M.cfg.sesskey and the user's session.
// Returns timeline events, the enrolled courses, the course-page items of every watched course,
// and which of the `tracked` assignments ({ eventId: { cmid } }) were submitted.
async function fetchMoodleInPage(lookbackDays, watchIds, tracked) {
  const cfg = window.M && window.M.cfg;
  if (!cfg || !cfg.sesskey) return { error: "This tab doesn't look like a Moodle page." };
  const call = async (methodname, args) => {
    const res = await fetch(
      `${cfg.wwwroot}/lib/ajax/service.php?sesskey=${cfg.sesskey}&info=${methodname}`,
      { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
        body: JSON.stringify([{ index: 0, methodname, args }]) }
    );
    const json = await res.json();
    const r = Array.isArray(json) ? json[0] : json;
    if (!r || r.error) throw new Error((r && r.exception && r.exception.message) || (json && json.message) || "Moodle request failed");
    return r.data;
  };
  // Moodle returns names with HTML entities and sometimes markup.
  const decode = (s) => (new DOMParser().parseFromString(String(s || ""), "text/html").documentElement.textContent || "").replace(/\s+/g, " ").trim();

  const now = Math.floor(Date.now() / 1000);
  const events = [];
  try {
    let after = 0;
    for (let page = 0; page < 6; page++) {
      const args = { limitnum: 50, timesortfrom: now - lookbackDays * 86400, limittononsuspendedevents: true };
      if (after) args.aftereventid = after;
      const evs = (await call("core_calendar_get_action_events_by_timesort", args)).events || [];
      for (const e of evs) {
        events.push({
          id: e.id,
          name: e.activityname || e.name,
          eventName: e.name,
          timesort: e.timesort,
          url: e.url || (e.action && e.action.url) || "",
          courseId: (e.course && e.course.id) || null,
          course: (e.course && (e.course.shortname || e.course.fullname)) || "",
          courseFull: (e.course && e.course.fullname) || "",
          modulename: e.modulename || "",
        });
      }
      if (evs.length < 50) break;
      after = evs[evs.length - 1].id;
    }
  } catch (e) {
    return { error: `Moodle: ${e.message} (are you logged in?)` };
  }

  // Moodle drops an assignment from the timeline once it is submitted, but also when it is hidden or deleted.
  // So for each one that disappeared, look for the "submitted" status on its own page (a CSS class, the same in every language).
  const submitted = [];
  const live = new Set(events.map((e) => String(e.id)));
  for (const [id, t] of Object.entries(tracked || {}).filter(([id]) => !live.has(id)).slice(0, 25)) {
    try {
      const res = await fetch(`${cfg.wwwroot}/mod/assign/view.php?id=${t.cmid}`, { credentials: "same-origin" });
      if (!res.ok) continue;
      const doc = new DOMParser().parseFromString(await res.text(), "text/html");
      if (doc.querySelector(".submissionstatussubmitted")) submitted.push(id);
    } catch (e) { /* try again on the next sync */ }
  }

  // Enrolled courses, so courses without any deadline still show up in Settings. Starred ones are listed first there.
  const courses = new Map();
  let coursesError = "";
  const courseStats = {}; // list name -> how many courses Moodle returned, or the error
  for (const classification of ["all", "favourites"]) {
    try {
      const d = await call("core_course_get_enrolled_courses_by_timeline_classification", { classification, limit: 0, offset: 0, sort: "fullname" });
      courseStats[classification] = (d.courses || []).length;
      for (const c of d.courses || []) {
        const prev = courses.get(c.id);
        courses.set(c.id, { id: c.id, fullname: decode(c.fullname), shortname: decode(c.shortname),
          starred: classification === "favourites" || !!c.isfavourite || !!(prev && prev.starred) });
      }
    } catch (e) { coursesError = e.message || String(e); courseStats[classification] = coursesError; }
  }

  // Course-page items (files, links, activities) of watched courses.
  const viaState = async (id) => { // Moodle 4+
    const d = await call("core_courseformat_get_state", { courseid: Number(id) });
    const st = typeof d === "string" ? JSON.parse(d) : d;
    // Page order: sections by number, then each section's own module order.
    const byId = new Map((st.cm || []).map((c) => [String(c.id), c]));
    const order = (st.section || []).slice().sort((a, b) => (a.number || 0) - (b.number || 0)).flatMap((x) => x.cmlist || []).map(String);
    const cms = order.length ? order.map((i) => byId.get(i)).filter(Boolean) : st.cm || [];
    return cms.filter((c) => c.uservisible !== false).map((c) => ({
      id: String(c.id), name: decode(c.name), url: c.url || "", done: c.completionstate === 1 || c.completionstate === 2,
    }));
  };
  const viaHtml = async (id) => { // older Moodle: read the course page itself
    const res = await fetch(`${cfg.wwwroot}/course/view.php?id=${id}`, { credentials: "same-origin" });
    const doc = new DOMParser().parseFromString(await res.text(), "text/html");
    return [...doc.querySelectorAll('li.activity[id^="module-"]')].map((li) => {
      const nameEl = li.querySelector(".instancename");
      const clone = nameEl && nameEl.cloneNode(true);
      if (clone) clone.querySelectorAll(".accesshide").forEach((x) => x.remove());
      const named = li.querySelector("[data-activityname]");
      const link = li.querySelector('a[href*="/mod/"]');
      return { id: li.id.slice(7), name: decode((clone && clone.textContent) || (named && named.dataset.activityname) || ""), url: link ? link.href : "", done: false };
    }).filter((it) => it.name);
  };
  const contents = {};
  for (const id of watchIds || []) {
    try { contents[id] = { items: await viaState(id) }; }
    catch (e1) {
      try { contents[id] = { items: await viaHtml(id) }; }
      catch (e2) { contents[id] = { error: e1.message || String(e1) }; }
    }
  }
  return { events, courses: [...courses.values()], coursesError: courses.size ? "" : coursesError, courseStats, contents, submitted };
}

function waitForTabLoad(tabId, timeoutMs = 30000) {
  return new Promise((resolve) => {
    const done = () => { chrome.tabs.onUpdated.removeListener(listener); clearTimeout(t); resolve(); };
    const listener = (id, info) => { if (id === tabId && info.status === "complete") done(); };
    const t = setTimeout(done, timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function getMoodleData({ allowOpenTab, preferTabId, onlyCourse, listOnly, tracked = {} }) {
  const s = await getSettings();
  if (!s.moodleUrl) throw new Error("Set your Moodle URL in the extension options.");
  const base = moodleBase(s.moodleUrl);

  let tabId = preferTabId, opened = false;
  if (!tabId) {
    const tabs = await chrome.tabs.query({ url: base + "/*" });
    const ready = tabs.find((t) => t.status === "complete") || tabs[0];
    if (ready) tabId = ready.id;
  }
  if (!tabId) {
    if (!allowOpenTab) return null; // nothing to do silently
    const tab = await chrome.tabs.create({ url: base + "/my/", active: false });
    tabId = tab.id; opened = true;
    await waitForTabLoad(tabId);
    await sleep(500);
  }
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId }, world: "MAIN", func: fetchMoodleInPage,
      args: [Number(s.lookbackDays) || 7, listOnly ? [] : onlyCourse ? [String(onlyCourse)] : Object.keys(s.courseWatch || {}).filter((id) => (s.courseWatch[id].match || "").trim()), tracked],
    });
    const out = res && res.result;
    if (!out) throw new Error("Could not read Moodle page.");
    if (out.error) throw new Error(out.error);
    return out;
  } finally {
    if (opened) chrome.tabs.remove(tabId).catch(() => {});
  }
}

// ---------------------------------------------------------------- Notion
async function notion(path, method = "GET", body, attempt = 0) {
  const { notionToken } = await getSettings();
  if (!notionToken) throw new Error("Set your Notion integration token in the extension options.");
  const res = await fetch("https://api.notion.com/v1" + path, {
    method,
    headers: { Authorization: `Bearer ${notionToken.trim()}`, "Notion-Version": NOTION_VERSION, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 429 && attempt < 5) {
    await sleep(1000 * (Number(res.headers.get("Retry-After")) || 1));
    return notion(path, method, body, attempt + 1);
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Notion ${res.status}: ${json.message || res.statusText}`);
  return json;
}

function extractNotionId(url) {
  const m = String(url).replace(/-/g, "").match(/([0-9a-f]{32})(?:\?|#|$)/i) || String(url).replace(/-/g, "").match(/([0-9a-f]{32})/i);
  if (!m) return null;
  const h = m[1].toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

async function resolveDatabase() {
  const s = await getSettings();
  if (s.databaseId) {
    try { return await notion(`/databases/${s.databaseId}`); } catch (e) { /* re-resolve below */ }
  }
  const id = extractNotionId(s.notionPageUrl);
  if (!id) throw new Error("Set a valid Notion page URL in the extension options.");
  // The link might point straight at the database…
  try {
    const db = await notion(`/databases/${id}`);
    await chrome.storage.sync.set({ databaseId: db.id });
    return db;
  } catch (e) { /* …or at the page containing it */ }

  const wanted = String(s.databaseTitle || "").trim().toLowerCase();
  const found = [];
  let cursor;
  do {
    let r;
    try {
      r = await notion(`/blocks/${id}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`);
    } catch (e) {
      if (/Notion 404/.test(e.message)) throw new Error(`Notion can't see the page ${id}. Open that exact page in Notion → ••• → Connections → add your integration. If the table is a linked view of a database on another page, connect that other page too.`);
      throw e;
    }
    for (const b of r.results) if (b.type === "child_database") found.push(b);
    cursor = r.has_more ? r.next_cursor : null;
  } while (cursor);
  if (!found.length) throw new Error("No database found on that Notion page. Did you connect your integration to the page (••• → Connections)?");
  const block = (wanted && found.find((b) => (b.child_database.title || "").trim().toLowerCase() === wanted)) || found[0];
  const db = await notion(`/databases/${block.id}`);
  await chrome.storage.sync.set({ databaseId: db.id });
  return db;
}

// Map the table's columns by type; when there are several of a type, prefer one named "due" / "notes" / "tags".
function detectProps(db) {
  const entries = Object.entries(db.properties);
  const ofType = (t) => entries.filter(([, v]) => v.type === t).map(([k]) => k);
  const pick = (t, pref) => { const c = ofType(t); return c.find((n) => n.trim().toLowerCase() === pref) || c[0] || null; };
  const p = { title: ofType("title")[0], due: pick("date", "due"), notes: pick("rich_text", "notes"), tags: pick("multi_select", "tags"), done: ofType("checkbox").length ? ofType("checkbox")[0] : null };
  if (!p.title) throw new Error("Database has no title column.");
  if (!p.due) throw new Error("Database has no date column for the due date.");
  return p;
}

async function queryAllPages(dbId) {
  const pages = [];
  let cursor;
  do {
    const r = await notion(`/databases/${dbId}/query`, "POST", { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) });
    pages.push(...r.results);
    cursor = r.has_more ? r.next_cursor : null;
  } while (cursor);
  return pages;
}

const GROUP_MARKER = "moodle-group:";

// Reads our hidden markers from the notes column.
// New rows carry "moodle-group:<course>_<date>"; rows from older versions carry "moodle-event:<id>".
function readMarkers(page, props) {
  const out = { group: null, events: [] };
  if (!props.notes) return out;
  const rt = (page.properties[props.notes] && page.properties[props.notes].rich_text) || [];
  const text = rt.map((t) => t.plain_text || "").join("");
  const g = text.match(/moodle-group:(\S+)/);
  if (g) out.group = g[1];
  for (const m of text.matchAll(/moodle-event:(\d+)/g)) out.events.push(m[1]);
  return out;
}
const richPlain = (rt) => (rt || []).map((t) => (t.text ? t.text.content : t.plain_text) || "").join("");

function localDateTime(tsSec) {
  const d = new Date(tsSec * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:00`;
}
const tagName = (s) => s.replace(/,/g, " ").trim().slice(0, 100);

// One group = all tasks of one course that are due on the same (local) day.
function groupEvents(events) {
  const groups = new Map();
  for (const ev of events) {
    const day = localDateTime(ev.timesort).slice(0, 10);
    const courseKey = ev.courseId ? `c${ev.courseId}` : "n" + (ev.course || "none").replace(/\s+/g, "");
    const key = `${courseKey}_${day}`;
    if (!groups.has(key)) groups.set(key, { key, course: ev.course, courseFull: ev.courseFull, events: [] });
    groups.get(key).events.push(ev);
  }
  for (const g of groups.values()) g.events.sort((a, b) => a.timesort - b.timesort);
  return [...groups.values()];
}

function buildGroupProperties(group, props) {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const evs = group.events;
  const first = evs[0];
  const single = evs.length === 1;
  const courseName = group.courseFull || group.course || "Moodle";
  const title = single ? first.name : `${courseName} · ${evs.length} tasks`;
  const out = {
    [props.title]: { title: [{ text: { content: title.slice(0, 2000) } }] },
    [props.due]: { date: { start: localDateTime(first.timesort), time_zone: tz } },
  };
  if (props.notes) {
    const parts = [];
    if (single) {
      if (first.url) parts.push({ text: { content: "Open in Moodle", link: { url: first.url } } });
      const info = [first.courseFull, first.eventName !== first.name ? first.eventName : ""].filter(Boolean).join(" · ");
      if (info) parts.push({ text: { content: (parts.length ? " · " : "") + info } });
    } else {
      const MAX = 30;
      evs.slice(0, MAX).forEach((ev, i) => {
        const time = localDateTime(ev.timesort).slice(11, 16);
        parts.push({ text: { content: (i ? "\n" : "") + "• " } });
        parts.push({ text: { content: ev.name.slice(0, 300), link: ev.url ? { url: ev.url } : null } });
        parts.push({ text: { content: ` (${time})` } });
      });
      if (evs.length > MAX) parts.push({ text: { content: `\n+${evs.length - MAX} more` } });
    }
    parts.push({ text: { content: `${single ? "  " : "\n"}${GROUP_MARKER}${group.key}` }, annotations: { color: "gray" } });
    out[props.notes] = { rich_text: parts };
  }
  if (props.tags && group.course) out[props.tags] = { multi_select: [{ name: tagName(group.course) }] };
  return out;
}

// ---------------------------------------------------------------- Per-course horizon
// End of the local day `days` days from today, so a course+day group is never split.
function horizonEndSec(days) {
  const d = new Date();
  d.setHours(23, 59, 59, 999);
  d.setDate(d.getDate() + days);
  return Math.floor(d.getTime() / 1000);
}

function applyCourseHorizons(events, horizons = {}) {
  const kept = [];
  const hiddenByCourse = {}; // courseId -> { name, days, count, next }
  let hidden = 0;
  for (const ev of events) {
    const days = ev.courseId != null ? Number(horizons[ev.courseId]) : NaN;
    if (horizons[ev.courseId] != null && Number.isFinite(days) && days >= 0 && ev.timesort > horizonEndSec(days)) {
      hidden++;
      const h = hiddenByCourse[ev.courseId] ||= { name: ev.courseFull || ev.course, days, count: 0, next: ev.timesort };
      h.count++; h.next = Math.min(h.next, ev.timesort);
      continue;
    }
    kept.push(ev);
  }
  return { kept, hidden, hiddenByCourse };
}

// Remember every course we've seen so Settings can list them, which ones are starred in Moodle,
// and the item names on the course pages we read (for the preview in Settings).
async function rememberCourses({ events, courses = [], coursesError = "", courseStats = {}, contents = {} }) {
  const { knownCourses = {}, starredCourses = [], courseItems = {} } = await chrome.storage.local.get(["knownCourses", "starredCourses", "courseItems"]);
  for (const ev of events) if (ev.courseId) knownCourses[ev.courseId] = ev.courseFull || ev.course || String(ev.courseId);
  for (const c of courses) if (c.id && c.fullname) knownCourses[c.id] = c.fullname;
  for (const [cid, c] of Object.entries(contents)) if (c.items) courseItems[cid] = c.items.map((it) => it.name);
  await chrome.storage.local.set({
    knownCourses, courseItems, coursesError, courseStats,
    starredCourses: courses.length ? courses.filter((c) => c.starred).map((c) => String(c.id)) : starredCourses,
  });
}

// Any course page you open in Moodle is remembered too, so a course Moodle's own lists leave out can still be set up.
async function learnCourseFromTab(tabId, courseId) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => ((document.querySelector(".page-header-headings h1, #page-header h1, h1") || {}).textContent || document.title || "").replace(/\s+/g, " ").trim(),
    });
    const name = res && res.result;
    if (!name) return;
    const { knownCourses = {}, visitedCourses = [] } = await chrome.storage.local.get(["knownCourses", "visitedCourses"]);
    knownCourses[courseId] = name;
    await chrome.storage.local.set({ knownCourses, visitedCourses: [...new Set([...visitedCourses, String(courseId)])] });
  } catch (e) { /* no access to this tab yet */ }
}

const COURSE_PAGE = /\/course\/view\.php\?(?:[^#]*&)?id=(\d+)/;

// Settings calls this when it opens: pick up course pages that are open right now, and re-read Moodle's course lists.
async function refreshCourses() {
  const s = await getSettings();
  if (!s.moodleUrl) return;
  const tabs = await chrome.tabs.query({ url: moodleBase(s.moodleUrl) + "/*" });
  for (const t of tabs) {
    const m = (t.url || "").match(COURSE_PAGE);
    if (m) await learnCourseFromTab(t.id, m[1]);
  }
  const { courseStats = {} } = await chrome.storage.local.get("courseStats");
  // Open a background Moodle tab only if we have never managed to read the lists.
  const data = await getMoodleData({ allowOpenTab: !Object.keys(courseStats).length, listOnly: true });
  if (data) await rememberCourses(data);
}

// ---------------------------------------------------------------- Watched course items
// For work that has no deadline in Moodle (e.g. exercise sheets uploaded as PDFs, often all at once):
// the course-page items whose name starts with the course's text form a queue, in page order.
// One item is out at a time. Each is due on the course's chosen weekday at 23:59, every 1 or more weeks; the next one arrives the day after.
// Postponing an item moves everything after it too, because the next one waits for its deadline.
const normName = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
const dayStamp = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const stampDate = (stamp, plusDays = 0) => { const [y, m, d] = stamp.split("-").map(Number); return new Date(y, m - 1, d + plusDays); };
const watchRule = (rule) => {
  const wd = Number(rule && rule.weekday);
  return {
    match: normName(rule && rule.match),
    exclude: String((rule && rule.exclude) || "").split(",").map(normName).filter(Boolean), // names containing any of these are left out
    start: Math.max(1, Math.floor(Number(rule && rule.start)) || 1),
    weekday: rule && rule.weekday != null && wd >= 0 && wd <= 6 ? Math.floor(wd) : new Date().getDay(),
    every: Math.max(1, Math.floor(Number(rule && rule.every)) || 1),
    delayOf: (name) => Math.max(0, Math.floor(Number(((rule && rule.delays) || {})[normName(name)])) || 0),
  };
};

async function watchedEvents({ contents, courseWatch, courses, events, lookbackDays }) {
  let { watchState = {}, watchItems = {} } = await chrome.storage.local.get(["watchState", "watchItems"]);
  const now = Math.floor(Date.now() / 1000);
  const today = dayStamp(new Date());
  const names = {}; // courseId -> { short, full }
  for (const ev of events) if (ev.courseId) names[ev.courseId] = { short: ev.course, full: ev.courseFull };
  for (const c of courses) names[c.id] = { short: c.shortname || c.fullname, full: c.fullname };
  const watchInfo = {};

  for (const cid of Object.keys(watchState)) if (!watchRule(courseWatch[cid]).match) delete watchState[cid];
  for (const [cid, raw] of Object.entries(courseWatch)) {
    const { match, exclude, start, weekday, every, delayOf } = watchRule(raw);
    const c = contents[cid];
    if (!match || !c) continue;
    if (c.error) { watchInfo[cid] = { error: c.error }; continue; }
    const hits = c.items.filter((it) => { const n = normName(it.name); return n.startsWith(match) && !exclude.some((x) => n.includes(x)); });
    const key = `v3|${match}|${exclude.join(",")}|${start}|${weekday}`; // version prefix: schedules saved by earlier versions are rebuilt once
    let st = watchState[cid];
    if (!st || st.key !== key) {
      // New or changed rule: start at item number `start`. Items already handed out stay as they are.
      st = { key, skipped: hits.slice(0, start - 1).map((it) => it.id), released: [], lastDue: "" };
    }
    // The latest item handed out follows its delay setting; earlier ones are history.
    const latest = hits.filter((it) => watchItems[it.id]).sort((a, b) => watchItems[b.id].timesort - watchItems[a.id].timesort)[0];
    if (latest) {
      const w = watchItems[latest.id];
      const change = delayOf(latest.name) - (w.delay || 0);
      if (change) {
        const due = new Date(w.timesort * 1000);
        due.setDate(due.getDate() + change * 7);
        w.timesort = Math.floor(due.getTime() / 1000);
        w.delay = delayOf(latest.name);
        if (st.released.includes(latest.id)) st.lastDue = dayStamp(due);
      }
    }
    const passed = new Set([...st.skipped, ...st.released]);
    const queue = hits.filter((it) => !passed.has(it.id));
    // Hand out the next item once the previous one's deadline has passed (or right away if nothing is pending).
    // So an exercise uploaded later simply joins the queue, and a long gap never dumps several at once.
    while (queue.length && (!st.lastDue || today > st.lastDue)) {
      const it = queue.shift();
      if (watchItems[it.id]) { // handed out before the rule changed: it keeps its row and its deadline
        st.released.push(it.id);
        st.lastDue = dayStamp(new Date(watchItems[it.id].timesort * 1000));
        continue;
      }
      if (it.done) { st.skipped.push(it.id); continue; } // already marked done in Moodle
      let ahead = ((weekday - new Date().getDay() + 6) % 7) + 1; // next occurrence of the weekday, 1–7 days away
      if (ahead < 3) ahead += 7;                                  // …but never less than 3 days to do it
      if (every > 1 && st.lastDue) { // keep the rhythm: a whole number of rounds after the previous deadline
        const weeks = () => Math.round((stampDate(today, ahead) - stampDate(st.lastDue)) / (7 * 86400000));
        while (weeks() < 1 || weeks() % every) ahead += 7;
      }
      const delay = delayOf(it.name);
      const due = stampDate(today, ahead + delay * 7);
      st.lastDue = dayStamp(due);
      due.setHours(23, 59, 0, 0);
      watchItems[it.id] = { courseId: Number(cid), timesort: Math.floor(due.getTime() / 1000), delay };
      st.released.push(it.id);
    }
    // Leftovers from an earlier version of this rule (another starting item, say) are no longer ours to show.
    for (const [id, it] of Object.entries(watchItems)) if (String(it.courseId) === String(cid) && !st.released.includes(id)) delete watchItems[id];
    for (const it of hits) if (watchItems[it.id]) Object.assign(watchItems[it.id], { name: it.name, url: it.url });
    watchState[cid] = st;
    const nextAt = stampDate(st.lastDue || today, 1);
    const current = hits.find((it) => it.id === st.released[st.released.length - 1]);
    watchInfo[cid] = { current: current && st.lastDue >= today ? current.name : "", matched: hits.length, left: queue.length, next: queue.length ? queue[0].name : "", nextAt: nextAt.getTime() };
  }

  const out = [];
  for (const [id, it] of Object.entries(watchItems)) {
    if (it.timesort < now - 60 * 86400) { delete watchItems[id]; continue; }
    const n = names[it.courseId];
    if (n) { it.course = n.short || it.course; it.courseFull = n.full || it.courseFull; }
    if (it.timesort < now - lookbackDays * 86400) continue;
    out.push({ id: "w" + id, name: it.name, eventName: it.name, timesort: it.timesort, url: it.url || "",
      courseId: it.courseId, course: it.course || "", courseFull: it.courseFull || "", modulename: "" });
  }
  await chrome.storage.local.set({ watchState, watchItems, watchInfo });
  return { events: out, watchInfo };
}

// ---------------------------------------------------------------- Sync
let syncing = null;
function runSync(opts) {
  if (!syncing) syncing = doSync(opts).finally(() => { syncing = null; });
  return syncing;
}

async function doSync({ allowOpenTab = false, preferTabId } = {}) {
  try {
    // Assignments that have a row in Notion: event id -> { cmid, timesort }
    let { trackedAssigns = {} } = await chrome.storage.local.get("trackedAssigns");
    const data = await getMoodleData({ allowOpenTab, preferTabId, tracked: trackedAssigns });
    if (data === null) return { skipped: true };
    const allEvents = data.events;
    await rememberCourses(data);
    const { courseHorizons, courseWatch, lookbackDays } = await getSettings();
    const { kept, hidden, hiddenByCourse } = applyCourseHorizons(allEvents, courseHorizons);
    const watched = await watchedEvents({
      contents: data.contents || {}, courseWatch: courseWatch || {}, courses: data.courses || [],
      events: allEvents, lookbackDays: Number(lookbackDays) || 7,
    });
    const events = [...kept, ...watched.events].map((e) => ({ ...e, url: httpUrl(e.url) }));
    const watchErrors = Object.values(watched.watchInfo).filter((i) => i.error).length;
    const db = await resolveDatabase();
    const props = detectProps(db);
    const pages = await queryAllPages(db.id);

    const groupPages = new Map(); // group key -> page
    const eventPages = new Map(); // legacy event id -> page
    for (const pg of pages) {
      const m = readMarkers(pg, props);
      if (m.group) groupPages.set(m.group, pg);
      else for (const id of m.events) eventPages.set(id, pg);
    }
    let { syncedIds = [], groupIds = {} } = await chrome.storage.local.get(["syncedIds", "groupIds"]);
    // No rows of ours left in the table (e.g. you cleared it) → start fresh instead of skipping everything.
    if (!groupPages.size && !eventPages.size) { syncedIds = []; groupIds = {}; }
    const synced = new Set(syncedIds);
    const archived = new Set();

    let created = 0, updated = 0, merged = 0, skipped = 0, completed = 0;
    const groups = groupEvents(events);
    const liveKeys = new Set(groups.map((g) => g.key));
    const liveIds = new Set(events.map((e) => String(e.id)));
    const oldKeyOf = new Map(); // event id -> the group it was in on the previous sync
    for (const [k, ids] of Object.entries(groupIds)) for (const id of ids) oldKeyOf.set(id, k);
    const reused = new Set(); // old group keys whose row moved to a new date
    for (const group of groups) {
      const ids = group.events.map((e) => String(e.id));
      const properties = buildGroupProperties(group, props);
      const legacy = [...new Map(ids.map((id) => eventPages.get(id)).filter(Boolean).map((p) => [p.id, p])).values()]
        .filter((p) => !archived.has(p.id));
      let page = groupPages.get(group.key);
      let prevIds = new Set(groupIds[group.key] || []);

      // Tasks whose deadline moved to another day: their row still sits under the old date.
      const oldKeys = [...new Set(ids.map((id) => oldKeyOf.get(id)))].filter((k) => k && k !== group.key && groupPages.has(k));
      const vacated = oldKeys.filter((k) => !liveKeys.has(k) && !reused.has(k));
      if (!page && vacated.length) {
        const k = vacated.shift();
        page = groupPages.get(k);
        prevIds = new Set(groupIds[k]);
        reused.add(k);
      }

      if (!page && legacy.length) {
        // Migrate: reuse one old per-task row (keeps its checkbox), trash the rest.
        page = legacy[0];
        legacy.forEach((p) => readMarkers(p, props).events.forEach((id) => prevIds.add(id)));
      }

      if (page) {
        for (const l of legacy) {
          if (l.id === page.id) continue;
          await notion(`/pages/${l.id}`, "PATCH", { archived: true });
          archived.add(l.id); merged++; await sleep(350);
        }
        for (const k of vacated) { // the whole old row joined this one
          if (!groupIds[k].every((id) => ids.includes(id))) continue;
          await notion(`/pages/${groupPages.get(k).id}`, "PATCH", { archived: true });
          reused.add(k); merged++; await sleep(350);
        }
        const cur = page.properties;
        const curTitle = richPlain(cur[props.title].title);
        const curDue = cur[props.due].date && cur[props.due].date.start;
        const curNotes = props.notes ? richPlain(cur[props.notes].rich_text) : "";
        const wantNotes = props.notes ? richPlain(properties[props.notes].rich_text) : "";
        const dueChanged = !curDue || Math.abs(Date.parse(curDue) - group.events[0].timesort * 1000) > 60000;
        const newIds = ids.filter((id) => !prevIds.has(id));
        if (curTitle !== richPlain(properties[props.title].title) || dueChanged || curNotes !== wantNotes || newIds.length) {
          const patch = { ...properties };
          if (props.done && newIds.length && prevIds.size) patch[props.done] = { checkbox: false }; // new task joined → not done anymore
          await notion(`/pages/${page.id}`, "PATCH", { properties: patch });
          updated++; await sleep(350);
        }
      } else if (!oldKeys.length && ids.every((id) => synced.has(id))) {
        skipped++; // you deleted it in Notion — don't bring it back
      } else {
        if (props.done) properties[props.done] = { checkbox: false };
        await notion("/pages", "POST", { parent: { database_id: db.id }, properties });
        created++; await sleep(350);
      }
      ids.forEach((id) => synced.add(id));
      groupIds[group.key] = ids;
    }

    for (const k of reused) delete groupIds[k];

    // Tick the rows whose tasks were all submitted in Moodle. Each row is ticked once, so unticking it by hand sticks.
    const submitted = new Set(data.submitted || []);
    for (const [k, ids] of Object.entries(groupIds)) {
      if (!props.done || liveKeys.has(k) || !ids.length || !ids.every((id) => submitted.has(id))) continue;
      const page = groupPages.get(k);
      if (page && !page.properties[props.done].checkbox) {
        await notion(`/pages/${page.id}`, "PATCH", { properties: { [props.done]: { checkbox: true } } });
        completed++; await sleep(350);
      }
      ids.forEach((id) => delete trackedAssigns[id]);
    }
    for (const e of kept) {
      const cm = e.modulename === "assign" && String(e.url).match(/\/mod\/assign\/view\.php\?(?:[^#]*&)?id=(\d+)/);
      if (cm) trackedAssigns[e.id] = { cmid: cm[1], timesort: e.timesort };
    }
    const inRows = new Set(Object.values(groupIds).flat());
    const trackFrom = Date.now() / 1000 - ((Number(lookbackDays) || 7) + 7) * 86400;
    for (const [id, t] of Object.entries(trackedAssigns)) if (!inRows.has(id) || (!liveIds.has(id) && t.timesort < trackFrom)) delete trackedAssigns[id];

    // Forget groups older than 60 days.
    const cutoff = localDateTime(Date.now() / 1000 - 60 * 86400).slice(0, 10);
    for (const k of Object.keys(groupIds)) if ((k.split("_").pop() || "") < cutoff) delete groupIds[k];

    const upcoming = [...events].sort((a, b) => a.timesort - b.timesort).map((e) => ({
      id: e.id, name: e.name, eventName: e.eventName, timesort: e.timesort, url: e.url,
      courseId: e.courseId, course: e.course, courseFull: e.courseFull,
    }));
    await chrome.storage.local.set({
      syncedIds: [...synced].slice(-2000), groupIds, trackedAssigns, lastSyncAt: Date.now(), upcoming,
      lastSync: { at: Date.now(), fetched: allEvents.length, total: events.length, rows: groups.length, created, updated, completed, skipped, hidden, hiddenByCourse },
    });
    const msg = `Synced ${events.length} Moodle item(s) into ${groups.length} row(s): ${created} new, ${updated} updated` +
      (completed ? `, ${completed} marked done (submitted in Moodle)` : "") +
      (merged ? `, ${merged} duplicate row(s) merged (moved to Notion trash)` : "") +
      (skipped ? `, ${skipped} skipped (deleted in Notion)` : "") +
      (hidden ? `, ${hidden} hidden (beyond a course's days-ahead limit)` : "") + "." +
      (watchErrors ? ` Couldn't read ${watchErrors} tracked course page(s); see Settings.` : "");
    await setStatus(msg, true);
    return { ok: true, message: msg };
  } catch (e) {
    await setStatus(e.message || String(e), false);
    return { ok: false, message: e.message || String(e) };
  }
}

// ---------------------------------------------------------------- Triggers
async function scheduleAlarm() {
  const { syncIntervalMin } = await getSettings();
  await chrome.alarms.create("periodic-sync", { periodInMinutes: Math.max(30, Number(syncIntervalMin) || DEFAULT_INTERVAL_MIN) });
}
chrome.runtime.onInstalled.addListener(() => {
  scheduleAlarm();
  chrome.runtime.openOptionsPage();
});
chrome.runtime.onStartup.addListener(scheduleAlarm);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "sync" && changes.syncIntervalMin) scheduleAlarm();
});
chrome.alarms.onAlarm.addListener((a) => { if (a.name === "periodic-sync") runSync({ allowOpenTab: false }); });

// Auto-sync whenever you open Moodle (throttled).
chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (info.status !== "complete" || !tab.url) return;
  const s = await getSettings();
  if (!s.moodleUrl || !isMoodleUrl(tab.url, moodleBase(s.moodleUrl))) return;
  const coursePage = tab.url.match(COURSE_PAGE);
  if (coursePage) learnCourseFromTab(tabId, coursePage[1]);
  if (!s.notionToken) return;
  const { lastSyncAt = 0 } = await chrome.storage.local.get("lastSyncAt");
  if (Date.now() - lastSyncAt < AUTO_SYNC_MIN_GAP_MS) return;
  runSync({ preferTabId: tabId });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || sender.id !== chrome.runtime.id) return; // only this extension's own pages
  if (msg.type === "sync") { runSync({ allowOpenTab: true }).then(sendResponse); return true; }
  if (msg.type === "resetMemory") {
    chrome.storage.local.remove(["syncedIds", "groupIds"]).then(() => runSync({ allowOpenTab: true })).then(sendResponse);
    return true;
  }
  if (msg.type === "courses") {
    refreshCourses().then(() => sendResponse({ ok: true }), (e) => sendResponse({ ok: false, message: e.message || String(e) }));
    return true;
  }
  if (msg.type === "peek") { // Settings asks for the item names on one course page
    (async () => {
      try {
        const courseId = String(msg.courseId || "").replace(/\D/g, "");
        if (!courseId) throw new Error("Unknown course.");
        const data = await getMoodleData({ allowOpenTab: true, onlyCourse: courseId });
        await rememberCourses(data);
        const c = data.contents[courseId];
        if (!c || c.error) throw new Error((c && c.error) || "Could not read the course page.");
        sendResponse({ ok: true, items: c.items.map((it) => it.name) });
      } catch (e) { sendResponse({ ok: false, message: e.message || String(e) }); }
    })();
    return true;
  }
  if (msg.type === "test") {
    (async () => {
      try {
        await chrome.storage.sync.set({ databaseId: "" });
        const db = await resolveDatabase();
        const p = detectProps(db);
        const title = (db.title || []).map((t) => t.plain_text).join("") || "(untitled)";
        sendResponse({ ok: true, message: `Found "${title}". Columns → task: ${p.title}, due: ${p.due}, notes: ${p.notes || "—"}, tags: ${p.tags || "—"}, checkbox: ${p.done === null ? "—" : (p.done || "(unnamed)")}` });
      } catch (e) { sendResponse({ ok: false, message: e.message }); }
    })();
    return true;
  }
});
