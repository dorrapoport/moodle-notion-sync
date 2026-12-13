const $ = (id) => document.getElementById(id);
const DAY = 86400000;
const VIEWS = ["sync", "tasks", "settings"];

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
const icon = (name) => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;

// ---------------------------------------------------------------- Navigation
const tabs = [...document.querySelectorAll("nav [data-go]")];
function go(view, focus) {
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === "view-" + view));
  const idx = Math.max(0, tabs.findIndex((b) => b.dataset.go === view));
  $("lens").style.transform = `translateX(${idx * 100}%)`;
  tabs.forEach((b) => {
    const on = b.dataset.go === view;
    b.setAttribute("aria-selected", String(on));
    b.tabIndex = on ? 0 : -1;
    if (on && focus) b.focus();
  });
  document.querySelector("main").scrollTop = 0;
  try { localStorage.setItem("tab", view); } catch {}
  if (view === "tasks") renderTasks();
  if (view === "settings") { renderCourses(); loadForm(); refreshCourseList(); }
}
tabs.forEach((b) => b.addEventListener("click", () => go(b.dataset.go)));
document.querySelector("nav").addEventListener("keydown", (e) => {
  const i = tabs.findIndex((b) => b.getAttribute("aria-selected") === "true");
  const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
  if (!step) return;
  e.preventDefault();
  go(tabs[(i + step + tabs.length) % tabs.length].dataset.go, true);
});

// ---------------------------------------------------------------- Sync view
function ago(ms) {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} hour${h > 1 ? "s" : ""} ago`;
  const d = Math.round(h / 24);
  return `${d} day${d > 1 ? "s" : ""} ago`;
}

async function renderStatus() {
  const { status, lastSync } = await chrome.storage.local.get(["status", "lastSync"]);
  if (!status) return;
  const ok = status.ok;
  const at = (ok && lastSync ? lastSync.at : status.at) || Date.now();

  $("pill").className = "pill " + (ok ? "ok" : "err");
  $("pillText").textContent = ok ? "Connected" : "Needs attention";
  $("statusBadge").className = "status-icon " + (ok ? "ok" : "err");
  $("statusBadge").innerHTML = icon(ok ? "check" : "alert");
  $("statusTitle").textContent = ok ? "Moodle connected" : "Sync needs attention";
  $("statusSub").textContent = `Last synced ${ago(at)}`;
  $("statusErr").textContent = ok ? "" : status.text || "";

  const stats = $("statusStats");
  stats.textContent = "";
  const notes = $("hiddenNotes");
  notes.hidden = true;
  if (!ok || !lastSync) return;

  const hidden = Object.values(lastSync.hiddenByCourse || {});
  const parts = [["Added", lastSync.created], ["Updated", lastSync.updated], ["Skipped", lastSync.skipped]];
  if (lastSync.completed) parts.push(["Done", lastSync.completed]);
  if (lastSync.hidden && !hidden.length) parts.push(["Hidden", lastSync.hidden]);
  for (const [k, v] of parts) {
    const s = el("span", "stat", k + " ");
    s.appendChild(el("b", null, String(v)));
    stats.appendChild(s);
  }
  if (lastSync.fetched === 0) $("statusErr").textContent = "Moodle returned no upcoming items.";

  if (hidden.length) {
    const total = hidden.reduce((n, h) => n + h.count, 0);
    $("hiddenSummary").textContent = `${total} hidden by course limits`;
    const list = $("hiddenList");
    list.textContent = "";
    for (const h of hidden) {
      const next = new Date(h.next * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" });
      const row = el("div", "hn");
      row.append(Object.assign(el("bdi", null, h.name), { dir: "auto" }), `${h.count} due after ${h.days} days · next on ${next}`);
      list.appendChild(row);
    }
    notes.hidden = false;
  }
}

let busy = false;
function setSyncing(on) {
  document.body.classList.toggle("syncing", on);
  $("hero").classList.toggle("syncing", on);
  for (const b of [$("syncBtn"), $("refreshBtn")]) { b.disabled = on; b.classList.toggle("spin", on); }
  $("syncBtn").querySelector("span").textContent = on ? "Syncing…" : "Sync Now";
  if (on) { $("pill").className = "pill"; $("pillText").textContent = "Syncing…"; }
}
async function sync() {
  if (busy) return;
  busy = true;
  setSyncing(true);
  try { await chrome.runtime.sendMessage({ type: "sync" }); } finally {
    busy = false;
    setSyncing(false);
    await renderStatus();
    renderTasks();
    renderCourses();
  }
}
$("syncBtn").addEventListener("click", sync);
$("refreshBtn").addEventListener("click", sync);

chrome.storage.sync.get({ syncIntervalMin: 180 }).then(({ syncIntervalMin }) => {
  const sel = $("interval");
  if (![...sel.options].some((o) => o.value === String(syncIntervalMin))) sel.add(new Option(`every ${syncIntervalMin} min`, syncIntervalMin));
  sel.value = String(syncIntervalMin);
});
$("interval").addEventListener("change", (e) => chrome.storage.sync.set({ syncIntervalMin: Number(e.target.value) }));

// ---------------------------------------------------------------- Assignments view
const startOfDay = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x.getTime(); };

function dueInfo(ms) {
  const days = Math.round((startOfDay(ms) - startOfDay(Date.now())) / DAY);
  if (ms < Date.now()) return { label: "Overdue", heat: "hot", days };
  if (days === 0) return { label: "Today", heat: "hot", days };
  if (days === 1) return { label: "Tomorrow", heat: "hot", days };
  return { label: `In ${days} days`, heat: days <= 3 ? "warm" : "", days };
}

function sectionOf(info) {
  if (info.label === "Overdue") return "Overdue";
  if (info.days <= 6) return "This week";
  if (info.days <= 13) return "Next week";
  return "Later";
}

async function renderTasks() {
  const { upcoming = [], lastSync } = await chrome.storage.local.get(["upcoming", "lastSync"]);
  $("updated").textContent = lastSync ? `Updated ${ago(lastSync.at)}` : "Not synced yet";
  const list = $("taskList");
  list.textContent = "";
  if (!upcoming.length) {
    const box = el("div", "card empty");
    box.innerHTML = `<div class="big">${icon(lastSync ? "check" : "cal")}</div>`;
    box.appendChild(el("strong", null, lastSync ? "All caught up" : "No assignments yet"));
    box.appendChild(document.createTextNode(lastSync ? "Nothing is due right now." : "Sync once to see your assignments here."));
    list.appendChild(box);
    return;
  }
  let current = null;
  for (const t of upcoming) {
    const ms = t.timesort * 1000;
    const info = dueInfo(ms);
    const sec = sectionOf(info);
    if (sec !== current) { list.appendChild(el("div", "section", sec)); current = sec; }

    if (!/^https?:\/\//i.test(t.url || "")) t.url = ""; // web links only
    const card = el(t.url ? "a" : "div", "card task");
    if (t.url) { card.href = t.url; card.target = "_blank"; card.rel = "noopener noreferrer"; }
    const top = el("div", "top");
    top.append(el("span", "dot " + info.heat), Object.assign(el("div", "name", t.name), { dir: "auto" }), el("span", "chip " + info.heat, info.label));
    card.appendChild(top);

    const meta = el("div", "meta");
    const course = t.courseFull || t.course;
    if (course) {
      const c = el("span");
      c.innerHTML = icon("book");
      c.appendChild(Object.assign(el("bdi", null, course), { dir: "auto" }));
      meta.appendChild(c);
    }
    const when = el("span");
    when.innerHTML = icon("cal");
    when.appendChild(document.createTextNode(
      new Date(ms).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }) + " · " +
      new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })));
    meta.appendChild(when);
    card.appendChild(meta);
    list.appendChild(card);
  }
}

// ---------------------------------------------------------------- Settings view
let savedTimer;
const normName = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
const shortDate = (ms) => new Date(ms).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
const weeksText = (n) => (n === 1 ? "week" : `${n} weeks`);
const peeking = {}; // courseId -> promise, while the course page is being read

// Ask Moodle for the up-to-date course list each time Settings opens (at most once every 20 s).
let lastCourseRefresh = 0;
async function refreshCourseList() {
  if (Date.now() - lastCourseRefresh < 20000) return;
  lastCourseRefresh = Date.now();
  const r = await chrome.runtime.sendMessage({ type: "courses" }).catch(() => null);
  if (r && !r.ok && r.message) $("coursesErr").textContent = `Couldn't load your course list from Moodle: ${r.message}`;
  else await renderCourses();
}

async function renderCourses() {
  const [loc, syn] = await Promise.all([
    chrome.storage.local.get(["knownCourses", "starredCourses", "visitedCourses", "watchInfo", "courseItems", "coursesError", "courseStats"]),
    chrome.storage.sync.get(["courseHorizons", "courseWatch"]),
  ]);
  const { knownCourses = {}, starredCourses = [], visitedCourses = [], watchInfo = {}, courseItems = {}, coursesError = "", courseStats = {} } = loc;
  const { courseHorizons = {}, courseWatch = {} } = syn;
  const box = $("courseList");
  const active = document.activeElement;
  if (box.contains(active) && active.matches("input, select")) return; // don't wipe a field that is being edited
  const wasOpen = new Set([...box.querySelectorAll("details.course[open]")].map((d) => d.dataset.courseId));
  box.textContent = "";
  $("coursesErr").textContent = coursesError ? `Couldn't load your course list from Moodle: ${coursesError}` : "";
  const stat = (k) => (typeof courseStats[k] === "number" ? courseStats[k] : `error (${courseStats[k]})`);
  $("coursesStat").textContent = "all" in courseStats || "favourites" in courseStats
    ? `Moodle listed ${stat("all")} courses, ${stat("favourites")} starred.` : "";

  const byName = (a, b) => knownCourses[a].localeCompare(knownCourses[b]);
  const ids = Object.keys(knownCourses);
  if (!ids.length) { box.appendChild(el("div", "empty", "Sync once and your courses will show up here.")); return; }
  const starred = new Set(starredCourses.filter((id) => knownCourses[id]));
  const configured = (id) => courseHorizons[id] != null || courseWatch[id];
  const visited = new Set(visitedCourses);
  const top = ids.filter((id) => (!starred.size && !visited.size) || starred.has(id) || visited.has(id) || configured(id)).sort(byName);
  const rest = ids.filter((id) => !top.includes(id)).sort(byName);

  const build = (id) => {
    const name = knownCourses[id];
    const rule = courseWatch[id] || {};
    const row = el("details", "course");
    row.dataset.courseId = id;
    row.dataset.start = rule.start || 1;
    row.delays = { ...rule.delays }; // item name -> weeks
    row.open = wasOpen.has(id);

    // --- collapsed line: name + what is set up
    const sum = el("summary");
    const title = el("div", "c-title");
    title.append(Object.assign(el("span", "c-name", (starred.has(id) ? "★ " : "") + name), { dir: "auto" }));
    const bits = [];
    if (courseHorizons[id] != null) bits.push(`Next ${courseHorizons[id]} days only`);
    if (rule.match) {
      const info = watchInfo[id];
      bits.push(info && info.error ? "Couldn't read the course page"
        : info && info.left ? `Next exercise: ${info.next} · ${shortDate(info.nextAt)}`
        : info && info.matched ? "Up to date · waiting for the next upload"
        : `One exercise every ${weeksText(rule.every || 1)}`);
    }
    if (bits.length) title.append(Object.assign(el("span", "c-sub", bits.join(" · ")), { dir: "auto" }));
    sum.append(title);
    sum.insertAdjacentHTML("beforeend", icon("chev"));
    row.append(sum);

    // --- expanded: the two options, in plain sentences
    const body = el("div", "c-body");
    const line = (before, control, after) => {
      const l = el("label", "c-line");
      l.append(el("span", null, before), control);
      if (after) l.append(el("span", null, after));
      return l;
    };
    const input = (props, k) => Object.assign(document.createElement("input"), props, { onchange: saveCourses }, k && { name: k });

    body.append(el("div", "c-head", "Tasks with a deadline"));
    const horizon = input({ type: "number", min: 0, max: 365, placeholder: "all" }, "horizon");
    if (courseHorizons[id] != null) horizon.value = courseHorizons[id];
    body.append(line("Sync only tasks due in the next", horizon, "days"));

    body.append(el("div", "c-head", "Exercises without a deadline"));
    body.append(el("p", "c-help", "For exercise sheets that are just files on the course page. They are added to Notion one at a time, at the pace you choose, even if all of them are already uploaded."));
    const match = input({ type: "text", dir: "auto", placeholder: "e.g. Homework", spellcheck: false, autocomplete: "off" }, "match");
    match.value = rule.match || "";
    body.append(line("Their names start with", match));
    const exclude = input({ type: "text", dir: "auto", placeholder: "e.g. Solution", spellcheck: false, autocomplete: "off" }, "exclude");
    exclude.value = rule.exclude || "";
    body.append(line("But skip names containing", exclude));
    const preview = Object.assign(el("div", "c-preview"), { dir: "auto" });
    body.append(preview);
    const start = Object.assign(document.createElement("select"), { name: "start" });
    const startLine = line("Start with", start);
    const weekday = Object.assign(document.createElement("select"), { name: "weekday", onchange: saveCourses });
    for (let d = 0; d < 7; d++) weekday.add(new Option(new Date(2023, 0, 1 + d).toLocaleDateString(undefined, { weekday: "long" }), d)); // Jan 1 2023 was a Sunday
    weekday.value = String(rule.weekday != null ? rule.weekday : new Date().getDay());
    const everyLine = line("Due on", weekday, "at 23:59");
    const every = Object.assign(document.createElement("select"), { name: "every" });
    for (let n = 1; n <= 4; n++) every.add(new Option(`every ${weeksText(n)}`, n));
    every.value = String(rule.every || 1);
    const paceLine = line("One exercise", every);
    const delayItem = document.createElement("select");
    const delayItemLine = line("Postpone", delayItem);
    const delay = document.createElement("select");
    delay.add(new Option("no delay", 0));
    for (let n = 1; n <= 4; n++) delay.add(new Option(n === 1 ? "1 week" : `${n} weeks`, n));
    const delayLine = line("by", delay);
    const how = el("p", "c-help", "The next exercise is added the day after a deadline. Postponing one moves all the ones after it too.");
    how.style.marginTop = "8px";
    body.append(startLine, everyLine, paceLine, delayItemLine, delayLine, how);
    const showDelay = () => { delay.value = String(row.delays[normName(delayItem.value)] || 0); };
    row.append(body);

    let peekError = "";
    const refresh = () => {
      const items = courseItems[id];
      const m = normName(match.value);
      const skip = exclude.value.split(",").map(normName).filter(Boolean);
      const hits = m && items ? items.filter((n) => normName(n).startsWith(m) && !skip.some((x) => normName(n).includes(x))) : [];
      start.textContent = "";
      hits.forEach((n, i) => start.add(new Option(n, i + 1)));
      if (hits.length) start.value = String(Math.min(Number(row.dataset.start) || 1, hits.length));
      // Only the pending exercise and the ones after it can still be postponed.
      const picked = delayItem.value;
      const from = Math.max(hits.indexOf((watchInfo[id] || {}).current), (Number(start.value) || 1) - 1);
      delayItem.textContent = "";
      hits.slice(from).forEach((n) => delayItem.add(new Option(n, n)));
      if (hits.indexOf(picked) >= from) delayItem.value = picked;
      showDelay();
      for (const l of [startLine, everyLine, paceLine, delayItemLine, delayLine, how]) l.hidden = !hits.length;
      preview.className = "c-preview" + (peekError && !items ? " err" : "");
      preview.textContent = !m ? ""
        : !items ? (peekError ? `Couldn't read the course page: ${peekError}` : "Reading the course page…")
        : !hits.length ? "Nothing on the course page fits."
        : `These ${hits.length} will be added, one every ${weeksText(Number(every.value))}: ${hits.join(" · ")}`;
    };
    const peek = async () => {
      if (courseItems[id] || peekError) return; // one attempt per opening, so a failure doesn't reopen Moodle on every keystroke
      peeking[id] ||= chrome.runtime.sendMessage({ type: "peek", courseId: id }).finally(() => delete peeking[id]);
      const r = await peeking[id];
      if (r && r.ok) courseItems[id] = r.items; else peekError = (r && r.message) || "no answer";
      refresh();
    };
    let typing;
    match.addEventListener("input", () => { refresh(); peek(); clearTimeout(typing); typing = setTimeout(saveCourses, 700); });
    exclude.addEventListener("input", () => { refresh(); clearTimeout(typing); typing = setTimeout(saveCourses, 700); });
    start.addEventListener("change", () => { row.dataset.start = start.value; refresh(); saveCourses(); });
    every.addEventListener("change", () => { refresh(); saveCourses(); });
    delayItem.addEventListener("change", showDelay);
    delay.addEventListener("change", () => {
      const key = normName(delayItem.value);
      if (Number(delay.value)) row.delays[key] = Number(delay.value); else delete row.delays[key];
      saveCourses();
    });
    row.addEventListener("toggle", () => { if (row.open && match.value.trim()) { peekError = ""; refresh(); peek(); } });
    refresh();
    if (row.open && match.value.trim()) peek();
    return row;
  };

  top.forEach((id) => box.appendChild(build(id)));
  if (rest.length) {
    const more = el("details", "others");
    more.append(el("summary", null, `Other courses (${rest.length})`));
    rest.forEach((id) => more.appendChild(build(id)));
    box.appendChild(more);
  }
}

async function saveCourses() {
  const courseHorizons = {}, courseWatch = {};
  const num = (v) => (v.trim() !== "" && Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.floor(Number(v)) : null);
  for (const row of document.querySelectorAll("#courseList details.course")) {
    const id = row.dataset.courseId;
    const get = (k) => row.querySelector(`[name="${k}"]`).value;
    const h = num(get("horizon"));
    if (h != null) courseHorizons[id] = h;
    const match = get("match").trim();
    if (match) {
      courseWatch[id] = { match, start: Math.max(1, Number(row.dataset.start) || 1), weekday: Number(get("weekday")), every: Number(get("every")) || 1 };
      if (Object.keys(row.delays).length) courseWatch[id].delays = row.delays;
      if (get("exclude").trim()) courseWatch[id].exclude = get("exclude").trim();
    }
  }
  await chrome.storage.sync.set({ courseHorizons, courseWatch });
  $("saved").textContent = "Saved. Applies from the next sync.";
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => ($("saved").textContent = ""), 2500);
}

$("resetBtn").addEventListener("click", async () => {
  if (!confirm("Re-add every current Moodle assignment to Notion, including ones you deleted?")) return;
  const b = $("resetBtn");
  b.disabled = true; b.classList.add("spin"); $("resetMsg").textContent = "Syncing…";
  try {
    const r = await chrome.runtime.sendMessage({ type: "resetMemory" });
    $("resetMsg").textContent = (r && r.message) || "Done.";
  } finally {
    b.disabled = false; b.classList.remove("spin");
    renderStatus(); renderTasks();
  }
});

// ---------------------------------------------------------------- Connection form
const fields = ["moodleUrl", "notionToken", "notionPageUrl", "databaseTitle", "lookbackDays"];
const formDefaults = { moodleUrl: "", notionToken: "", notionPageUrl: "", databaseTitle: "", lookbackDays: 7 };
const showMsg = (text, ok) => { $("formMsg").textContent = text; $("formMsg").className = "msg " + (ok ? "ok" : "err"); };

async function loadForm() {
  const s = await chrome.storage.sync.get(formDefaults);
  fields.forEach((f) => { if (document.activeElement !== $(f)) $(f).value = s[f]; });
}

// Accept "moodle.example.edu", "https://moodle.example.edu/my/courses.php", etc. → "https://moodle.example.edu"
function normalizeMoodleUrl(raw) {
  let s = raw.trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  let u;
  try { u = new URL(s); } catch { return null; }
  const segs = u.pathname.split("/").filter(Boolean);
  const moodlePages = ["my", "course", "mod", "login", "calendar", "user", "blocks", "admin", "local", "theme", "auth", "lib"];
  const keep = [];
  for (const seg of segs) {
    if (moodlePages.includes(seg.toLowerCase()) || seg.includes(".php")) break;
    keep.push(seg);
  }
  return u.origin + (keep.length ? "/" + keep.join("/") : "");
}

function readForm() {
  const vals = Object.fromEntries(fields.map((f) => [f, $(f).value.trim()]));
  vals.moodleUrl = normalizeMoodleUrl(vals.moodleUrl) || vals.moodleUrl;
  vals.notionToken = vals.notionToken.replace(/^Bearer\s+/i, "").trim();
  vals.lookbackDays = Number(vals.lookbackDays) || 7;
  return vals;
}

function problems(vals) {
  const p = [];
  if (!normalizeMoodleUrl(vals.moodleUrl)) p.push("• Moodle URL is empty or invalid.");
  if (!vals.notionToken) p.push("• Notion secret is empty.");
  else if (!/^(ntn_|secret_)/.test(vals.notionToken)) p.push("• Notion secret usually starts with ntn_ or secret_. Check you copied the Internal Integration Secret.");
  if (!/[0-9a-f]{32}/i.test(vals.notionPageUrl.replace(/-/g, ""))) p.push("• Notion link doesn't contain a page ID. Use Share → Copy link on the page.");
  return p;
}

// Saves, then asks for Moodle site access in the same click.
async function saveForm() {
  const vals = readForm();
  fields.forEach((f) => ($(f).value = vals[f]));
  const base = normalizeMoodleUrl(vals.moodleUrl);
  const savePromise = chrome.storage.sync.set({ ...vals, databaseId: "" });
  const granted = base
    ? await new Promise((res) => chrome.permissions.request({ origins: [new URL(base).origin + "/*"] }, (g) => res(!!g && !chrome.runtime.lastError)))
    : false;
  await savePromise;
  const p = problems(vals);
  if (!granted && base) p.push("• Access to your Moodle site was not allowed. Click Test Connection again and choose Allow.");
  return { vals, p };
}

// Autosave while typing, so nothing is lost if the popup closes (e.g. to copy the secret from Notion).
let autosaveTimer;
const notionFields = ["notionToken", "notionPageUrl", "databaseTitle"];
fields.forEach((f) => $(f).addEventListener("input", () => {
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(() => {
    const changes = readForm();
    if (notionFields.includes(f)) changes.databaseId = ""; // re-find the database on the next sync
    chrome.storage.sync.set(changes);
  }, 400);
}));

$("testBtn").addEventListener("click", async () => {
  const { p } = await saveForm();
  if (p.length) return showMsg(p.join("\n"), false);
  showMsg("Checking Notion…", true);
  const r = await chrome.runtime.sendMessage({ type: "test" });
  showMsg(r.message, r.ok);
});

// ---------------------------------------------------------------- Start
renderStatus();
(async () => {
  let startTab = "sync";
  try { startTab = localStorage.getItem("tab") || "sync"; } catch {}
  const { moodleUrl, notionToken } = await chrome.storage.sync.get({ moodleUrl: "", notionToken: "" });
  const inTab = await new Promise((r) => chrome.tabs?.getCurrent ? chrome.tabs.getCurrent((t) => r(!!t)) : r(false)); // opened as the options page
  if (!moodleUrl || !notionToken || inTab) startTab = "settings";
  go(VIEWS.includes(startTab) ? startTab : "sync");
})();
