/* Second Brain for iPhone: a home-screen web app that keeps a copy of the Obsidian vault on the phone
   and syncs it with the same private GitHub repo that the desktop's Git plugin pushes to.
   Notes live in IndexedDB (works offline). The GitHub token stays in this phone's storage only. */
"use strict";

// ---------------------------------------------------------------- constants
const PHONE_INBOX_TEXT = "%% Your iPhone Shortcut adds lines here. Each time Obsidian opens on your computer, they move into the TBR Inbox and this page empties. %%\n";
const HIDDEN_TOP = ["System"];
const IMG_RE = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;
const SYNC_EVERY_MS = 3 * 60 * 1000;
const PUSH_AFTER_EDIT_MS = 8000;

// ---------------------------------------------------------------- small helpers
const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const enc = (p) => encodeURIComponent(p);
const dirOf = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const baseOf = (p) => p.slice(p.lastIndexOf("/") + 1).replace(/\.md$/i, "");
const fileOf = (p) => p.slice(p.lastIndexOf("/") + 1);
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const ago = (t) => { if (!t) return "never"; const s = (Date.now() - t) / 1000; if (s < 60) return "just now"; if (s < 3600) return `${Math.floor(s / 60)}m ago`; if (s < 86400) return `${Math.floor(s / 3600)}h ago`; return `${Math.floor(s / 86400)}d ago`; };
function toast(msg, ms = 2600) { const t = $("#toast"); t.textContent = msg; t.classList.add("show"); clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove("show"), ms); }

// ---------------------------------------------------------------- settings (this device only)
const cfg = {
  load() { try { Object.assign(this, JSON.parse(localStorage.getItem("sb.cfg") || "{}")); } catch (e) { /* ignore */ } },
  save() { localStorage.setItem("sb.cfg", JSON.stringify({ owner: this.owner, repo: this.repo, branch: this.branch, token: this.token })); },
  get ready() { return !!(this.owner && this.repo && this.token); },
  owner: "", repo: "", branch: "main", token: "",
};

// ---------------------------------------------------------------- IndexedDB
let dbp;
function db() {
  return dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open("second-brain-phone", 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore("files", { keyPath: "path" });
      d.createObjectStore("assets", { keyPath: "path" });
      d.createObjectStore("meta");
    };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
}
async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode); const s = t.objectStore(store); let out;
    const r = fn(s); if (r && "onsuccess" in r) r.onsuccess = () => { out = r.result; };
    t.oncomplete = () => res(out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
  });
}
const idb = {
  all: (store) => tx(store, "readonly", (s) => s.getAll()),
  get: (store, key) => tx(store, "readonly", (s) => s.get(key)),
  put: (store, val, key) => tx(store, "readwrite", (s) => (key === undefined ? s.put(val) : s.put(val, key))),
  del: (store, key) => tx(store, "readwrite", (s) => s.delete(key)),
  clear: (store) => tx(store, "readwrite", (s) => s.clear()),
};

// ---------------------------------------------------------------- in-memory vault
// files: path -> { path, text, sha (remote blob sha we last saw), dirty, deleted }
// assets: path -> { path, sha, blob? }
const V = { files: new Map(), assets: new Map(), byBase: new Map(), assetByName: new Map(), folders: new Set(), fm: new Map(), meta: {}, tags: new Map(), noteTags: new Map() };

function parseFM(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  const out = {};
  if (!m) return { fm: out, body: text };
  let lastKey = null;
  for (const line of m[1].split(/\r?\n/)) {
    const item = /^\s+-\s+(.*)$/.exec(line);
    if (item && lastKey) { if (!Array.isArray(out[lastKey])) out[lastKey] = out[lastKey] ? [out[lastKey]] : []; out[lastKey].push(item[1].trim().replace(/^["']|["']$/g, "")); continue; }
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    lastKey = kv[1];
    let v = kv[2].trim();
    if (/^\[.*\]$/.test(v)) v = v.slice(1, -1).split(",").map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
    else v = v.replace(/^["']|["']$/g, "");
    out[kv[1]] = v;
  }
  return { fm: out, body: text.slice(m[0].length) };
}

// ---------------------------------------------------------------- tags (same rules as Second Brain Helper on desktop)
const TAG_IGNORE = new Set(["notion", "suggested"]);
const TAG_CHARS = "\\p{L}\\p{N}_\\-/";
const INLINE_TAG_RE = new RegExp(`(^|[\\s(\\[,])#([${TAG_CHARS}]+)`, "gu");
function tagSlug(s) {
  let t = String(s || "").toLowerCase().replace(/^[#@]/, "").replace(/&/g, " and ").replace(/[^\p{L}\p{N}_\-/]+/gu, "-").replace(/-+/g, "-").replace(/^[-/]+|[-/]+$/g, "");
  if (t && !/[\p{L}_]/u.test(t)) t = "t-" + t; // a tag needs at least one letter (same as desktop)
  return t;
}
function tagsOf(text) {
  const { fm, body } = parseFM(text); const out = new Set();
  const fmt = Array.isArray(fm.tags) ? fm.tags : typeof fm.tags === "string" ? fm.tags.split(/[\s,]+/) : [];
  for (const t of fmt) { const k = tagSlug(t); if (k) out.add(k); }
  let fence = false;
  for (const line of body.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; continue; }
    if (fence) continue;
    const clean = line.replace(/`[^`]*`/g, "").replace(/\]\([^)]*\)/g, "]").replace(/https?:\/\/\S+/g, "");
    for (const m of clean.matchAll(INLINE_TAG_RE)) { const k = m[2].toLowerCase(); if (/\p{L}/u.test(k)) out.add(k); }
  }
  for (const t of TAG_IGNORE) out.delete(t);
  return [...out];
}
/** Ranked suggestions for a typed query: exact, word-start, then "create", then substring. */
function rankTags(q) {
  const all = [...V.tags.entries()].map(([t, set]) => [t, set.size]).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const ql = q.toLowerCase(); const slug = tagSlug(q);
  if (!ql) return all.slice(0, 30).map(([t, n]) => ({ tag: t, n }));
  const exact = [], start = [], sub = [];
  for (const [t, n] of all) {
    if (t === ql || t === slug) exact.push({ tag: t, n });
    else if (t.startsWith(ql) || new RegExp(`[-_/]${ql.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(t)) start.push({ tag: t, n });
    else if (t.includes(ql)) sub.push({ tag: t, n });
  }
  const create = slug && !exact.length && !V.tags.has(slug) ? [{ tag: slug, create: true }] : [];
  return [...exact, ...start, ...create, ...sub].slice(0, 30);
}
/** Show a tag pop-up while typing "@..." in an input or textarea (picking writes "#tag ", as on desktop). Returns a function that says if it handled a key. */
function attachTagSuggest(field, box, onPick) {
  let items = [], sel = 0, m = null;
  const close = () => { box.hidden = true; items = []; m = null; };
  const pick = (it) => {
    const pos = field.selectionStart; const start = pos - m[2].length - 1;
    field.setRangeText(`#${it.tag} `, start, pos, "end"); close(); field.focus(); field.dispatchEvent(new Event("input")); if (onPick) onPick(it.tag);
  };
  const show = () => {
    const pos = field.selectionStart; const before = field.value.slice(Math.max(0, pos - 60), pos);
    m = /(^|[\s(\[,])@([\p{L}\p{N}_\-/&]*)$/u.exec(before);
    if (!m || (field.tagName === "TEXTAREA" && /\[\[[^\]]*$/.test(before))) return close();
    items = rankTags(m[2]); sel = 0;
    if (!items.length) return close();
    box.innerHTML = items.map((it, i) => `<div data-i="${i}" class="${i === sel ? "sel" : ""}">${it.create ? `＋ Create <b>#${esc(it.tag)}</b>` : `#${esc(it.tag)} <span class="n">${it.n}</span>`}</div>`).join("");
    box.hidden = false;
    box.querySelectorAll("div").forEach((d) => d.onmousedown = d.ontouchstart = (e) => { e.preventDefault(); pick(items[+d.dataset.i]); });
  };
  field.addEventListener("input", (e) => {
    // "@word" then Space without picking becomes "#word " (emails like a@b.com never match: @ must follow a space or start).
    if (e && e.data === " ") {
      const pos = field.selectionStart; const before = field.value.slice(Math.max(0, pos - 80), pos);
      const w = /(^|[\s(\[,])@([\p{L}\p{N}_\-/&]+) $/u.exec(before);
      if (w && tagSlug(w[2])) { const start = pos - w[2].length - 2; field.setRangeText(`#${tagSlug(w[2])} `, start, pos, "end"); }
    }
    show();
  });
  field.addEventListener("blur", () => setTimeout(close, 150));
  field.addEventListener("keydown", (e) => {
    if (box.hidden || !items.length) return;
    if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); e.stopPropagation(); pick(items[sel]); }
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); sel = (sel + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length; box.querySelectorAll("div").forEach((d, i) => d.classList.toggle("sel", i === sel)); }
    else if (e.key === "Escape") close();
  }, true);
  return { isOpen: () => !box.hidden };
}
/** Add a tag to a note's frontmatter `tags:` list (creating it if needed). */
function addTagToText(text, tag) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return `---\ntags: [${tag}]\n---\n` + text;
  const lines = m[1].split("\n"); const i = lines.findIndex((l) => /^tags:/.test(l));
  if (i < 0) lines.push(`tags: [${tag}]`);
  else {
    const v = lines[i].replace(/^tags:\s*/, "").trim();
    if (/^\[.*\]$/.test(v)) { const list = v.slice(1, -1).split(",").map((x) => x.trim()).filter(Boolean); if (!list.map(tagSlug).includes(tag)) list.push(tag); lines[i] = `tags: [${list.join(", ")}]`; }
    else if (!v) { let j = i + 1; while (j < lines.length && /^\s+-\s/.test(lines[j])) j++; lines.splice(j, 0, `  - ${tag}`); }
    else lines[i] = `tags: [${v.split(/[\s,]+/).filter(Boolean).concat(tag).join(", ")}]`;
  }
  return text.replace(m[1], lines.join("\n"));
}

// The TBR page and the phone inbox are found by name, so the app has no folder names built in.
function tbrPage() { const l = V.byBase.get("tbr"); return l && l.length ? l[0] : null; }
function phoneInbox() {
  const l = V.byBase.get("phone inbox"); if (l && l.length) return l[0];
  const t = tbrPage(); return t ? `${dirOf(t) ? dirOf(t) + "/" : ""}Phone inbox.md` : "Phone inbox.md";
}

function reindex() {
  V.byBase.clear(); V.assetByName.clear(); V.folders.clear(); V.fm.clear(); V.tags.clear(); V.noteTags.clear();
  for (const r of V.files.values()) {
    if (r.deleted) continue;
    const k = baseOf(r.path).toLowerCase();
    if (!V.byBase.has(k)) V.byBase.set(k, []);
    V.byBase.get(k).push(r.path);
    V.fm.set(r.path, parseFM(r.text).fm);
    if (!r.path.startsWith("System/Templates/")) {
      const tg = tagsOf(r.text); V.noteTags.set(r.path, tg);
      for (const t of tg) { if (!V.tags.has(t)) V.tags.set(t, new Set()); V.tags.get(t).add(r.path); }
    }
    let d = dirOf(r.path);
    while (d) { V.folders.add(d); d = dirOf(d); }
  }
  for (const a of V.assets.values()) V.assetByName.set(fileOf(a.path).toLowerCase(), a.path);
  for (const list of V.byBase.values()) list.sort((a, b) => a.split("/").length - b.split("/").length || a.length - b.length);
}

function resolveNote(target, from) {
  let t = target.trim().replace(/\.md$/i, "");
  if (!t) return from || null;
  const lower = t.toLowerCase();
  if (t.includes("/")) {
    for (const r of V.files.values()) if (!r.deleted && r.path.toLowerCase().replace(/\.md$/, "").endsWith(lower)) return r.path;
  }
  const list = V.byBase.get(baseOf(lower));
  if (!list || !list.length) return null;
  if (from && list.length > 1) { const near = list.find((p) => dirOf(p) === dirOf(from)); if (near) return near; }
  return list[0];
}
function resolveAsset(target) {
  const t = target.trim(); const lower = t.toLowerCase();
  if (V.assets.has(t)) return t;
  return V.assetByName.get(fileOf(lower)) || null;
}
const isFolderNote = (p) => { const d = dirOf(p); return !!d && fileOf(d) === baseOf(p); };
const folderNote = (folder) => { const p = `${folder}/${fileOf(folder)}.md`; const r = V.files.get(p); return r && !r.deleted ? p : null; };
function noteHref(p) {
  if (p === "Home.md") return "#/";
  if (isFolderNote(p)) return `#/f/${enc(dirOf(p))}`;
  return `#/n/${enc(p)}`;
}
function iconFor(p) { const fm = V.fm.get(p) || {}; return typeof fm.icon === "string" && fm.icon ? fm.icon : ""; }
function folderIcon(folder) { const fnote = folderNote(folder); return (fnote && iconFor(fnote)) || "📁"; }

async function loadLocal() {
  const [files, assets, meta] = await Promise.all([idb.all("files"), idb.all("assets"), idb.get("meta", "state")]);
  V.files = new Map(files.map((r) => [r.path, r]));
  V.assets = new Map(assets.map((a) => [a.path, a]));
  V.meta = meta || {};
  reindex();
}
async function saveMeta() { await idb.put("meta", V.meta, "state"); }

async function writeLocal(path, text, opts = {}) {
  let r = V.files.get(path);
  if (!r) r = { path, text: "", sha: null, dirty: false };
  if (r.text === text && !r.deleted && !opts.force) return r;
  r.text = text; r.dirty = true; r.deleted = false; r.edited = Date.now();
  V.files.set(path, r);
  await idb.put("files", r);
  reindex();
  scheduleSync(PUSH_AFTER_EDIT_MS);
  updateStatus();
  return r;
}
async function deleteLocal(path) {
  const r = V.files.get(path); if (!r) return;
  if (!r.sha) { V.files.delete(path); await idb.del("files", path); }
  else { r.deleted = true; r.dirty = true; await idb.put("files", r); }
  reindex(); scheduleSync(1500); updateStatus();
}

// ---------------------------------------------------------------- GitHub
async function gh(path, method = "GET", body) {
  const url = `https://api.github.com/repos/${enc(cfg.owner)}/${enc(cfg.repo)}/${path}`;
  const headers = { Authorization: `Bearer ${cfg.token}`, Accept: "application/vnd.github+json" };
  if (body) headers["Content-Type"] = "application/json";
  const r = await fetch(url, { method, headers, cache: "no-store", body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) {
    let msg = r.statusText; try { msg = (await r.json()).message || msg; } catch (e) { /* ignore */ }
    const err = new Error(`GitHub ${r.status}: ${msg}`); err.status = r.status; throw err;
  }
  return r.status === 204 ? null : r.json();
}
const branchPath = () => cfg.branch.split("/").map(enc).join("/");
function b64bytes(b64) { const bin = atob(b64.replace(/\s/g, "")); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }
async function gitBlobSha(text) {
  const body = new TextEncoder().encode(text);
  const head = new TextEncoder().encode(`blob ${body.length}\0`);
  const all = new Uint8Array(head.length + body.length); all.set(head); all.set(body, head.length);
  const h = await crypto.subtle.digest("SHA-1", all);
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function pool(items, n, fn) {
  let i = 0; const run = async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, run));
}
const wanted = (p) => !p.split("/").some((seg) => seg.startsWith("."));

async function headCommit() {
  try { return (await gh(`git/ref/heads/${branchPath()}`)).object.sha; }
  catch (e) {
    if (e.status === 404 || e.status === 409) throw new Error(`Branch "${cfg.branch}" not found, or the repo is still empty. Push the vault from your computer first.`);
    throw e;
  }
}

/** Bring the phone up to date. Returns {commit, tree} of the remote head. Never loses a phone edit. */
async function pull(progress) {
  const commit = await headCommit();
  const anyDirty = [...V.files.values()].some((r) => r.dirty);
  if (commit === V.meta.head && V.meta.tree && !anyDirty) return { commit, tree: V.meta.tree, changed: 0 };
  const c = await gh(`git/commits/${commit}`);
  const t = await gh(`git/trees/${c.tree.sha}?recursive=1`);
  const entries = t.tree.filter((e) => e.type === "blob" && wanted(e.path));
  const remoteMd = new Map(entries.filter((e) => /\.md$/i.test(e.path)).map((e) => [e.path, e.sha]));
  const remoteImg = new Map(entries.filter((e) => IMG_RE.test(e.path)).map((e) => [e.path, e.sha]));

  const toFetch = []; const conflicts = [];
  for (const [path, sha] of remoteMd) {
    const r = V.files.get(path);
    if (!r) toFetch.push(path);
    else if (r.sha !== sha) { if (r.dirty) conflicts.push(path); toFetch.push(path); }
  }
  let done = 0;
  await pool(toFetch, 8, async (path) => {
    const b = await gh(`git/blobs/${remoteMd.get(path)}`);
    const text = new TextDecoder().decode(b64bytes(b.content));
    const r = V.files.get(path);
    if (r && r.dirty && path === phoneInbox() && !r.deleted) {
      // Captures: keep the lines the phone added since the last sync, on top of whatever the computer left.
      const base = new Set((r.base || "").split("\n"));
      const added = r.text.split("\n").filter((l) => l.trim() && !base.has(l));
      const merged = text.replace(/\n*$/, "\n") + added.join("\n") + (added.length ? "\n" : "");
      const nr = { path, text: merged, base: text, sha: remoteMd.get(path), dirty: added.length > 0, rev: (r.rev || 0) + 1 };
      V.files.set(path, nr); await idb.put("files", nr);
      done++; return;
    }
    if (r && r.dirty) {
      // Both sides changed: the computer's version wins the original name, the phone's edit is kept as a copy.
      if (!r.deleted && r.text !== text) {
        const stamp = new Date().toISOString().slice(0, 16).replace("T", " ").replace(":", "");
        const copy = `${dirOf(path) ? dirOf(path) + "/" : ""}${baseOf(path)} (iPhone conflict ${stamp}).md`;
        const cr = { path: copy, text: r.text, sha: null, dirty: true, edited: Date.now() };
        V.files.set(copy, cr); await idb.put("files", cr);
      }
    }
    const nr = { path, text, sha: remoteMd.get(path), dirty: false, rev: ((r && r.rev) || 0) + 1 };
    if (path === phoneInbox()) nr.base = text;
    V.files.set(path, nr); await idb.put("files", nr);
    done++; if (progress) progress(`Downloading ${done}/${toFetch.length}`);
  });
  for (const r of [...V.files.values()]) {
    if (remoteMd.has(r.path)) continue;
    if (r.sha && !r.dirty) { V.files.delete(r.path); await idb.del("files", r.path); }      // deleted on the computer
    else if (r.sha && r.dirty) { r.sha = null; if (r.deleted) { V.files.delete(r.path); await idb.del("files", r.path); } else await idb.put("files", r); }
  }
  for (const [path, sha] of remoteImg) {
    const a = V.assets.get(path);
    if (!a || a.sha !== sha) { const na = { path, sha }; V.assets.set(path, na); await idb.put("assets", na); }
  }
  for (const path of [...V.assets.keys()]) if (!remoteImg.has(path)) { V.assets.delete(path); await idb.del("assets", path); }
  V.meta.head = commit; V.meta.tree = c.tree.sha; await saveMeta();
  reindex();
  if (conflicts.length) toast(`⚠️ ${conflicts.length} note${conflicts.length > 1 ? "s" : ""} changed on both devices. Your phone edits were kept as "iPhone conflict" copies.`, 6000);
  return { commit, tree: c.tree.sha, changed: toFetch.length };
}

/** Send phone edits as one commit on top of the remote head. */
async function push(remote) {
  const dirty = [...V.files.values()].filter((r) => r.dirty);
  if (!dirty.length) return 0;
  const snap = dirty.map((r) => ({ path: r.path, text: r.text, deleted: !!r.deleted, sha: r.sha }));
  for (const s of snap.filter((s) => s.deleted && !s.sha)) { V.files.delete(s.path); await idb.del("files", s.path); }
  const send = snap.filter((s) => !(s.deleted && !s.sha));
  if (!send.length) return 0;
  const tree = send.map((s) => (s.deleted ? { path: s.path, mode: "100644", type: "blob", sha: null } : { path: s.path, mode: "100644", type: "blob", content: s.text }));
  const names = send.map((s) => baseOf(s.path));
  const message = `iPhone: ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}`;
  const nt = await gh("git/trees", "POST", { base_tree: remote.tree, tree });
  const nc = await gh("git/commits", "POST", { message, tree: nt.sha, parents: [remote.commit] });
  await gh(`git/refs/heads/${branchPath()}`, "PATCH", { sha: nc.sha, force: false });
  for (const s of send) {
    const r = V.files.get(s.path); if (!r) continue;
    if (s.deleted) { if (r.deleted) { V.files.delete(s.path); await idb.del("files", s.path); } continue; }
    r.sha = await gitBlobSha(s.text);
    if (r.text === s.text) r.dirty = false;
    if (s.path === phoneInbox()) r.base = s.text;
    await idb.put("files", r);
  }
  V.meta.head = nc.sha; V.meta.tree = nt.sha; await saveMeta();
  reindex();
  return send.length;
}

let syncing = null, syncAgain = false, syncTimer = null, lastError = "";
function scheduleSync(ms) { clearTimeout(syncTimer); syncTimer = setTimeout(() => sync(), ms); }
async function sync({ quiet = true } = {}) {
  if (!cfg.ready) { updateStatus(); return; }
  if (!navigator.onLine) { updateStatus(); return; }
  if (syncing) { syncAgain = true; return syncing; }
  clearTimeout(syncTimer);
  $("#sync-btn").classList.add("spin");
  syncing = (async () => {
    let pushed = 0, changed = 0;
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const remote = await pull((m) => setStatus(m));
        changed += remote.changed;
        try { pushed = await push(remote); break; }
        catch (e) { if (e.status === 422 && attempt < 2) { V.meta.head = null; continue; } throw e; }  // computer pushed meanwhile: pull again
      }
      lastError = ""; V.meta.lastSync = Date.now(); await saveMeta();
      if (!quiet || pushed || changed) toast(pushed ? `Sent ${pushed} change${pushed > 1 ? "s" : ""} to GitHub` : changed ? `Updated ${changed} note${changed > 1 ? "s" : ""}` : "Up to date");
      if (changed) rerenderIfSafe();
    } catch (e) {
      lastError = e.status === 401 ? "Token rejected: check Settings" : e.message || String(e);
      if (!quiet) toast(lastError, 5000);
    } finally {
      syncing = null; $("#sync-btn").classList.remove("spin"); updateStatus();
      if (syncAgain) { syncAgain = false; scheduleSync(500); }
    }
  })();
  return syncing;
}
function setStatus(text, cls = "") { const s = $("#status"); s.textContent = text; s.className = `status ${cls}`; }
function updateStatus() {
  const dirty = [...V.files.values()].filter((r) => r.dirty).length;
  if (!cfg.ready) return setStatus("Not set up", "warn");
  if (lastError) return setStatus("Sync error", "err");
  if (!navigator.onLine) return setStatus(dirty ? `Offline · ${dirty} to send` : "Offline", "warn");
  if (dirty) return setStatus(`${dirty} to send`, "warn");
  setStatus(V.meta.lastSync ? `Synced ${ago(V.meta.lastSync)}` : "");
}

// ---------------------------------------------------------------- markdown rendering
marked.setOptions({ gfm: true, breaks: true });

function wikiToHtml(text, from) {
  const parts = text.split(/(`[^`\n]*`)/);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = parts[i]
      .replace(/!\[\[([^\]\n]+?)\]\]/g, (m, inner) => {
        const target = inner.split(/\\?\|/)[0].split("#")[0];
        const a = IMG_RE.test(target) ? resolveAsset(target) : null;
        if (a) return `<img data-asset="${esc(a)}" alt="${esc(fileOf(a))}">`;
        const p = resolveNote(target, from);
        return p ? `<a href="${noteHref(p)}">↪ ${esc(baseOf(p))}</a>` : `<span class="missing">${esc(inner)}</span>`;
      })
      .replace(/\[\[([^\]\n]+?)\]\]/g, (m, inner) => {
        const [tgt, ...alias] = inner.split(/\\?\|/);
        const [name, heading] = tgt.split("#");
        const label = alias.length ? alias.join("|") : heading && !name ? heading : (heading ? `${baseOf(name)} › ${heading}` : baseOf(name));
        const p = resolveNote(name, from);
        return p ? `<a href="${noteHref(p)}">${esc(label)}</a>` : `<a class="missing" data-create="${esc(name)}">${esc(label)}</a>`;
      })
      .replace(/==([^=\n]+)==/g, "<mark>$1</mark>");
  }
  return parts.join("");
}

/** Prepare Obsidian markdown for marked: drop frontmatter, comments and plugin blocks, convert wikilinks and callout headers. */
function preprocess(src, from) {
  const body = parseFM(src).body.replace(/%%[\s\S]*?%%/g, "");
  const out = []; let fence = null; let chunk = [];
  const flush = () => { if (chunk.length) out.push(wikiToHtml(chunk.join("\n"), from)); chunk = []; };
  for (const line of body.split(/\r?\n/)) {
    const f = /^\s*(```+|~~~+)\s*([\w-]*)/.exec(line);
    if (fence) {
      if (f && f[1][0] === fence.mark[0] && f[1].length >= fence.mark.length && !f[2]) {
        if (!fence.drop) out.push(fence.lines.concat(line).join("\n"));
        else if (fence.lang === "sb-capture") out.push('\n<div class="sb-capture"></div>\n');
        fence = null;
      } else fence.lines.push(line);
      continue;
    }
    if (f) { flush(); fence = { mark: f[1], lang: f[2], drop: f[2].startsWith("sb-"), lines: [line] }; continue; }
    const co = /^>\s*\[!([\w-]+)\]([+-]?)\s*(.*)$/.exec(line);
    if (co) {
      const title = co[3] || co[1][0].toUpperCase() + co[1].slice(1);
      chunk.push(`> <div class="callout-head" data-type="${esc(co[1].toLowerCase())}" data-fold="${co[2]}">${esc(title)}</div>`, ">");
      continue;
    }
    chunk.push(line);
  }
  if (fence && !fence.drop) out.push(fence.lines.join("\n"));
  flush();
  return out.join("\n");
}

/** Line numbers (in the full file) of each task checkbox, in reading order. */
function taskLines(src) {
  const lines = src.split("\n"); const res = []; let i = 0; let fence = false;
  if (/^---\r?\n/.test(src)) { i = 1; while (i < lines.length && !/^---\s*$/.test(lines[i])) i++; i++; }
  for (; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) { fence = !fence; continue; }
    if (!fence && /^(?:>\s*)*\s*(?:[-*+]|\d+[.)])\s+\[[ xX]\]/.test(lines[i])) res.push(i);
  }
  return res;
}

function sanitize(root) {
  root.querySelectorAll("script,iframe,object,embed,style,link,meta,form").forEach((n) => n.remove());
  root.querySelectorAll("*").forEach((el) => {
    for (const a of [...el.attributes]) {
      if (/^on/i.test(a.name)) el.removeAttribute(a.name);
      if (/^(href|src|xlink:href)$/i.test(a.name) && /^\s*javascript:/i.test(a.value)) el.removeAttribute(a.name);
    }
  });
}

function decorateText(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement.closest("a,code,pre,.tag,.date-pill") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const nodes = []; let n;
  while ((n = walker.nextNode())) if (/#[\p{L}_]|[➕✅] \d{4}-\d{2}-\d{2}/u.test(n.nodeValue)) nodes.push(n);
  for (const node of nodes) {
    const frag = document.createDocumentFragment();
    const parts = node.nodeValue.split(/((?:^|(?<=\s))#[\p{L}\p{N}_\-/]*[\p{L}_][\p{L}\p{N}_\-/]*|[➕✅] \d{4}-\d{2}-\d{2})/u);
    parts.forEach((part, i) => {
      if (i % 2 === 0) { if (part) frag.appendChild(document.createTextNode(part)); return; }
      const span = document.createElement("span");
      if (part.startsWith("#")) { span.className = "tag"; span.textContent = part; span.onclick = () => (location.hash = `#/tag/${enc(part.slice(1).toLowerCase())}`); }
      else { span.className = "date-pill"; span.textContent = part; }
      frag.appendChild(span);
    });
    node.replaceWith(frag);
  }
}

async function assetUrl(path) {
  let a = V.assets.get(path) || (await idb.get("assets", path));
  if (!a) return null;
  if (!a.blob) {
    if (!navigator.onLine || !cfg.ready) return null;
    const b = await gh(`git/blobs/${a.sha}`);
    const ext = path.split(".").pop().toLowerCase();
    const type = ext === "svg" ? "image/svg+xml" : ext === "jpg" ? "image/jpeg" : `image/${ext}`;
    a = { ...a, blob: new Blob([b64bytes(b.content)], { type }) };
    V.assets.set(path, a); await idb.put("assets", a);
  }
  return URL.createObjectURL(a.blob);
}

/** Render a note's markdown into el. onToggle(lineIndex) is called when a checkbox is tapped. */
function renderInto(el, src, path, onToggle) {
  const { fm } = parseFM(src);
  if (fm["excalidraw-plugin"] || /\.excalidraw\.md$/i.test(path)) {
    el.innerHTML = '<p class="empty">✏️ This is an Excalidraw drawing. Open it in Obsidian on your computer to see it.</p>';
    return;
  }
  el.className = "doc";
  el.innerHTML = marked.parse(preprocess(src, path));
  sanitize(el);
  // callouts
  el.querySelectorAll("blockquote").forEach((bq) => {
    const head = bq.querySelector(":scope > .callout-head, :scope > p:first-child > .callout-head");
    if (!head) return;
    const type = head.dataset.type, fold = head.dataset.fold;
    const box = document.createElement(fold ? "details" : "div");
    box.className = `callout ${type}`; if (fold === "+") box.open = true;
    const title = document.createElement(fold ? "summary" : "div"); title.className = "callout-title"; title.innerHTML = head.innerHTML;
    const holder = head.parentElement === bq ? head : head.parentElement; holder.remove();
    const body = document.createElement("div"); body.className = "callout-body";
    while (bq.firstChild) body.appendChild(bq.firstChild);
    box.append(title, body); bq.replaceWith(box);
  });
  // links
  el.querySelectorAll("a[href]").forEach((a) => {
    const href = a.getAttribute("href");
    if (/^https?:/i.test(href)) {
      a.classList.add("ext"); a.target = "_blank"; a.rel = "noopener";
      if (a.textContent === href && href.length > 48) { const u = href.replace(/^https?:\/\/(www\.)?/i, ""); a.textContent = u.length > 44 ? u.slice(0, 42) + "…" : u; }
    }
    else if (!href.startsWith("#")) {
      const p = resolveNote(decodeURIComponent(href.split("#")[0]), path);
      if (p) a.setAttribute("href", noteHref(p)); else a.classList.add("missing");
    }
  });
  el.querySelectorAll("a.missing[data-create]").forEach((a) => {
    a.onclick = (e) => { e.preventDefault(); location.hash = `#/new/${enc(dirOf(path))}?title=${enc(a.dataset.create)}`; };
  });
  // tasks
  const lines = taskLines(src);
  const boxes = [...el.querySelectorAll('input[type="checkbox"]')];
  boxes.forEach((b, i) => {
    const li = b.closest("li"); if (li) { li.classList.add("task"); if (b.checked) li.classList.add("done"); }
    if (onToggle && boxes.length === lines.length) { b.disabled = false; b.onchange = () => onToggle(lines[i], b.checked); }
  });
  decorateText(el);
  el.querySelectorAll("img[data-asset]").forEach(async (img) => { const u = await assetUrl(img.dataset.asset).catch(() => null); if (u) img.src = u; else img.alt = `🖼 ${img.alt} (available after the next sync online)`; });
  el.querySelectorAll(".sb-capture").forEach((d) => d.appendChild(captureBox()));
}

// ---------------------------------------------------------------- views
const view = () => $("#view");
let currentRender = null; // re-render function for the current screen (used after a sync)
let editing = false;
function rerenderIfSafe() { if (!editing && currentRender) currentRender(); }

function crumbs(folder) {
  const segs = folder ? folder.split("/") : [];
  let acc = ""; const links = ['<a href="#/">Home</a>'];
  for (const s of segs) { acc = acc ? `${acc}/${s}` : s; links.push(`<a href="#/f/${enc(acc)}">${esc(s)}</a>`); }
  return `<div class="crumbs">${links.join(" / ")}</div>`;
}
function pageDate(p) { const fm = V.fm.get(p) || {}; return String(fm.date || fm.created || ""); }
function row(p, opts = {}) {
  const r = V.files.get(p); const icon = iconFor(p) || "📄"; const d = pageDate(p);
  const sub = opts.sub !== undefined ? opts.sub : esc([opts.showFolder ? dirOf(p) : "", d].filter(Boolean).join(" · "));
  return `<a class="row" href="${noteHref(p)}"><span class="r-icon">${esc(icon)}</span><span class="r-main"><div class="r-title">${esc(baseOf(p))}${r && r.dirty ? ' <span class="dirty">● not sent yet</span>' : ""}</div>${sub ? `<div class="r-sub">${sub}</div>` : ""}</span></a>`;
}
function childFolders(folder) {
  const depth = folder ? folder.split("/").length + 1 : 1;
  return [...V.folders].filter((f) => f.split("/").length === depth && (folder ? f.startsWith(folder + "/") : true));
}
function pagesIn(folder) {
  return [...V.files.values()].filter((r) => !r.deleted && dirOf(r.path) === folder && !isFolderNote(r.path) && r.path !== "Home.md").map((r) => r.path);
}
function countPages(folder) { let n = 0; for (const r of V.files.values()) if (!r.deleted && r.path.startsWith(folder + "/") && !isFolderNote(r.path)) n++; return n; }
function blockHtml(folder, label) {
  return `<a class="block" href="#/f/${enc(folder)}"><span class="emoji">${esc(folderIcon(folder))}</span><span class="name">${esc(label || fileOf(folder))}</span><span class="count">${countPages(folder)} pages</span></a>`;
}
function sortPages(list) {
  return list.sort((a, b) => { const da = pageDate(a), db_ = pageDate(b); if (da !== db_) return da && db_ ? (da < db_ ? 1 : -1) : da ? -1 : 1; return baseOf(a).localeCompare(baseOf(b)); });
}
function rememberRecent(p) {
  let list = JSON.parse(localStorage.getItem("sb.recent") || "[]").filter((x) => x !== p);
  list.unshift(p); localStorage.setItem("sb.recent", JSON.stringify(list.slice(0, 12)));
}

function captureBox() {
  const wrap = document.createElement("form"); wrap.className = "capture";
  wrap.innerHTML = '<input class="field" placeholder="Capture to TBR… (@ for a tag)" enterkeyhint="send" autocomplete="off" autocapitalize="sentences"><button class="btn primary" type="submit">Add</button><div class="suggest tag-sug" hidden></div>';
  attachTagSuggest($("input", wrap), $(".tag-sug", wrap));
  wrap.onsubmit = async (e) => {
    e.preventDefault(); const inp = $("input", wrap); const v = inp.value.trim(); if (!v) return;
    const cur = V.files.get(phoneInbox()); let text = cur && !cur.deleted ? cur.text : PHONE_INBOX_TEXT;
    if (text && !text.endsWith("\n")) text += "\n";
    await writeLocal(phoneInbox(), text + v.split("\n").map((l) => `- [ ] ${l.trim()}`).filter((l) => l.length > 6).join("\n") + "\n");
    inp.value = ""; toast("Added. It lands in your TBR Inbox when Obsidian next opens on your computer.");
    scheduleSync(1000);
  };
  return wrap;
}

function setupView() {
  view().innerHTML = `
    <div class="greet">Welcome 👋</div>
    <p>This app keeps your Second Brain on this phone and syncs it with your private GitHub repo, the same one Obsidian's Git plugin uses on your computer.</p>
    <p><a class="btn primary" href="#/settings">Connect GitHub</a></p>`;
}

function homeView() {
  if (!cfg.ready) return setupView();
  if (!V.files.size) { view().innerHTML = '<p class="empty">Downloading your notes… This first sync takes about a minute.</p>'; return; }
  const h = new Date().getHours();
  const greet = h < 5 ? "Good night" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
  const tbrTop = tbrPage() ? tbrPage().split("/")[0] : "";
  const tops = childFolders("").filter((f) => !HIDDEN_TOP.includes(f)).sort((a, b) => (b === tbrTop) - (a === tbrTop) || a.localeCompare(b));
  const recent = JSON.parse(localStorage.getItem("sb.recent") || "[]").filter((p) => V.files.has(p) && !V.files.get(p).deleted).slice(0, 6);
  const unsent = [...V.files.values()].filter((r) => r.dirty && !r.deleted).map((r) => r.path);
  const tbr = V.files.has(tbrPage()) ? `<a class="block" href="${noteHref(tbrPage())}"><span class="emoji">${esc(iconFor(tbrPage()) || "📥")}</span><span class="name">TBR</span><span class="count">inbox &amp; rabbit holes</span></a>` : "";
  view().innerHTML = `
    <div class="greet">${greet}</div>
    <div id="cap"></div>
    <input class="search" id="q" type="search" placeholder="Search notes…" enterkeyhint="search" autocomplete="off">
    <div class="blocks" style="margin-top:16px">${tbr}${V.tags.size ? `<a class="block" href="#/tag/"><span class="emoji">🏷️</span><span class="name">Tags</span><span class="count">${V.tags.size} tags</span></a>` : ""}${tops.map((f) => blockHtml(f)).join("")}</div>
    ${unsent.length ? `<div class="section-label">Not sent yet</div><div class="rows">${unsent.map((p) => row(p, { showFolder: true })).join("")}</div>` : ""}
    ${recent.length ? `<div class="section-label">Recently opened</div><div class="rows">${recent.map((p) => row(p, { showFolder: true })).join("")}</div>` : ""}`;
  $("#cap").appendChild(captureBox());
  $("#q").addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.value.trim()) location.hash = `#/search/${enc(e.target.value.trim())}`; });
}

function folderView(folder) {
  const fnote = folderNote(folder);
  const subs = childFolders(folder).sort((a, b) => a.localeCompare(b));
  const pages = sortPages(pagesIn(folder));
  view().innerHTML = `${crumbs(dirOf(folder))}
    <div class="page-icon">${esc(folderIcon(folder))}</div>
    <h1 class="page-title">${esc(fileOf(folder))}</h1>
    <div class="actions">
      <a class="btn primary" href="#/new/${enc(folder)}">＋ New page</a>
      ${fnote ? `<a class="btn" href="#/e/${enc(fnote)}">Edit section page</a>` : ""}
    </div>
    <div id="fbody"></div>
    ${subs.length ? `<div class="blocks">${subs.map((f) => blockHtml(f)).join("")}</div>` : ""}
    <div class="rows">${pages.map((p) => row(p)).join("") || (subs.length ? "" : '<div class="empty">No pages yet.</div>')}</div>`;
  if (fnote) {
    const r = V.files.get(fnote);
    renderInto($("#fbody"), r.text, fnote, (line, checked) => toggleTask(fnote, line, checked));
  }
}

async function toggleTask(path, line, checked) {
  const r = V.files.get(path); if (!r) return;
  const lines = r.text.split("\n");
  lines[line] = lines[line].replace(/\[[ xX]\]/, checked ? "[x]" : "[ ]");
  await writeLocal(path, lines.join("\n"));
  rerenderIfSafe();
}

function backlinks(path) {
  const name = baseOf(path).toLowerCase(); const out = [];
  const re = /\[\[([^\]|#\n]+)/g;
  for (const r of V.files.values()) {
    if (r.deleted || r.path === path) continue;
    const low = r.text.toLowerCase(); if (!low.includes(name)) continue;
    let m; re.lastIndex = 0;
    while ((m = re.exec(r.text))) { if (resolveNote(m[1], r.path) === path) { out.push(r.path); break; } }
  }
  return out;
}

function noteView(path) {
  const r = V.files.get(path);
  if (!r || r.deleted) { view().innerHTML = `${crumbs(dirOf(path))}<p class="empty">This note isn't on the phone (it may have been moved or deleted on your computer).</p>`; return; }
  if (isFolderNote(path)) { location.replace(`#/f/${enc(dirOf(path))}`); return; }
  rememberRecent(path);
  const fm = V.fm.get(path) || {};
  const props = [];
  if (fm.date || fm.created) props.push(esc(fm.date || fm.created));
  if (r.dirty) props.push("● not sent yet");
  if (fm.trust) props.push(`trust: ${esc(fm.trust)}`);
  if (fm.doi) props.push(`<a class="ext" href="https://doi.org/${esc(fm.doi)}" target="_blank" rel="noopener">DOI</a>`);
  const bl = backlinks(path);
  view().innerHTML = `${crumbs(dirOf(path))}
    ${iconFor(path) ? `<div class="page-icon">${esc(iconFor(path))}</div>` : ""}
    <h1 class="page-title">${esc(baseOf(path))}</h1>
    ${props.length ? `<div class="props">${props.map((p) => `<span>${p}</span>`).join("")}</div>` : ""}
    <div class="chips">${(V.noteTags.get(path) || []).map((t) => `<a class="tag" href="#/tag/${enc(t)}">#${esc(t)}</a>`).join("")}<form id="addtag" class="addtag"><input placeholder="＋ tag" autocomplete="off" autocapitalize="off" enterkeyhint="done"><div class="suggest tag-sug" hidden></div></form></div>
    <div class="actions"><a class="btn primary" href="#/e/${enc(path)}">Edit</a></div>
    <div id="nbody"></div>
    ${bl.length ? `<div class="backlinks"><div class="section-label">Linked from</div><div class="rows">${bl.map((p) => row(p, { showFolder: true })).join("")}</div></div>` : ""}
    <div class="actions" style="margin-top:28px"><button class="btn danger" id="del">Delete page</button></div>`;
  renderInto($("#nbody"), r.text, path, (line, checked) => toggleTask(path, line, checked));
  const ti = $("#addtag input");
  ti.addEventListener("input", () => { if (ti.value && !/^[@#]/.test(ti.value)) { const p = ti.selectionStart; ti.value = "@" + ti.value; ti.selectionStart = ti.selectionEnd = p + 1; ti.dispatchEvent(new Event("input")); } });
  attachTagSuggest(ti, $("#addtag .tag-sug"), () => $("#addtag").requestSubmit());
  $("#addtag").onsubmit = async (e) => {
    e.preventDefault(); const t = tagSlug(ti.value); if (!t) { ti.value = ""; return; }
    await writeLocal(path, addTagToText(V.files.get(path).text, t)); toast(`Tagged #${t}`); noteView(path);
  };
  ti.addEventListener("change", () => { if (tagSlug(ti.value) && $("#addtag .tag-sug").hidden) $("#addtag").requestSubmit(); });
  $("#del").onclick = async () => {
    if (!confirm(`Delete "${baseOf(path)}"? It's removed on your computer too at the next sync (Git history keeps a copy).`)) return;
    await deleteLocal(path); location.hash = `#/f/${enc(dirOf(path))}`;
  };
}

function editorView(path, isNew, folder, presetTitle) {
  editing = true;
  const r = path ? V.files.get(path) : null;
  const text = r ? r.text : `---\ntype: page\ncreated: ${today()}\n---\n\n`;
  view().innerHTML = `${crumbs(path ? dirOf(path) : folder)}
    ${isNew ? `<input class="editor-title" id="title" placeholder="Untitled" value="${esc(presetTitle || "")}" autocomplete="off" enterkeyhint="next">` : `<div class="editor-title">${esc(baseOf(path))}</div>`}
    <div class="editor-tools">
      <button class="btn primary" id="done">Done</button>
      <button class="btn" id="t-link">[[ ]]</button>
      <button class="btn" id="t-task">☐</button>
      <button class="btn" id="t-star">**</button>
      <span class="saved" id="saved"></span>
      <div class="suggest" id="sug" hidden style="flex-basis:100%"></div>
    </div>
    <textarea class="editor" id="ed" spellcheck="true" autocapitalize="sentences"></textarea>`;
  // Properties (frontmatter) stay as they are and out of the way; the editor shows only the page body.
  const fmm = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text);
  const fmBlock = fmm ? fmm[0] : "";
  const rest = text.slice(fmBlock.length); const lead = /^\r?\n?/.exec(rest)[0];
  const ed = $("#ed"); ed.value = rest.slice(lead.length);
  const full = () => fmBlock + lead + ed.value;
  let cur = path; let t = null; const openRev = r ? r.rev || 0 : 0;
  const autosize = () => { ed.style.height = "auto"; ed.style.height = Math.max(ed.scrollHeight, window.innerHeight * 0.7) + "px"; };
  autosize();
  const titleOk = () => {
    const tt = ($("#title") && $("#title").value.trim().replace(/[\\/:*?"<>|#^[\]]/g, "-")) || "";
    return tt;
  };
  const save = async () => {
    clearTimeout(t);
    if (!cur) {
      const tt = titleOk(); if (!tt) return false;
      let p = `${folder ? folder + "/" : ""}${tt}.md`; let k = 2;
      while (V.files.has(p) && !V.files.get(p).deleted) p = `${folder ? folder + "/" : ""}${tt} ${k++}.md`;
      cur = p; history.replaceState(null, "", `#/e/${enc(p)}`);
    }
    const now = V.files.get(cur);
    if (path && now && (now.rev || 0) !== openRev && now.text !== full()) {
      // The note changed on the computer while it was open here: keep both versions.
      const stamp = new Date().toISOString().slice(0, 16).replace("T", " ").replace(":", "");
      cur = `${dirOf(path) ? dirOf(path) + "/" : ""}${baseOf(path)} (iPhone conflict ${stamp}).md`;
      path = null; history.replaceState(null, "", `#/e/${enc(cur)}`);
      toast("This note changed on your computer while you were editing. Your version is saved as a copy.", 6000);
    }
    const cand = full();
    if (V.files.get(cur) && V.files.get(cur).text.replace(/\s+$/, "") === cand.replace(/\s+$/, "")) { $("#saved").textContent = "Saved on phone"; return true; }
    await writeLocal(cur, cand);
    $("#saved").textContent = "Saved on phone";
    return true;
  };
  ed.addEventListener("input", () => {
    autosize(); $("#saved").textContent = "…"; clearTimeout(t); t = setTimeout(save, 700); suggest();
  });
  if ($("#title")) $("#title").addEventListener("input", () => { if (cur) return; clearTimeout(t); t = setTimeout(save, 700); });
  const insert = (s, back = 0) => {
    const a = ed.selectionStart, b = ed.selectionEnd;
    ed.setRangeText(s, a, b, "end"); ed.selectionStart = ed.selectionEnd = a + s.length - back; ed.focus(); ed.dispatchEvent(new Event("input"));
  };
  $("#t-link").onclick = () => insert("[[]]", 2);
  $("#t-task").onclick = () => { const a = ed.selectionStart; const ls = ed.value.lastIndexOf("\n", a - 1) + 1; ed.setRangeText("- [ ] ", ls, ls, "end"); ed.focus(); ed.dispatchEvent(new Event("input")); };
  $("#t-star").onclick = () => insert(" **");
  $("#done").onclick = async () => {
    if (!cur && !titleOk() && ed.value.trim()) { toast("Give the page a title first"); $("#title").focus(); return; }
    if (cur || titleOk()) await save();
    editing = false; scheduleSync(800);
    location.hash = cur ? noteHref(cur) : folder ? `#/f/${enc(folder)}` : "#/";
  };
  // [[ suggestions
  function suggest() {
    const a = ed.selectionStart; const before = ed.value.slice(Math.max(0, a - 80), a);
    const m = /\[\[([^\]\n[]*)$/.exec(before); const box = $("#sug");
    if (!m) { box.hidden = true; return; }
    const q = m[1].toLowerCase();
    const hits = [...V.byBase.keys()].filter((k) => k.includes(q)).sort((x, y) => (x.startsWith(q) ? 0 : 1) - (y.startsWith(q) ? 0 : 1) || x.length - y.length).slice(0, 8);
    if (!hits.length) { box.hidden = true; return; }
    box.innerHTML = hits.map((k) => `<div data-k="${esc(baseOf(V.byBase.get(k)[0]))}">${esc(baseOf(V.byBase.get(k)[0]))}</div>`).join("");
    box.hidden = false;
    box.querySelectorAll("div").forEach((d) => d.onclick = () => {
      const pos = ed.selectionStart; const start = pos - m[1].length;
      const after = ed.value.slice(pos, pos + 2) === "]]" ? 2 : 0;
      ed.setRangeText(`${d.dataset.k}]]`, start, pos + after, "end"); box.hidden = true; ed.focus(); ed.dispatchEvent(new Event("input"));
    });
  }
  const tagSug = document.createElement("div"); tagSug.className = "suggest tag-sug"; tagSug.hidden = true; tagSug.style.flexBasis = "100%";
  $(".editor-tools").appendChild(tagSug);
  attachTagSuggest(ed, tagSug);
  window._flushEditor = async () => { if (cur || titleOk()) await save(); };
  if (isNew) setTimeout(() => ($("#title").value ? ed : $("#title")).focus(), 50);
}

function searchView(q) {
  view().innerHTML = `<input class="search" id="q" type="search" placeholder="Search notes…" value="${esc(q)}" enterkeyhint="search" autocomplete="off"><div class="rows" id="res" style="margin-top:12px"></div>`;
  const run = () => {
    const qq = $("#q").value.trim().toLowerCase(); const res = $("#res");
    if (!qq) { res.innerHTML = ""; return; }
    const words = qq.split(/\s+/);
    const scored = [];
    for (const r of V.files.values()) {
      if (r.deleted) continue;
      const title = baseOf(r.path).toLowerCase(); const low = r.text.toLowerCase();
      if (!words.every((w) => title.includes(w) || low.includes(w))) continue;
      let score = words.every((w) => title.includes(w)) ? 100 : 0;
      for (const w of words) score += Math.min(20, low.split(w).length - 1);
      const i = low.indexOf(words[0]);
      let snip = "";
      if (i >= 0) {
        const s = Math.max(0, i - 50); const raw = r.text.slice(s, i + 90).replace(/\s+/g, " ");
        snip = (s ? "…" : "") + esc(raw).replace(new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "gi"), (x) => `<b>${x}</b>`);
      }
      scored.push({ p: r.path, score, sub: `${esc(dirOf(r.path))}${snip ? " · " + snip : ""}` });
    }
    scored.sort((a, b) => b.score - a.score);
    res.innerHTML = scored.slice(0, 60).map((s) => row(s.p, { sub: s.sub })).join("") || '<div class="empty">Nothing found.</div>';
  };
  $("#q").addEventListener("input", () => { clearTimeout(searchView._t); searchView._t = setTimeout(() => { history.replaceState(null, "", `#/search/${enc($("#q").value)}`); run(); }, 150); });
  run();
  if (!q) $("#q").focus();
}

function tagView(tag) {
  const list = sortPages([...(V.tags.get(tag) || [])]);
  const all = [...V.tags.entries()].sort((a, b) => b[1].size - a[1].size);
  view().innerHTML = tag
    ? `<div class="crumbs"><a href="#/">Home</a> / <a href="#/tag/">Tags</a></div><h1 class="page-title">#${esc(tag)}</h1>
       <div class="rows">${list.map((p) => row(p, { showFolder: true })).join("") || '<div class="empty">No notes with this tag yet.</div>'}</div>`
    : `<div class="crumbs"><a href="#/">Home</a></div><h1 class="page-title">Tags</h1>
       <div class="chips">${all.map(([t, s]) => `<a class="tag" href="#/tag/${enc(t)}">#${esc(t)} <span class="n">${s.size}</span></a>`).join("") || '<div class="empty">No tags yet.</div>'}</div>`;
}

function settingsView() {
  const n = [...V.files.values()].filter((r) => !r.deleted).length;
  view().innerHTML = `<h1 class="page-title">Settings</h1>
    <form class="form" id="f">
      <label for="repo">GitHub repository</label>
      <input class="field" id="repo" placeholder="your-username/second-brain" value="${esc(cfg.owner ? `${cfg.owner}/${cfg.repo}` : "")}" autocapitalize="off" autocorrect="off" spellcheck="false">
      <div class="hint">The private repo your computer's Obsidian Git plugin pushes to. You can paste its github.com link.</div>
      <label for="branch">Branch</label>
      <input class="field" id="branch" value="${esc(cfg.branch || "main")}" autocapitalize="off" autocorrect="off" spellcheck="false">
      <label for="token">GitHub token</label>
      <input class="field" id="token" type="password" placeholder="github_pat_…" value="${esc(cfg.token)}" autocapitalize="off" autocorrect="off" spellcheck="false">
      <div class="hint">A fine-grained token for this one repo with <b>Contents: Read and write</b>. It is stored only on this phone and only ever sent to api.github.com.</div>
      <div class="actions" style="margin-top:16px"><button class="btn primary" type="submit">Save &amp; sync</button></div>
    </form>
    <div class="card">
      <b>Status:</b> ${n} notes on this phone · last sync ${ago(V.meta.lastSync)}${lastError ? `<br><b>Last error:</b> ${esc(lastError)}` : ""}<br>
      Syncs when you open the app, every few minutes while it's open, and a few seconds after you edit. iPhone doesn't let web apps sync while closed.
    </div>
    <div class="card"><b>Install on the Home Screen:</b> in Safari tap <b>Share</b> → <b>Add to Home Screen</b> → <b>Add</b>. Open it from the icon from then on.</div>
    <div class="actions"><button class="btn danger" id="wipe">Erase notes from this phone</button></div>`;
  $("#f").onsubmit = async (e) => {
    e.preventDefault();
    const raw = $("#repo").value.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "");
    const [owner, repo] = raw.split("/");
    if (!owner || !repo) { toast("Write it as username/repo"); return; }
    const changedRepo = owner !== cfg.owner || repo !== cfg.repo || $("#branch").value.trim() !== cfg.branch;
    Object.assign(cfg, { owner, repo, branch: $("#branch").value.trim() || "main", token: $("#token").value.trim() }); cfg.save();
    if (changedRepo) await wipeLocal();
    lastError = ""; location.hash = "#/"; await sync({ quiet: false }); render();
  };
  $("#wipe").onclick = async () => {
    const dirty = [...V.files.values()].filter((r) => r.dirty).length;
    if (!confirm(dirty ? `${dirty} edits haven't reached GitHub yet and will be lost. Erase anyway?` : "Erase the notes stored on this phone? They download again at the next sync.")) return;
    await wipeLocal(); toast("Erased"); render();
  };
}
async function wipeLocal() {
  await Promise.all([idb.clear("files"), idb.clear("assets"), idb.clear("meta")]);
  V.files.clear(); V.assets.clear(); V.meta = {}; reindex(); localStorage.removeItem("sb.recent");
}

// ---------------------------------------------------------------- router
async function render() {
  if (editing && window._flushEditor) { await window._flushEditor(); }
  editing = false; window._flushEditor = null;
  const h = location.hash.replace(/^#/, "") || "/";
  const [route, query] = h.split("?");
  const params = new URLSearchParams(query || "");
  const seg = route.split("/"); const arg = decodeURIComponent(seg.slice(2).join("/"));
  $("#back").style.visibility = route === "/" ? "hidden" : "visible";
  const go = () => {
    switch (seg[1]) {
      case "f": return folderView(arg);
      case "n": return noteView(arg);
      case "e": return V.files.has(arg) ? editorView(arg, false) : noteView(arg);
      case "new": return editorView(null, true, arg, params.get("title") || "");
      case "search": return searchView(arg);
      case "tag": return tagView(arg);
      case "settings": return settingsView();
      default: return homeView();
    }
  };
  currentRender = seg[1] === "e" || seg[1] === "new" || seg[1] === "settings" ? null : go;
  go();
  window.scrollTo(0, 0);
  updateStatus();
}

// ---------------------------------------------------------------- start
async function main() {
  cfg.load();
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  await loadLocal();
  window.addEventListener("hashchange", render);
  $("#back").onclick = () => { if (history.length > 1) history.back(); else location.hash = "#/"; };
  $("#sync-btn").onclick = () => { if (!cfg.ready) location.hash = "#/settings"; else sync({ quiet: false }); };
  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState === "hidden") { if (window._flushEditor) await window._flushEditor(); if ([...V.files.values()].some((r) => r.dirty)) sync(); }
    else if (Date.now() - (V.meta.lastSync || 0) > 20000) sync();
  });
  window.addEventListener("online", () => { updateStatus(); sync(); });
  window.addEventListener("offline", updateStatus);
  setInterval(() => { if (document.visibilityState === "visible") sync(); updateStatus(); }, SYNC_EVERY_MS);
  render();
  if (cfg.ready) { const first = !V.files.size; await sync({ quiet: !first }); if (first) render(); }
}
main();
