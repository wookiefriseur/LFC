#!/usr/bin/env node

import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";
import { PRESETS } from "../../docs/presets.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.WEBVIEW_ROOT
  ? path.resolve(process.env.WEBVIEW_ROOT)
  : path.resolve(HERE, "..", "..", "docs");
const CHROMIUM = process.env.CHROMIUM || "/usr/bin/chromium";
const HEADFUL = process.argv.includes("--headful");
const FILTER = (() => {
  const i = process.argv.indexOf("--filter");
  return i >= 0 ? process.argv[i + 1] : null;
})();

const externalImages = [];
const STUB_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk" +
  "YPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jsonl": "application/x-ndjson; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

const overrides = new Map();

function serve(root) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    let rel = decodeURIComponent(url.pathname);
    if (rel.endsWith("/")) rel += "index.html";
    const override = overrides.get(rel);
    if (override !== undefined) {
      res.writeHead(200, { "content-type": MIME[path.extname(rel)] || "application/octet-stream" });
      res.end(override);
      return;
    }
    const file = path.join(root, path.normalize(rel).replace(/^(\.\.[/\\])+/, ""));
    if (!file.startsWith(root)) { res.writeHead(403).end(); return; }
    try {
      const body = await fs.readFile(file);
      res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream" });
      res.end(body);
    } catch {
      res.writeHead(404, { "content-type": "text/plain" }).end("not found");
    }
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

// Test runner

let refDataGate = null;
let rumourFixture = "";
// The stubbed GitHub commits endpoint: how often it was asked, and what it answers.
let commitRequests = 0;
let commitStatus = 200;

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}
function assertEq(actual, expected, msg) {
  if (actual !== expected) {
    throw new Error(`${msg || "assertEq"}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}
function assertAtLeast(actual, min, msg) {
  if (!(actual >= min)) throw new Error(`${msg || "assertAtLeast"}: ${actual} < ${min}`);
}

// Page helpers

const app = (page) => page.evaluate(() => window.__proto || null);

async function waitForBoot(page) {
  await page.waitForSelector("#tab-bar button", { timeout: 30000 });
  await page.waitForFunction(
    () => window.__proto && window.__proto.ready === true,
    { timeout: 30000 },
  ).catch(() => {
    return page.waitForSelector(".panel:not([hidden])", { timeout: 5000 });
  });
}

const FIXTURE_ITEM = 999000101;
const FIXTURE_BLUEPRINT = 999000102;
const rumourLine = (identity) => `${JSON.stringify({ ...identity, source: { type: "rumour" }, cost: [], availability: { version: "NONE" } })}\n`;

async function reloadWithRumours(page, lines) {
  rumourFixture = lines;
  await page.evaluate(() => localStorage.removeItem("furcat-webview-cache-v8"));
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
}

async function withRumourFixture(page, fn) {
  await reloadWithRumours(page, rumourLine({ id: FIXTURE_ITEM }) + rumourLine({ blueprint: FIXTURE_BLUEPRINT }));
  try {
    await fn();
  } finally {
    await page.evaluate(() => window.__proto?.forgetPending());
    await reloadWithRumours(page, "");
  }
}

async function switchTab(page, id) {
  const target = `#tab-${id}`;
  if (!await page.$eval(target, (e) => e.checkVisibility())) {
    await page.click("#nav-toggle");
    await page.waitForFunction((selector) => document.querySelector(selector)?.checkVisibility(), {}, target);
  }
  await page.click(target);
  await page.waitForSelector(`#panel-${id}:not([hidden])`, { timeout: 10000 });
  await page.waitForFunction(
    (pid) => document.querySelector(pid).childElementCount > 0,
    {}, `#panel-${id}`,
  );
}

const tabIds = (page) =>
  page.$$eval("#tab-bar button", (bs) => bs.map((b) => b.id.replace(/^tab-/, "")));

// Tests

test("boots with no page errors and mounts the mask tab bar", async (page) => {
  const ids = await tabIds(page);
  assertAtLeast(ids.length, 5, "tab count");
  for (const want of ["browse", "advanced", "maintenance"]) {
    assert(ids.includes(want), `expected a "${want}" tab, got ${ids.join(", ")}`);
  }
});

test("the header shows the date of the last docs/ commit", async (page) => {
  await page.waitForSelector("#site-updated:not([hidden])", { timeout: 5000 });
  const { text, datetime } = await page.$eval("#site-updated", (e) => ({ text: e.textContent, datetime: e.dateTime }));
  assert(text === "Updated 2026-10-19 01:56 UTC", `header text: ${text}`);
  assert(datetime === "2026-10-19T01:56:12.000Z", `datetime: ${datetime}`);
  const commit = await page.$eval("#site-commit", (e) => ({ text: e.textContent, href: e.href, hidden: e.hidden }));
  assert(!commit.hidden && commit.text === "0123abc", `commit link text: ${commit.text}`);
  assert(commit.href === "https://github.com/wookiefriseur/LFC/commit/0123abcdef", `commit link: ${commit.href}`);
});

test("the update date is requested at most once per cooldown, failed attempts included", async (page) => {
  const store = (entry) => page.evaluate((e) => localStorage.setItem("lfc.siteUpdated", JSON.stringify(e)), entry);
  const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem("lfc.siteUpdated")));
  const reload = async () => { await page.reload({ waitUntil: "domcontentloaded" }); await waitForBoot(page); };
  const shown = async () => {
    await page.waitForSelector("#site-updated:not([hidden])", { timeout: 5000 });
    return page.$eval("#site-updated", (e) => e.dateTime);
  };
  try {
    await store({ date: "2020-01-01T00:00:00Z", checkedAt: Date.now() });
    let requests = commitRequests;
    await reload();
    assertEq(await shown(), "2020-01-01T00:00:00.000Z", "date within the cooldown");
    assertEq(commitRequests, requests, "requests within the cooldown");

    await Promise.all([page.waitForNavigation({ waitUntil: "domcontentloaded" }), page.click("#home-link")]);
    await waitForBoot(page);
    assertEq(await shown(), "2020-01-01T00:00:00.000Z", "date after the title within the cooldown");
    assertEq(commitRequests, requests, "requests after the title within the cooldown");

    commitStatus = 403;
    await store({ date: "2020-01-01T00:00:00Z", checkedAt: 0 });
    await reload();
    assertEq(await shown(), "2020-01-01T00:00:00.000Z", "date after a failed request");
    assertEq(commitRequests, requests + 1, "requests after the cooldown");
    assert(Date.now() - (await stored()).checkedAt < 60000, "a failed request starts the cooldown");
    await reload();
    assertEq(commitRequests, requests + 1, "requests after a failed request");
  } finally {
    commitStatus = 200;
    await page.evaluate(() => localStorage.removeItem("lfc.siteUpdated"));
    await reload();
  }
});

test("the title reloads on the landing tab and asks for the update date again", async (page) => {
  try {
    await switchTab(page, "browse");
    await page.evaluate(() => localStorage.setItem("lfc.siteUpdated", JSON.stringify({ date: "2020-01-01T00:00:00Z" })));
    await Promise.all([page.waitForNavigation({ waitUntil: "domcontentloaded" }), page.click("#home-link")]);
    await waitForBoot(page);
    await page.waitForSelector("#panel-lists:not([hidden])", { timeout: 10000 });
    await page.waitForSelector("#site-updated:not([hidden])", { timeout: 5000 });
    assertEq(await page.$eval("#site-updated", (e) => e.dateTime), "2026-10-19T01:56:12.000Z", "stale update date kept");
  } finally {
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForBoot(page);
  }
});

test("loads the v2 data set: records, enums and the file manifest", async (page) => {
  const s = await app(page);
  assert(s, "the app exposes no window.__proto debug hook");
  assertAtLeast(s.recordCount, 6000, "record count");
  assertEq(s.schemaVersion, 2, "enums.json schema_version");
  assertAtLeast(s.sourceTypes.length, 13, "source type count");
});

test("every source type in the data has a contract", async (page) => {
  const missing = await page.evaluate(() => {
    const s = window.__proto;
    return s.sourceTypes.filter((t) => !s.contracts[t]);
  });
  assertEq(missing.length, 0, `types without a contract: ${missing.join(", ")}`);
});

test("contracts are indicators: a known field is legal on any type, an unknown key is not", async (page) => {
  const out = await page.evaluate(() => {
    const s = window.__proto;
    const codes = (r) => s.validate(r).errors.map((e) => `${e.field}:${e.code}`);
    const base = s.sampleRecord("quest_reward");
    if (!base) return null;
    const clone = () => JSON.parse(JSON.stringify(base));

    const withContainer = clone();
    withContainer.source.container = s.enums.containers[0].symbol;

    const withRetired = clone();
    withRetired.source.dungeon = "FUNGAL_GROTTO_I";

    const missingRequired = {
      id: 1, source: { type: "luxury" }, cost: [],
      availability: { version: base.availability.version },
    };
    return {
      base: codes(base),
      container: codes(withContainer),
      retired: codes(withRetired),
      missingRequired: codes(missingRequired),
    };
  });
  assert(out, "no quest_reward record in the data set to test against");
  assertEq(out.base.length, 0,
    `the sample quest_reward does not validate clean to begin with: ${out.base.join(", ")}`);
  assertEq(out.container.length, 0,
    `a container on a quest_reward is still rejected: ${out.container.join(", ")}`);
  assert(out.retired.includes("source.dungeon:field_not_allowed"),
    `a retired source key is no longer caught: [${out.retired.join(", ")}]`);
  assert(out.missingRequired.includes("source.vendor:required_field_missing"),
    `a per-type required field stopped being required: [${out.missingRequired.join(", ")}]`);
});

test("no record carries a de-baked-away field or a joined source string", async (page) => {
  const bad = await page.evaluate(() => {
    const out = { dungeon: 0, quest_note: 0, achievement_note: 0, joined: 0, flags: 0,
      enumFlags: "flags" in window.__proto.enums };
    for (const r of window.__proto.records()) {
      const s = r.source || {};
      if ("flags" in r) out.flags++;
      if ("dungeon" in s) out.dungeon++;
      if ("quest_note" in s) out.quest_note++;
      if ("achievement_note" in s) out.achievement_note++;
      for (const v of Object.values(s)) {
        if (typeof v === "string" && v.includes(" + ")) out.joined++;
      }
    }
    return out;
  });
  assertEq(bad.dungeon, 0, "records still carrying source.dungeon");
  assertEq(bad.quest_note, 0, "records still carrying source.quest_note");
  assertEq(bad.achievement_note, 0, "records still carrying source.achievement_note");
  assertEq(bad.joined, 0, 'records carrying the " + " source separator');
  assertEq(bad.flags, 0, "records still carrying flags");
  assertEq(bad.enumFlags, false, "enums still carry a flag vocabulary");
});

test("the location axis is split: zones in location, places in place, notes free text", async (page) => {
  const bad = await page.evaluate(() => {
    const s = window.__proto;
    const zones = new Set(s.enums.locations.map((l) => l.symbol));
    const places = new Set((s.enums.places || []).map((p) => p.symbol));
    const out = { placeInLocation: [], zoneInPlace: [], symbolInNote: [] };
    for (const r of s.records()) {
      const src = r.source || {};
      if (src.location && places.has(src.location) && !zones.has(src.location)) {
        out.placeInLocation.push(`${r.id}:${src.location}`);
      }
      if (src.place && zones.has(src.place) && !places.has(src.place)) {
        out.zoneInPlace.push(`${r.id}:${src.place}`);
      }
      if (src.note && (zones.has(src.note) || places.has(src.note))) {
        out.symbolInNote.push(`${r.id}:${src.note}`);
      }
    }
    return {
      a: out.placeInLocation.slice(0, 5),
      b: out.zoneInPlace.slice(0, 5),
      c: out.symbolInNote.slice(0, 5),
    };
  });
  assertEq(bad.a.length, 0, `place symbols in source.location: ${bad.a.join(", ")}`);
  assertEq(bad.b.length, 0, `zone symbols in source.place: ${bad.b.join(", ")}`);
  assertEq(bad.c.length, 0, `vocabulary symbols in source.note: ${bad.c.join(", ")}`);
});

test("the de-bake produced real multi-source items", async (page) => {
  const multi = await page.evaluate(() => {
    const byId = new Map();
    for (const r of window.__proto.records()) {
      byId.set(r.id, (byId.get(r.id) || 0) + 1);
    }
    let n = 0;
    for (const c of byId.values()) if (c > 1) n++;
    return n;
  });
  assertAtLeast(multi, 500, "items with more than one source record");
});

test("browse: the grid renders and an item detail lists every source record", async (page) => {
  await switchTab(page, "browse");
  await page.waitForSelector("#panel-browse .browse-card", { timeout: 15000 });
  const cards = await page.$$eval("#panel-browse .browse-card", (n) => n.length);
  assertAtLeast(cards, 10, "visible browse cards");
  await page.click("#panel-browse .browse-card");
  await page.waitForSelector("#browse-detail:not([hidden])", { timeout: 10000 });
  const rows = await page.$$eval("#browse-detail .browse-source-rec", (n) => n.length);
  assertAtLeast(rows, 1, "source records in the item detail");
});

test("a price shows its currency's icon, named in its alternative text, and the name itself when the icon does not load", async (page) => {
  await switchTab(page, "browse");
  await page.$eval("#browse-search", (e) => { e.value = "87709"; e.dispatchEvent(new Event("input", { bubbles: true })); });
  await page.waitForFunction(() => document.querySelectorAll("#browse-grid .browse-card").length === 1, { timeout: 10000 });
  await page.click("#browse-grid .browse-card");
  await page.waitForSelector("#browse-detail .cost .currency-icon", { timeout: 10000 });
  const icon = await page.$eval("#browse-detail .cost .currency-icon", (e) => ({ src: e.src, alt: e.alt, title: e.title }));
  assertEq(icon.alt, "Crowns", "alternative text");
  assertEq(icon.title, "Crowns", "tooltip");
  assert(icon.src.startsWith("https://esoicons.uesp.net/esoui/art/currency/"), `the icon is not hotlinked from UESP: ${icon.src}`);
  await page.$eval("#browse-detail .cost .currency-icon", (e) => e.dispatchEvent(new Event("error")));
  assertEq(await page.$eval("#browse-detail .cost", (e) => e.textContent), "65\u00a0Crowns", "price without its icon");
});

test("maintenance/Sources: every leaf is placed or falls into the computed catch-all", async (page) => {
  await switchTab(page, "maintenance");
  await page.click("#maint-tab-sources");
  await page.waitForFunction(
    () => document.querySelector("#panel-maintenance").textContent.includes("Other"),
    { timeout: 10000 },
  );
  const t = await page.evaluate(() => window.__proto.taxonomy());
  assertAtLeast(t.leaves.length, 13, "enumerated leaves");
  const placed = new Set(t.groups.flatMap((g) => g.leaves));
  const missing = t.leaves.filter((l) => !placed.has(l) && !t.catchAll.includes(l));
  assertEq(missing.length, 0, `leaves neither grouped nor in the catch-all: ${missing.join(", ")}`);
  assertEq(t.catchAll.length, 0,
    `nothing should be unplaced now, got [${t.catchAll.join(", ")}]`);

  const crown = t.groups.find((g) => g.id === "crown");
  assert(crown, `no group derived for the crown_ prefix: [${t.groups.map((g) => g.id).join(", ")}]`);
  for (const leaf of ["crown_store", "crown_crate"]) {
    assert(crown.leaves.includes(leaf), `${leaf} is not under its own prefix`);
  }
  assert(t.groups.some((g) => g.id === "guild"), "guild_gift is still unplaced");

  const labels = await page.$$eval("#panel-maintenance .tax-group-head strong",
    (n) => n.map((e) => e.textContent.trim()));
  for (const gone of ["Crown Gems", "Currency", "Tome Points", "Housing Editor"]) {
    assert(!labels.includes(gone), `the hand-drawn group "${gone}" is still shown`);
  }
});

test("validation rejects a record that violates its type contract", async (page) => {
  const res = await page.evaluate(() => {
    const s = window.__proto;
    const bad = { id: 1, source: { type: "dungeon_drop" }, cost: [], availability: { version: "NONE" } };
    const ok = { id: 1, source: { type: "dungeon_drop",
                                  locations: [{ location: s.enums.locations[0].symbol }] },
                 cost: [], availability: { version: "NONE" } };
    return { bad: s.validate(bad).errors.length, ok: s.validate(ok).errors.length };
  });
  assertAtLeast(res.bad, 1, "a dungeon_drop with no location must fail validation");
  assertEq(res.ok, 0, "a well-formed dungeon_drop must validate");
});

test("note is accepted on every source type", async (page) => {
  const failures = await page.evaluate(() => {
    const s = window.__proto;
    const out = [];
    for (const t of s.sourceTypes) {
      const rec = s.sampleRecord(t);
      if (!rec) continue;
      const withNote = JSON.parse(JSON.stringify(rec));
      withNote.source.note = "a one-off qualifier";
      const errs = s.validate(withNote).errors;
      if (errs.length) out.push(`${t}: ${errs[0]}`);
    }
    return out;
  });
  assertEq(failures.length, 0, `note rejected on: ${failures.join("; ")}`);
});

test("batch edit: filtering and the virtualised table survive a full-set render", async (page) => {
  await switchTab(page, "advanced");
  await page.waitForSelector("#panel-advanced table tbody tr", { timeout: 20000 });
  const rows = await page.$$eval("#panel-advanced table tbody tr", (n) => n.length);
  assert(rows > 0 && rows < 400, `virtualised window should be small, got ${rows} rows`);
});

test("batch edit: the form renders note, rarity and notes, and follows source.type", async (page) => {
  await switchTab(page, "advanced");
  await page.waitForSelector("#panel-advanced table tbody tr", { timeout: 20000 });
  await page.click("#panel-advanced table tbody tr");
  await page.waitForSelector('[data-field="notes"]', { timeout: 10000 });
  for (const sel of ['[data-field="notes"]', ".note-combo", '[name="rarity"], [data-field="rarity"]']) {
    const n = await page.$$eval(sel, (e) => e.length).catch(() => 0);
    assertAtLeast(n, 1, `form is missing ${sel}`);
  }
  const before = await page.$$eval("form [data-field], form select, form input", (n) => n.length);
  await page.select('[name="source.type"]', "dungeon_drop");
  await page.waitForFunction(
    () => !!document.querySelector(".placement-list"),
    { timeout: 10000 },
  );
  const after = await page.$$eval("form [data-field], form select, form input", (n) => n.length);
  assert(after > 0 && before > 0, "form fields did not render");
  const notes = await page.$$eval(".note-combo", (n) => n.length);
  assertAtLeast(notes, 1, "note combo missing after a source.type switch");
});

test("note picker and validation follow FC source rendering", async (page) => {
  const cases = await page.evaluate(async () => {
    const { renderForm } = await import("./form.js");
    const { validateRecord } = await import("./validate.js");
    const enums = await (await fetch("./data/enums.json")).json();
    const pair = [{ zone: "DUNG_IA" }, { event: "HIGHSEAS" }];
    function check(source, cost = []) {
      const row = { id: 999994, source, cost, availability: { version: "HOMESTEAD" } };
      const picker = !!renderForm(row, enums, () => {}).querySelector(".note-combo select");
      source.note = pair;
      const errors = validateRecord(row, enums).errors.filter(e => e.field === "source.note");
      const add = !!renderForm(row, enums, () => {}).querySelector('[data-action="add-note"]');
      return { source, picker, add, valid: !errors.length };
    }
    const price = [{ currency: "GOLD", amount: 1 }];
    return {
      supported: [check({ type: "drop" }), check({ type: "guild_gift" }), check({ type: "recipe" }),
        check({ type: "quest_reward" }), check({ type: "dungeon_drop", locations: [{ location: "ALIKR" }] }, price)],
      unsupported: ["vendor", "crown_crate", "event_drop", "companion", "container"].map(type => check({ type })),
      conflicts: [check({ type: "drop", npc_group: "ENEMY_RND" }), check({ type: "recipe", event: "HIGHSEAS" }),
        check({ type: "quest_reward", vendor: "AF" }), check({ type: "quest_reward", quest: 0 }),
        check({ type: "guild_gift" }, price)],
    };
  });
  for (const c of cases.supported) assert(c.picker && c.add && c.valid, JSON.stringify(c));
  for (const c of cases.unsupported) assert(!c.picker && !c.add && !c.valid, JSON.stringify(c));
  for (const c of cases.conflicts) assert(!c.valid, JSON.stringify(c));
});

test("drop note references round-trip and reject partial or duplicate choices", async (page) => {
  const result = await page.evaluate(async () => {
    const { renderForm, saveNoteDefinition } = await import("./form.js");
    const { validateRecord } = await import("./validate.js");
    const { noteLabel, noteItemIds } = await import("./data.js");
    const enums = await (await fetch("./data/enums.json")).json();
    enums.events = [{ symbol: "TEST", si: "SI_FURC_EVENT_TEST", name: "Test Festival" }];
    const record = { id: 999994, source: { type: "drop" }, cost: [], availability: { version: "HOMESTEAD" } };
    const form = renderForm(record, enums, () => {}, { records: [] });
    document.body.append(form);
    const errors = () => validateRecord(record, enums).errors.filter(e => e.field === "source.note").map(e => e.code);
    const type = kind => {
      const select = form.querySelector(".note-combo select");
      select.value = kind;
      select.dispatchEvent(new Event("change"));
    };
    const pick = query => {
      const text = [...form.querySelectorAll('[data-field="source.note"]')].at(-1);
      text.value = query;
      text.dispatchEvent(new Event("input"));
      text.closest(".note-field").querySelector(".note-results button").click();
      return structuredClone(record.source.note);
    };
    try {
      type("event");
      const partial = errors();
      const event = pick("Test Festival");
      type("zone");
      const zone = pick("DUNG_IA");
      type("npc");
      const npc = pick("ENEMY_AUTOMATON");
      type("item");
      const itemId = noteItemIds()[0];
      const item = pick(noteLabel(enums, { item: itemId }) + " (" + itemId + ")");
      type("craft");
      pick("Clothing");
      form.querySelector('[data-action="add-note"]').click();
      pick("Clothing");
      const duplicate = errors();
      const pair = pick("Alchemy");
      const valid = !errors().length && !saveNoteDefinition(record, { enums });
      const reopened = renderForm(record, enums, () => {});
      const labels = [...reopened.querySelectorAll('[data-field="source.note"]')].map(e => e.value);
      form.querySelector(".note-combo .clear-link").click();
      const single = record.source.note;
      record.source.type = "crown_store";
      return { partial, event, zone, npc, item, itemId, duplicate, pair, valid, labels, single,
        blocked: errors(), preview: noteLabel(enums, pair) };
    } finally { form.remove(); }
  });
  assert(result.partial.includes("note_reference") && result.duplicate.includes("note_reference"), "invalid references accepted");
  assertEq(result.event.event, "TEST", "event vocabulary");
  assertEq(result.zone.zone, "DUNG_IA", "zone vocabulary");
  assertEq(result.npc.npc, "ENEMY_AUTOMATON", "NPC vocabulary");
  assertEq(result.item.item, result.itemId, "item name lookup");
  assert(result.valid && result.blocked.includes("note_source"), "reference source validation");
  assertEq(result.pair[0].craft, "CLOTHING", "first craft");
  assertEq(result.single.craft, "ALCHEMY", "remaining reference");
  assertEq(result.labels.join(" / "), result.preview, "reopened names match the preview");
});

test("reusable notes require confirmation and save a key alongside its definition", async (page) => {
  const result = await page.evaluate(async () => {
    const { renderForm, saveNoteDefinition } = await import("./form.js");
    const { DirtyBuffer } = await import("./diff.js");
    const { libraryStrings, setStrings } = await import("./data.js");
    const enums = await (await fetch("./data/enums.json")).json();
    const key = "SI_FURC_NOTE_TEST_EXISTING";
    enums.note_strings = [{ symbol: key, si: key, name: "Existing note" }];

    const record = { id: 999994, source: { type: "drop", note: key }, cost: [], availability: { version: "HOMESTEAD" } };
    const previous = libraryStrings();
    setStrings({ en: { [key]: "Existing note" } });
    try {
      const state = { enums, buffer: new DirtyBuffer() };
      const form = renderForm(record, enums, () => {}, { records: [record] });
      document.body.append(form);
      const text = form.querySelector('[data-field="source.note"]');
      const enter = value => { text.value = value; text.dispatchEvent(new Event("input")); };
      const start = text.value;
      text.focus();
      const offered = form.querySelector(".note-field details[open] .note-results button")?.textContent;
      enter("nt exst");
      form.querySelector(".note-results button").click();
      const reused = text.value === "Existing note" && record.source.note === key &&
        !saveNoteDefinition(record, state) && state.buffer.size() === 0;
      enter("existing note");
      const existing = record.source.note;
      enter("Test renewable note");
      const blocked = !!saveNoteDefinition(record, state) && state.buffer.size() === 0;
      form.querySelector(".note-field input[type=checkbox]").click();
      const saved = saveNoteDefinition(record, state);
      const definition = state.buffer.list()[0];
      enter("");
      form.remove();
      return { start, offered, reused, existing, blocked, saved, definition, cleared: !record.source.note };
    } finally {
      setStrings(previous);
    }
  });
  assertEq(result.start, "Existing note", "published key shows its wording");
  assertEq(result.offered, "Existing note", "focus offers wording instead of the key");
  assert(result.reused, "picking a fuzzy match must reuse its key without a new definition");
  assertEq(result.existing, "SI_FURC_NOTE_TEST_EXISTING", "exact wording reuses the key");
  assert(result.blocked && result.cleared, "creation and removal must be explicit");
  assertEq(result.saved, "", "confirmed note rejected");
  assertEq(result.definition.value, "SI_FURC_NOTE_TEST_RENEWABLE_NOTE", "generated key");
  assertEq(result.definition.meta.name, "Test renewable note", "English definition lost");
});

test("Batch edit Discard only resets unsaved draft changes", async (page) => {
  try {
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForBoot(page);
    await switchTab(page, "advanced");
    const rec = await page.evaluate(() => window.__proto.sampleRecord("luxury"));
    await selectRecord(page, rec._key, rec.id);
    const disabled = () => page.$$eval("#detail .form-actions button", (bs) => bs.find((b) => b.textContent === "Discard").disabled);
    assert(await disabled(), "pristine draft can be discarded");
    const notes = '#detail [data-field="notes"]';
    const before = await page.$eval(notes, (e) => e.value);
    await page.$eval(notes, (e) => { e.value += " contributor note"; e.dispatchEvent(new Event("input", { bubbles: true })); });
    assert(!await disabled(), "changed draft cannot be discarded");
    await page.$$eval("#detail .form-actions button", (bs) => bs.find((b) => b.textContent === "Discard").click());
    assertEq(await page.$eval(notes, (e) => e.value), before, "Discard did not restore draft");
    assert(await disabled(), "discarded draft is still dirty");
    await page.$eval(notes, (e) => { e.value += " saved note"; e.dispatchEvent(new Event("input", { bubbles: true })); });
    await page.click("#detail .form-actions .btn-primary");
    assert(await disabled(), "saved queued edit can still be discarded");
    assert((await diffLines(page)).some((l) => l.op === "update"), "save did not queue update");
  } finally {
    await page.evaluate(() => window.__proto.forgetPending());
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForBoot(page);
  }
});

test("maintenance sourceless rows offer Add source with the item prefilled", async (page) => {
  try {
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForBoot(page);
    await switchTab(page, "maintenance");
    await page.select("#maint-filter", "sourceless");
    await page.waitForSelector("#maint-body .maint-actions button");
    const id = await page.$eval("#maint-body tr:not(.spacer) td:nth-child(2)", (e) => Number(e.textContent));
    await page.$$eval("#maint-body tr:not(.spacer) .maint-actions button", (bs) => bs.find((b) => b.textContent === "Add source").click());
    assertEq(await page.evaluate(() => window.__proto.editing().id), id, "Add source lost item id");
    assert(await page.evaluate(() => window.__proto.editing()._isNew), "Add source edits rumour instead of adding source");
  } finally {
    await page.evaluate(() => window.__proto.forgetPending());
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForBoot(page);
  }
});

test("maintenance: the health filters compute", async (page) => {
  await switchTab(page, "maintenance");
  await page.waitForSelector("#maint-filter", { timeout: 10000 });
  const opts = await page.$$eval("#maint-filter option", (o) => o.map((x) => x.value));
  assertAtLeast(opts.length, 3, "health filter options");
  for (const want of ["invalid", "repeatednotes", "unplacedleaves"]) {
    assert(opts.includes(want), `expected a "${want}" filter, got ${opts.join(", ")}`);
  }
});

test("maintenance: a freshly regenerated data set has zero invalid records", async (page) => {
  await switchTab(page, "maintenance");
  await page.select("#maint-filter", "invalid");
  await page.waitForFunction(
    () => document.querySelector("#maint-count")?.textContent.trim().length > 0,
    { timeout: 10000 },
  );
  const count = await page.$eval("#maint-count", (e) => e.textContent);
  assert(/\b0\b/.test(count), `expected 0 invalid records, got "${count}"`);
});

test("maintenance: repeated free-text notes are offered as promotion candidates", async (page) => {
  await switchTab(page, "maintenance");
  await page.select("#maint-filter", "repeatednotes");
  await page.waitForFunction(
    () => document.querySelector("#maint-body")?.childElementCount > 0,
    { timeout: 10000 },
  );
  const rows = await page.$$eval("#maint-body tr", (n) => n.length);
  assertAtLeast(rows, 1, "repeated-note rows");
});

test("the text checks are always grouped, with no switch", async (page) => {
  await switchTab(page, "maintenance");
  assertEq(await page.$("#maint-group"), null, "the Group by switch is still there");
  let promoted = false;
  for (const f of ["repeatednotes", "notesymbol", "datanote", "unplacedleaves"]) {
    await page.select("#maint-filter", f);
    await page.waitForFunction(
      () => document.querySelector("#maint-count")?.textContent.trim().length > 0,
      { timeout: 10000 });
    const rows = await page.$$eval("#maint-body tr", (n) => n
      .filter((tr) => tr.cells.length > 1)
      .map((tr) => ({ group: tr.classList.contains("maint-row-group"),
        text: tr.textContent, label: tr.querySelector(".maint-detail")?.title || "" })));
    for (const r of rows) {
      assert(r.group, `${f} shows an ungrouped record row: ${r.text.slice(0, 80)}`);
      assert(/\d[\d,]* records/.test(r.text), `${f} group row has no count: ${r.text.slice(0, 80)}`);
    }
    if (f === "repeatednotes") {
      assertAtLeast(rows.length, 1, "no repeated-note groups to promote from");
      const labels = rows.map((r) => r.label);
      assertEq(new Set(labels).size, labels.length, "a text is split over two group rows");
      await page.$$eval("#maint-body tr.maint-row-group button", (bs) => {
        bs.find((b) => /promote/i.test(b.textContent)).click();
      });
      await page.waitForFunction(() => document.querySelector("#maint-enum-meta-name")?.value,
        { timeout: 5000 });
      const name = await page.$eval("#maint-enum-meta-name", (e) => e.value);
      assertEq(name, rows[0].label, "promote did not prefill the group's text");
      promoted = true;
      await page.click("#maint-tab-check");
    }
  }
  assert(promoted, "promote was never exercised");
});

test("maintenance/Sources: a leaf chip jumps to Find an item filtered to that leaf", async (page) => {
  await switchTab(page, "maintenance");
  await page.click("#maint-tab-sources");
  await page.waitForSelector("#panel-maintenance .tax-chip", { timeout: 10000 });
  await page.$$eval("#panel-maintenance .tax-chip", (chips) => {
    const hit = chips.find((c) => /guild_gift/.test(c.textContent));
    (hit || chips[0]).click();
  });
  await page.waitForSelector("#panel-browse:not([hidden])", { timeout: 10000 });
  const active = await page.$eval("#panel-browse .is-active", (e) => e.textContent)
    .catch(() => "");
  assert(active.length > 0, "Find an item did not focus a facet after the chip click");
});

test("luxury: paste, preview and commit reach the shared dirty buffer", async (page) => {
  await switchTab(page, "luxury");
  await page.waitForSelector("#lux-paste", { timeout: 10000 });
  const before = await page.$eval("#pending-count", (e) => e.textContent);
  await page.type("#lux-paste", "126560, 25000\n");
  await page.click("#lux-parse");
  await page.waitForFunction(
    () => document.querySelectorAll("#lux-preview-body tr").length > 0,
    { timeout: 10000 },
  );
  await page.click("#lux-commit");
  await page.waitForFunction(
    (prev) => document.querySelector("#pending-count").textContent !== prev,
    { timeout: 10000 }, before,
  );
  const after = await page.$eval("#pending-count", (e) => e.textContent);
  assert(/[1-9]/.test(after), `expected pending edits, got "${after}"`);
});

test("luxury: titled, advanced folded away, one line per item", async (page) => {
  await switchTab(page, "luxury");
  await page.waitForSelector("#lux-paste", { timeout: 10000 });

  assertEq(await page.$eval(".lux-title", (e) => e.textContent.trim()), "Luxury Furnisher",
    "the screen is not titled Luxury Furnisher");
  assertEq(await page.$(".zanil-caption"), null, "the portrait still carries a caption");

  assert(await page.$eval("#lux-advanced-fields", (e) => e.offsetParent === null),
    "the advanced fields are shown to everyone");
  await page.click("#lux-advanced");
  assert(await page.$eval("#lux-advanced-fields", (e) => e.offsetParent !== null),
    "the advanced switch does not reveal them");
  await page.click("#lux-advanced");
  assertEq(await page.$("#lux-show-icons"), null, "the icon toggle survived");
  const heads = await page.$$eval("table.lux-preview thead th", (ts) => ts.map((t) => t.textContent.trim()));
  assertEq(heads[0], "", "the icon column still has a heading");

  await page.$eval("#lux-date", (e) => {
    e.value = "2026-09-19";                       // a Saturday
    e.dispatchEvent(new Event("change", { bubbles: true }));
  });
  assertEq(await page.$eval("#lux-date", (e) => e.value), "2026-09-18",
    "a Saturday did not snap back to its Friday");

  await page.$eval("#lux-paste", (e) => { e.value = ""; });
  await page.type("#lux-paste", "211032, 25000\n126560, 50000\n126561, 99999\n");
  await page.click("#lux-parse");
  await page.waitForFunction(
    () => document.querySelectorAll("#lux-preview-body tr").length === 3, { timeout: 10000 });
  const rows = await page.$$eval("#lux-preview-body tr", (trs) => trs.map((tr) => ({
    h: tr.getBoundingClientRect().height,
    price: tr.querySelector(".lux-price-effect")?.textContent.trim() ?? "",
  })));
  const tallest = Math.max(...rows.map((r) => r.h));
  const shortest = Math.min(...rows.map((r) => r.h));
  assertEq(tallest, shortest, `a preview row wraps: heights ${rows.map((r) => r.h).join(", ")}`);
  for (const r of rows) {
    assert(/^[+*-]?[\d,]+g$/.test(r.price), `price cell is not one token: "${r.price}"`);
  }
  await page.click("#lux-clear");
});

test("change list: a new record names its vendor once and carries no ordinal", async (page) => {
  await switchTab(page, "luxury");
  await page.waitForSelector("#lux-paste", { timeout: 10000 });
  await page.$eval("#lux-paste", (e) => { e.value = ""; });
  await page.type("#lux-paste", "211032, 25000\n");
  await page.click("#lux-parse");
  await page.waitForFunction(
    () => document.querySelectorAll("#lux-preview-body tr").length > 0,
    { timeout: 10000 },
  );
  await page.click("#lux-commit");
  await page.waitForFunction(
    () => /[1-9]/.test(document.querySelector("#pending-count").textContent),
    { timeout: 10000 },
  );

  await page.click("#btn-submit");
  await page.waitForSelector("#modal.open", { timeout: 10000 });
  await page.waitForSelector(".chg-table .chg-row", { timeout: 10000 });
  const rows = await page.$$eval(".chg-table .chg-row", (trs) => trs.map((tr) => ({
    item: tr.querySelector(".chg-item")?.textContent ?? "",
    record: tr.querySelector(".chg-record")?.textContent ?? "",
  })));
  const mine = rows.filter((r) => r.item.includes("211032"));
  assertAtLeast(mine.length, 1, "no change-list row for the record just added");
  for (const r of mine) {
    assert(!/\(\d+ of \d+\)/.test(r.record),
      `a new record is numbered among the item's others: "${r.record}"`);
    const vendor = "Luxury Furnisher";
    const times = r.record.split(vendor).length - 1;
    assertEq(times, 1, `the vendor is named ${times} times in "${r.record}"`);
  }
  await page.click("#modal-close");
});

test("icons: the loader accepts the dataset that covers the furniture range", async (page) => {
  // The overlay loads on requestIdleCallback, so it may not have started yet.
  await page.waitForFunction(
    () => window.__proto.refData && window.__proto.refData().state !== "unloaded",
    { timeout: 10000 },
  );
  const state = await page.evaluate(() => window.__proto.refData().state);
  assertEq(state, "ready", "the reference overlay did not load");

  // An id the shipped meta dataset covers. The FIRST ask fetches the shard and returns null by design, so the test asks again after it lands
  const id = await page.evaluate(async () => {
    const r = await fetch("./reference-data/manifest.json");
    const m = await r.json();
    const shard = m.datasets?.meta?.shards?.[0];
    if (!shard) return null;
    const rows = (await (await fetch(`./reference-data/${shard.file}`)).text())
      .split("\n").filter(Boolean).map((l) => JSON.parse(l));
    return rows[0]?.id ?? null;
  });
  assert(Number.isInteger(id), "the shipped meta dataset has no records");

  const rec = await page.evaluate(async (want) => {
    const f = window.__proto.refData();
    f.meta(want);
    for (let i = 0; i < 40 && !f.meta(want); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    return f.meta(want);
  }, id);
  assert(rec && typeof rec.name === "string",
    `the loader does not read the dataset that covers the furniture range (id ${id})`);
});

test("icons: browsing paints game icons rather than the placeholder", async (page) => {
  await page.waitForFunction(
    () => window.__proto.refData && window.__proto.refData().state === "ready",
    { timeout: 10000 },
  );
  await switchTab(page, "browse");
  await page.waitForSelector("#panel-browse .browse-card", { timeout: 15000 });
  await page.waitForFunction(
    () => [...document.querySelectorAll("#panel-browse .browse-card img.ext-icon")]
      .some((i) => i.complete && i.naturalWidth > 0),
    { timeout: 15000 },
  );

  const painted = await page.evaluate(() => {
    const cards = document.querySelectorAll("#panel-browse .browse-card");
    const imgs = [...document.querySelectorAll("#panel-browse .browse-card img.ext-icon")];
    return {
      total: cards.length,
      icons: imgs.length,
      placeholders: document.querySelectorAll(
        "#panel-browse .browse-card .ext-icon-placeholder").length,
      loaded: imgs.filter((i) => i.naturalWidth > 0).length,
      src: imgs[0]?.src || "",
    };
  });
  assert(painted.loaded > 0,
    `no icon painted (${painted.icons} img of ${painted.total} cards)`);
  assert(painted.icons > painted.placeholders,
    `${painted.placeholders} of ${painted.total} cards still show the `
    + `placeholder and only ${painted.icons} an icon`);
  assert(/^https?:\/\/esoicons\.uesp\.net\/esoui\/art\/icons\/[^/]+\.png$/
    .test(painted.src), `the composed icon URL is ${painted.src}`);
  assert(externalImages.some((u) => u.includes("esoicons.uesp.net")),
    "the page never asked the icon CDN for anything");
});

test("the tab bar is Lists, Catalogue, Luxury, Crown, Batch edit, Maintenance, Names, About", async (page) => {
  const labels = await page.$$eval("#tab-bar > button", (bs) => bs.map((b) => b.textContent.trim()));
  assertEq(labels.join(", "), "Lists, Catalogue, Luxury, Crown, Batch edit, Maintenance, Names, About", "the tab bar");
  assertEq(await page.$eval("#tab-browse > span", (s) => s.getAttribute("aria-hidden") + " " + s.className), "true ico ico-book-open", "the Catalogue icon is hidden from screen readers");
  assertEq(await page.$("header input, header form"), null, "the header still has a search box");
  const footerAbout = await page.$$eval("footer a, footer button",
    (els) => els.filter((e) => /about/i.test(e.textContent)).length);
  assertEq(footerAbout, 0, "the footer still links About");

  await switchTab(page, "about");
  const stored = await page.evaluate(() => localStorage.getItem("furcat-last-tab"));
  assert(stored !== "about", "About was remembered as the landing tab");
});

test("lists: create, add from Browse in two clicks, pill, rename, copy and import back", async (page) => {
  // No reload: later tests read the change buffer earlier ones left in the page. The test deletes its list again instead.
  const deleteShown = () => page.evaluate(() => {
    [...document.querySelectorAll("#lists-main .lists-head button")].find((b) => b.textContent.endsWith("Delete"))?.click();
    [...document.querySelectorAll("#lists-main .lists-confirm button")].find((b) => b.textContent === "Delete it")?.click();
  });
  try {
    await switchTab(page, "lists");
    assertEq(await page.$eval("#lists-transfer", (d) => d.open), false, "the import and export box starts open");
    await page.type("#lists-new-name", "Kitchen");
    await page.click("#lists-new button");
    await page.waitForFunction(() => document.querySelector("#lists-main h2")?.textContent === "Kitchen");

    await switchTab(page, "browse");
    await page.evaluate(() => {
      [...document.querySelectorAll("#browse-facet-list .browse-facet-link")].find((b) => /All items/.test(b.textContent))?.click();
      document.querySelector("#browse-detail .browse-detail-close")?.click();
      const b = document.querySelector("#browse-search");
      b.value = "94116";
      b.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const card = "#browse-grid .browse-card";
    await page.waitForFunction((sel) => [...document.querySelectorAll(sel)].some((c) => c.textContent.includes("#94116")), {}, card);
    await page.$$eval(card, (cs) => cs.find((c) => c.textContent.includes("#94116")).querySelector(".browse-card-list").click());
    await page.waitForSelector("dialog.list-pick[open]");
    assertEq(await page.$eval(".list-pick-select", (s) => s.value), "Kitchen", "the dialog does not offer the only list first");
    assertEq(await page.$eval("#browse-detail", (d) => d.hidden), true, "the + List button also opened the item");
    await page.click(".list-pick-ok");
    await page.waitForFunction((sel) => [...document.querySelectorAll(sel)]
      .some((c) => c.textContent.includes("#94116") && c.querySelector(".lists-pill")?.textContent === "Kitchen"), {}, card);

    await switchTab(page, "lists");
    await page.waitForFunction(() => document.querySelector(".lists-item")?.textContent.includes("#94116"));
    await page.click(".lists-item-name");
    const ways = await page.$eval(".lists-item-ways", (u) => (u.hidden ? "" : u.textContent));
    assert(ways.length > 0 && !ways.includes("Not in the catalogue"), `the item shows no way to get it: ${ways}`);
    assertEq(await page.$eval(".lists-item", (li) => li.classList.contains("is-open")), true, "the open item does not grow its icon");
    await page.click("#lists-main .lists-title-button");
    await page.$eval("#lists-main .lists-title-edit", (i) => { i.value = "Hall: west"; });
    await page.focus("#lists-main .lists-title-edit");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector("#lists-main h2")?.textContent === "Hall: west");

    await page.evaluate(() => {
      window.__copied = null;
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: (t) => { window.__copied = t; return Promise.resolve(); } }, configurable: true,
      });
    });
    await page.$eval("#lists-transfer", (d) => { d.open = true; });
    assertEq(await page.$eval("#lists-text", (t) => t.value), "FURC LIST Hall: west: 94116", "the box for the selected list");
    assertEq(await page.$eval("#lists-import", (b) => b.disabled), true, "Import is offered for the untouched export");
    await page.click("#lists-copy");
    await page.waitForFunction(() => window.__copied !== null);
    const text = await page.evaluate(() => window.__copied);
    assertEq(text, "FURC LIST Hall: west: 94116", "the export line");
    assertEq(await page.$eval("#lists-status", (p) => p.textContent), "Copied to clipboard", "the copy confirmation");
    const labels = await page.$$eval("#panel-lists button, #panel-lists .btn-like", (bs) => bs.filter((b) => b.offsetParent && !b.closest(".lists-items")).map((b) => b.textContent.trim()));
    assertEq(labels.filter((l, i) => labels.indexOf(l) !== i).join(", "), "", "labels shared by two controls on the Lists tab");

    await deleteShown();
    await page.waitForFunction(() => document.querySelector("#lists-index")?.textContent.includes("No lists yet"));
    assertEq(await page.$eval("#lists-text", (t) => t.value), "FURC FAVES:", "the box once the list is gone and the favourites are shown");
    await page.$$eval("#lists-index .lists-index-item", (bs) => bs[0].click());
    await page.$eval("#lists-text", (t, v) => { t.value = v; t.dispatchEvent(new Event("input")); }, "1,2");
    await page.click("#lists-import");
    assertEq(await page.$eval("#lists-status", (p) => p.textContent), "Ids without a list name need a selected list.", "a bare line with All lists selected");
    assertEq(await page.$eval("#lists-text", (t) => t.value), "1,2", "the refused text in the box");
    await page.$$eval("#lists-index .lists-index-item", (bs) => bs[1].click());
    await page.$eval("#lists-text", (t, v) => { t.value = v; t.dispatchEvent(new Event("input")); }, text);
    await page.click("#lists-import");
    assertEq(await page.$eval("#lists-status", (p) => p.textContent), "Imported 1 list: 1 item added", "the import report");
    assertEq(await page.$eval("#lists-text", (t) => t.value), text, "the box after the import, showing the selection again");
    assertEq(await page.$eval("#lists-import", (b) => b.disabled), true, "Import stays offered after the import");
    await page.waitForFunction(() => document.querySelector("#lists-main h2")?.textContent === "Hall: west"
      && document.querySelector(".lists-item")?.textContent.includes("#94116"));
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("lfc.lists")));
    assertEq(JSON.stringify(stored.lists), JSON.stringify([{ name: "Favorites", ids: [], faves: true }, { name: "Hall: west", ids: [94116] }]), "what is kept in the browser");

    // A paste that would drop an item asks first: Replace, Add only or Cancel.
    const other = "FURC LIST Hall: west: 132173";
    const paste = async (answer) => {
      await page.$eval("#lists-text", (t, v) => { t.value = v; t.dispatchEvent(new Event("input")); }, other);
      await page.click("#lists-import");
      const asked = await page.$eval("#lists-status", (p) => [p.firstChild.textContent, ...[...p.querySelectorAll("button")].map((b) => b.textContent)].join("|"));
      assertEq(asked, "Replacing removes 1 item(s) that the pasted text does not hold.|Replace|Add only|Cancel", "the question before items are removed");
      await page.$$eval("#lists-status button", (bs, label) => bs.find((b) => b.textContent === label).click(), answer);
      return page.evaluate(() => JSON.stringify(JSON.parse(localStorage.getItem("lfc.lists")).lists[1].ids));
    };
    assertEq(await paste("Cancel"), "[94116]", "Cancel changed the list");
    assertEq(await paste("Add only"), "[94116,130326]", "Add only, the blueprint read as its furnishing");
    await page.$eval("#lists-text", (t) => { t.value = ""; });
    assertEq(await paste("Replace"), "[130326]", "Replace");
    assertEq(await page.$eval("#lists-status", (p) => p.textContent), "Imported 1 list: 0 items added, 1 removed, 1 duplicate", "the report names what went");
  } finally {
    await switchTab(page, "lists");
    await deleteShown();
  }
});

test("lists: crafting knowledge marks Browse and list rows, links go to ESO-Hub, Forget clears it", async (page) => {
  const importText = async (text) => {
    await page.$eval("#lists-transfer", (d) => { d.open = true; });
    await page.$eval("#lists-text", (t, v) => { t.value = v; t.dispatchEvent(new Event("input")); }, text);
    await page.click("#lists-import");
  };
  const hub = (id) => `https://eso-hub.com/en/trading/${id}`;
  const furniture = (slug) => `https://eso-hub.com/en/furniture/${slug}`;
  try {
    await switchTab(page, "lists");
    await importText("FURC KNOWN 1/1: 132173,94116\nFURC UNKNOWN 1/2: 118991\nFURC LIST Knowledge test: 130326,114327");
    assertEq(await page.$eval("#lists-status", (p) => p.textContent),
      "Imported 1 list: 2 items added. Crafting knowledge: 1 known; 1 unknown, page 1 of 2 (page 2 missing), 1 not craftable skipped", "the import report, a rumour skipped");
    assertEq(await page.$eval("#lists-knowledge .lists-knowledge-status", (d) => d.textContent), "Known: 1Unknown: 1 (page 2 of 2 missing)", "the knowledge entry");
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("lfc.knowledge")));
    assertEq(JSON.stringify(stored), JSON.stringify({ learned: [], known: { total: 1, pages: [1], ids: [130326] }, unknown: { total: 2, pages: [1], ids: [114327] } }), "what is kept in the browser");
    assertEq(await page.$("#lists-knowledge .knowledge-bar"), null, "a share bar while a page is missing");
    await importText("FURC UNKNOWN 2/2:");
    assertEq(await page.$eval("#lists-knowledge .lists-knowledge-status", (d) => d.textContent), "50%Known: 1Unknown: 1", "the knowledge entry once complete");
    assertEq(await page.$eval("#lists-knowledge .knowledge-bar", (b) => `${b.getAttribute("aria-valuenow")} ${b.firstChild.style.width}`), "50 50%", "the share bar");

    await page.$$eval("#lists-index .lists-index-item", (bs) => bs.find((b) => b.title === "Knowledge test").click());
    await page.waitForFunction(() => document.querySelectorAll(".lists-item").length === 2);
    const rows = await page.$$eval(".lists-item-row", (rs) => rs.map((r) => [r.querySelector(".knowledge-mark")?.getAttribute("aria-label"),
      ...[...r.querySelectorAll("a.trade-link")].map((a) => `${a.textContent} ${a.getAttribute("aria-label")} ${a.href}`)]));
    assertEq(JSON.stringify(rows), JSON.stringify([
      ["You can craft this", `\u{1F4B0} Guild store prices on ESO-Hub ${furniture("witches-brazier-primitive-log")}`, `\u{1F4DC} Blueprint prices on ESO-Hub ${hub(132173)}`],
      ["You cannot craft this yet", `\u{1F4B0} Guild store prices on ESO-Hub ${furniture("high-elf-stool-curved")}`, `\u{1F4DC} Blueprint prices on ESO-Hub ${hub(118991)}`],
    ]), "row markers and trading links");
    assertEq(await page.$eval(".lists-item-row a.trade-link", (a) => `${a.target} ${a.rel}`), "_blank noopener noreferrer", "a trading link opens a new tab");
    const order = await page.$eval(".lists-item-row", (r) => [...r.querySelectorAll("img, .ext-icon, .lists-item-name, .knowledge-mark, a, .lists-item-tail > span:not(.trade-group), .trade-site, button:not(.lists-item-name)")]
      .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)
      .map((e) => (e.matches(".lists-item-name") ? e.lastChild.textContent : e.getAttribute("aria-label") || e.textContent)).join(" | "));
    assertEq(order.replace(/^[^|]*\| /, ""), "Witches Brazier, Primitive Log | You can craft this | EH | Guild store prices on ESO-Hub | Blueprint prices on ESO-Hub | #130326 | "
      + "Show Witches Brazier, Primitive Log in the Catalogue | Add to Favorites | Remove Witches Brazier, Primitive Log", "the order of a row");
    assertEq(await page.$eval(".lists-item-row button[title='Show in the Catalogue']", (b) => b.querySelector(".ico-book-open") && b.textContent), "", "the Catalogue button is an icon");
    // The marker stands directly before the name's first word, on its line.
    const hug = (sel) => page.$$eval(sel, (ms) => ms.map((m) => {
      if (m.parentElement.lastChild.previousSibling?.previousSibling !== m) return "not right before the name";
      const range = document.createRange();
      range.selectNodeContents(m.parentElement.lastChild);
      const text = range.getClientRects()[0], r = m.getBoundingClientRect();
      return Math.round(text.left - r.right) + (Math.abs(r.top - text.top) < text.height ? "" : " on another line");
    }));
    assert((await hug(".lists-item-row .knowledge-mark")).every((d) => /^\d+$/.test(d) && d < 12), `list row markers sit apart from the name: ${await hug(".lists-item-row .knowledge-mark")}`);
    assertEq(await page.$$eval(".lists-item-row .knowledge-mark", (ms) => ms.map((m) => m.textContent + (getComputedStyle(m).filter.includes("grayscale") ? " grey" : "")).join(", ")),
      "\u2705, \u2705 grey", "one glyph, greyed out for an unknown plan");
    assertEq(await page.$eval(".lists-item-row .lists-remove", (b) => `${b.textContent}|${b.getAttribute("aria-label")}|${b.title}|${b.classList.contains("btn-danger")}`),
      "\u{1F5D1}\uFE0F|Remove Witches Brazier, Primitive Log|Remove from this list|false", "the remove button");

    const search = async (q) => {
      await page.$eval("#lists-search", (i, v) => { i.value = v; i.dispatchEvent(new Event("input")); }, q);
      await page.waitForFunction(() => document.querySelector("#lists-matches li"));
      return page.$$eval("#lists-matches .cstore-match-id", (ss) => ss.map((s) => s.textContent));
    };
    assertEq((await search("207829")).join(" "), "#204645", "a blueprint's number offers its furnishing");
    assert((await search("Colovian Cheese Rack, Rustic")).filter((t) => t === "#204645").length === 1, "the furnishing is offered once for its name and its blueprint's");
    assert(!(await search("Colovian Cheese Rack, Rustic")).includes("#207829"), "the blueprint is not offered");
    await page.keyboard.press("Escape");

    await switchTab(page, "browse");
    await page.evaluate(() => {
      [...document.querySelectorAll("#browse-facet-list .browse-facet-link")].find((b) => /All items/.test(b.textContent))?.click();
      document.querySelector("#browse-detail .browse-detail-close")?.click();
      const b = document.querySelector("#browse-search");
      b.value = "130326";
      b.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const card = "#browse-grid .browse-card";
    await page.waitForFunction((sel) => [...document.querySelectorAll(sel)].some((c) => c.textContent.includes("#130326")), {}, card);
    assertEq(await page.$$eval(card, (cs) => cs.find((c) => c.textContent.includes("#130326")).querySelector(".knowledge-mark")?.title), "You can craft this", "the card marker");
    await page.$$eval(card, (cs) => cs.find((c) => c.textContent.includes("#130326")).click());
    await page.waitForSelector("#browse-detail:not([hidden])");
    const links = await page.$$eval("#browse-detail .browse-detail-title a.trade-link", (as) => as.map((a) => `${a.title} ${a.href}`));
    assertEq(links.join(", "), `Guild store prices on ESO-Hub ${furniture("witches-brazier-primitive-log")}, Blueprint prices on ESO-Hub ${hub(132173)}`, "detail trading links for the item and its recipe");
    // The trade links dialog: TTC on NA Xbox joins ESO-Hub, the choice is stored, and the open detail redraws with it.
    await page.click("#settings-open");
    assert(await page.$eval("#settings", (d) => d.open && document.querySelector("#ttc-server").disabled), "the dialog opens, TTC options off while TTC is");
    await page.click('#settings input[value="ttc"]');
    await page.select("#ttc-server", "us");
    await page.select("#ttc-platform", "xb");
    assertEq(await page.evaluate(() => JSON.stringify(["tradeSites", "ttcServer", "ttcPlatform"].map((k) => JSON.parse(localStorage.getItem("furcat-prefs-v1"))[k]))),
      JSON.stringify([["esohub", "ttc"], "us", "xb"]), "the choice is kept in the browser");
    await page.click("#settings .modal-close");
    await page.waitForFunction(() => document.querySelectorAll("#browse-detail .browse-detail-title a.trade-link").length === 4);
    const ttc = (name) => `https://us.tamrieltradecentre.com/xb/Trade/SearchResult?ItemNamePattern=${encodeURIComponent(name)}&lang=en-US`;
    assertEq((await page.$$eval("#browse-detail .browse-detail-links .trade-group", (gs) => gs.map((g) => g.textContent + " " + [...g.querySelectorAll("a")].map((a) => a.href).join(" ")))).join(", "),
      `EH\u{1F4B0}\u{1F4DC} ${furniture("witches-brazier-primitive-log")} ${hub(132173)}, `
      + `TTC\u{1F4B0}\u{1F4DC} ${ttc("Witches Brazier, Primitive Log")} ${ttc("Blueprint: Witches Brazier, Primitive Log")}`, "one group per chosen site, item then blueprint");
    await page.evaluate(() => {
      const p = JSON.parse(localStorage.getItem("furcat-prefs-v1"));
      ["tradeSites", "ttcServer", "ttcPlatform"].forEach((k) => delete p[k]);
      localStorage.setItem("furcat-prefs-v1", JSON.stringify(p));
    });
    assertEq(await page.$eval("#browse-detail .knowledge-mark", (m) => m.getAttribute("role") + " " + m.textContent), "img \u2705", "the detail marker");
    assertEq(await page.$eval("#browse-detail .knowledge-mark", (m) => m.parentElement.tagName), "H3", "the detail marker follows the name");
    assertEq(await page.$$eval(card, (cs) => cs.find((c) => c.textContent.includes("#130326")).querySelector(".knowledge-mark").parentElement.className), "browse-card-name", "the card marker follows the name");
    assert((await hug("#browse-detail .knowledge-mark, #browse-grid .knowledge-mark")).every((d) => /^\d+$/.test(d) && d < 12), "a Browse marker sits apart from the name");
    // A craftable no import named is "missing", rumour pairs included; anything else has no marker.
    const cardMark = async (id) => {
      await page.evaluate((id) => {
        document.querySelector("#browse-detail .browse-detail-close")?.click();
        const b = document.querySelector("#browse-search");
        b.value = id;
        b.dispatchEvent(new Event("input", { bubbles: true }));
      }, String(id));
      await page.waitForFunction((id) => [...document.querySelectorAll("#browse-grid .browse-card")].some((c) => c.textContent.includes(`#${id}`)), {}, id);
      return page.$$eval("#browse-grid .browse-card", (cs, id) => {
        const m = cs.find((c) => c.textContent.includes(`#${id}`)).querySelector(".browse-card-name .knowledge-mark");
        return m ? `${m.textContent} ${m.getAttribute("aria-label")}${getComputedStyle(m).filter.includes("grayscale") ? " grey" : ""}` : "none";
      }, id);
    };
    const missing = "\u2753 Missing craftable knowledge. Either you didn't import it or it's not in the current game version. grey";
    assertEq(await cardMark(118278), missing, "a recipe outside the import");
    assertEq(await cardMark(117765), missing, "a rumour pair outside the import");
    assertEq(await cardMark(94116), "none", "a non-craftable");

    await switchTab(page, "lists");
    await page.click("#lists-knowledge .lists-index-item");
    await page.waitForFunction(() => document.querySelector("#lists-main h2")?.textContent === "Crafting knowledge");
    await importText("1,2");
    assertEq(await page.$eval("#lists-status", (p) => p.textContent), "Ids without a list name need a selected list.", "the knowledge entry takes no bare ids");
    assertEq(await page.$$eval("#lists-main > p:not(.lists-count):not([hidden])", (ps) => ps.map((p) => p.textContent).join(" | ")),
      "Paste your whole knowledge export from FurnitureCatalogue into the import box above.", "the knowledge view's text");
    const shown = async (choice) => {
      if (choice) await page.$eval(`#lists-main input[name="lists-knowledge-filter"][value="${choice}"]`, (r) => r.click());
      return page.$eval("#lists-main", (m) => [m.querySelector(".lists-count").textContent,
        ...[...m.querySelectorAll(".lists-item")].map((li) => `${li.querySelector(".lists-item-tail .muted").textContent} ${li.querySelector(".knowledge-mark").title}`
          + (li.querySelector(".lists-remove") ? " with Remove" : ""))].join(" | "));
    };
    assertEq(await shown(), "2 items | #114327 You cannot craft this yet | #130326 You can craft this", "All, by name, without Remove");
    assertEq(await shown("known"), "1 item | #130326 You can craft this", "Known only");
    assertEq(await shown("unknown"), "1 item | #114327 You cannot craft this yet", "Unknown only");
    assertEq(await shown("all"), "2 items | #114327 You cannot craft this yet | #130326 You can craft this", "All again");
    const forgetKnowledge = () => page.evaluate(() => {
      [...document.querySelectorAll("#lists-main button")].find((b) => b.textContent === "Forget").click();
      [...document.querySelectorAll("#lists-main .lists-confirm button")].find((b) => b.textContent === "Forget it").click();
    });
    assertEq(await page.$$eval("#lists-main button", (bs) => bs.find((b) => b.textContent === "Forget").title),
      "Reset your crafting knowledge to import a different account or character, or for a clean import.", "the Forget button's title");
    await forgetKnowledge();
    assertEq(await page.$eval("#lists-main", (m) => [m.querySelector(".lists-switch"), m.querySelector(".lists-item")].filter(Boolean).length), 0, "a switch or rows with nothing stored");
    await importText("FURC KNOWN 1/1: 132173");
    assert((await page.$eval("#lists-knowledge", (d) => d.textContent)).includes("Import UNKNOWN to mark those as well."), "the hint for the other kind");
    await forgetKnowledge();
    assertEq(await page.evaluate(() => localStorage.getItem("lfc.knowledge")), JSON.stringify({ learned: [] }), "nothing kept after Forget");
    await switchTab(page, "browse");
    await page.$eval("#browse-search", (b) => { b.value = "118278"; b.dispatchEvent(new Event("input", { bubbles: true })); });
    await page.waitForFunction(() => document.querySelector("#browse-grid .browse-card")?.textContent.includes("#118278"));
    assertEq(await page.$$eval("#browse-grid .knowledge-mark, #browse-detail:not([hidden]) .knowledge-mark", (ms) => ms.length), 0, "markers after Forget, the missing one included");
  } finally {
    await switchTab(page, "lists");
    await page.evaluate(() => {
      [...document.querySelectorAll("#lists-index .lists-index-item")].find((b) => b.title === "Knowledge test")?.click();
      [...document.querySelectorAll("#lists-main .lists-head button")].find((b) => b.textContent.endsWith("Delete"))?.click();
      [...document.querySelectorAll("#lists-main .lists-confirm button")].find((b) => b.textContent === "Delete it")?.click();
      localStorage.removeItem("lfc.knowledge");
    });
  }
});

test("lists: sublists are created, imported, renamed, emptied, moved and exported with their grouping", async (page) => {
  const index = () => page.$$eval("#lists-index .lists-index-item", (bs) => bs.slice(2).map((b) => b.title));
  const heading = (text) => page.waitForFunction((t) => document.querySelector("#lists-main h2")?.textContent === t, {}, text);
  const pick = async (name) => {
    await page.$$eval("#lists-index .lists-index-item", (bs, n) => bs.find((b) => b.title === n).click(), name);
    await heading(name);
  };
  const headButton = (label) => page.$$eval("#lists-main .lists-head button",
    (bs, l) => bs.find((b) => b.textContent.endsWith(l) || b.getAttribute("aria-label") === l).click(), label);
  const importText = async (text) => {
    await page.$eval("#lists-transfer", (d) => { d.open = true; });
    await page.$eval("#lists-text", (t, v) => { t.value = v; t.dispatchEvent(new Event("input")); }, text);
    await page.click("#lists-import");
    return page.$eval("#lists-status", (p) => p.textContent);
  };
  // The module instance the page runs, for wiping the store without a reload.
  const wipe = () => page.evaluate(async () => {
    const m = await import("./lists.js");
    for (const l of m.namedLists().reverse()) m.deleteList(l);
  });
  try {
    await switchTab(page, "lists");
    await page.type("#lists-new-name", "Guildhall > Entrance");
    await page.click("#lists-new button");
    await heading("Guildhall > Entrance");
    await headButton("+ Sublist");
    assertEq(await page.$eval("#lists-new-name", (i) => i.value), "Guildhall > Entrance > ", "what + Sublist starts the new name with");
    await page.type("#lists-new-name", "Left");
    await page.click("#lists-new button");
    await heading("Guildhall > Entrance > Left");
    assertEq(await page.$$eval("#lists-main .lists-head button", (bs) => bs.find((b) => b.textContent === "+ Sublist")?.disabled), true,
      "a third-level list shows + Sublist disabled");
    assertEq(await page.$$eval("#lists-main .lists-head button", (bs) => ["+ Sublist", "\u25BA"].map((t) => bs.find((b) => b.textContent === t)?.title).join(" | ")),
      "Cannot go deeper | Cannot move deeper", "why a third-level list goes no deeper");
    assertEq(JSON.stringify(await index()), JSON.stringify(["Guildhall", "Guildhall > Entrance", "Guildhall > Entrance > Left"]), "the lists made from two paths");
    assertEq(await page.$$eval("#lists-index .lists-index-item", (bs) => bs.map((b) => b.firstChild.textContent).join("|")),
      "All lists|★ Favorites|Guildhall|Entrance|Left", "the column's labels");

    // A parent holds items of its own beside its sublists; a bare line of ids lands in it.
    await pick("Guildhall");
    assertEq(await importText("94116"), "Imported 1 list: 1 item added", "the report for a bare line of ids");
    await page.waitForFunction(() => document.querySelector("#lists-main .lists-item")?.textContent.includes("#94116"));
    assertEq(await importText("FURC LIST Guildhall > A > B > C: 94116"), "Imported 1 list: 1 item added", "the report for a four-level line");
    assertEq((await index()).at(-1), "Guildhall > A > B / C", "the four-level line's list");

    await page.click("#lists-main .lists-title-button");
    await page.$eval("#lists-main .lists-title-edit", (i) => { i.value = "Hall>x"; });
    await page.focus("#lists-main .lists-title-edit");
    await page.keyboard.press("Enter");
    await heading("Hall/x");
    assertEq(JSON.stringify(await index()), JSON.stringify(
      ["Hall/x", "Hall/x > Entrance", "Hall/x > Entrance > Left", "Hall/x > A", "Hall/x > A > B / C"]), "the lists after renaming their parent");

    await headButton("Delete");
    await page.$$eval("#lists-main .lists-confirm button", (bs) => bs.find((b) => b.textContent === "Empty it").click());
    await page.waitForFunction(() => document.querySelector("#lists-main .lists-count")?.textContent === "0 items");
    assertEq((await index()).length, 5, "the number of lists after deleting a parent with sublists");

    await pick("Hall/x > A");
    await headButton("Move up");
    await page.waitForFunction(() => document.querySelectorAll("#lists-index .lists-index-item")[3]?.title === "Hall/x > A");
    const order = ["Hall/x", "Hall/x > A", "Hall/x > A > B / C", "Hall/x > Entrance", "Hall/x > Entrance > Left"];
    assertEq(JSON.stringify(await index()), JSON.stringify(order), "the order after moving a sublist up");
    assertEq(await page.$$eval("#lists-main .lists-head button", (bs) => bs.find((b) => b.getAttribute("aria-label") === "Move up").disabled), true,
      "the first sublist can move further up");

    await page.evaluate(() => {
      window.__copied = null;
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: (t) => { window.__copied = t; return Promise.resolve(); } }, configurable: true,
      });
    });
    await page.$$eval("#lists-index .lists-index-item", (bs) => bs[0].click());
    await page.click("#lists-copy");
    await page.waitForFunction(() => window.__copied !== null);
    const all = await page.evaluate(() => window.__copied);
    assertEq(all, ["FURC LIST Hall/x:", "FURC LIST Hall/x > A:", "FURC LIST Hall/x > A > B / C: 94116", "FURC LIST Hall/x > Entrance:",
      "FURC LIST Hall/x > Entrance > Left:"].join("\n"), "Export all");
    await wipe();
    await page.waitForFunction(() => document.querySelector("#lists-index")?.textContent.includes("No lists yet"));
    assertEq(await importText(all), "Imported 5 lists: 1 item added", "the report for importing the export");
    assertEq(JSON.stringify(await index()), JSON.stringify(order), "grouping and order after export and import");
  } finally {
    await wipe();
    await switchTab(page, "lists");
  }
});

test("lists: a long export is shown and copied in pages that fit the game's box", async (page) => {
  const wipe = () => page.evaluate(async () => {
    const m = await import("./lists.js");
    for (const l of m.namedLists().reverse()) m.deleteList(l);
  });
  const box = () => page.$eval("#lists-text", (t) => t.value);
  try {
    await switchTab(page, "lists");
    await page.evaluate(async () => {
      const m = await import("./lists.js");
      m.importLists(`FURC LIST Paged: ${Array.from({ length: 6000 }, (_, i) => 100000 + i).join(",")}\nFURC LIST Short: 94116`);
    });
    await page.$eval("#lists-transfer", (d) => { d.open = true; });
    await page.$$eval("#lists-index .lists-index-item", (bs) => bs[0].click());
    assertEq(await page.$eval("#lists-pager", (p) => p.hidden), false, "the pager is hidden for an export of several pages");
    assertEq(await page.$eval("#lists-page-pos", (p) => p.textContent), "Page 1 of 3", "the page position");
    const pages = [await box()];
    await page.evaluate(() => {
      window.__copied = null;
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: (t) => { window.__copied = t; return Promise.resolve(); } }, configurable: true,
      });
    });
    await page.click("#lists-copy");
    await page.waitForFunction(() => window.__copied !== null);
    assertEq(await page.evaluate(() => window.__copied), pages[0], "what Copy takes from a paged export");
    assertEq(await page.$eval("#lists-status", (p) => p.textContent), "Copied page 1 of 3", "the copy confirmation for a page");
    await page.click("#lists-page-next");
    pages.push(await box());
    await page.click("#lists-page-next");
    pages.push(await box());
    assertEq(await page.$eval("#lists-page-next", (b) => b.disabled), true, "Next page is offered on the last page");
    assert(pages.every((p) => new TextEncoder().encode(p).length < 20000), "a page is larger than the game's box");
    const whole = await page.evaluate(async () => (await import("./lists.js")).formatLists());
    assertEq(pages.join("\n"), whole, "the pages together");
    await page.$$eval("#lists-index .lists-index-item", (bs) => bs.find((b) => b.title === "Short").click());
    assertEq(await page.$eval("#lists-pager", (p) => p.hidden), true, "the pager shows for a one-page export");
    assertEq(await box(), "FURC LIST Short: 94116", "the box for a short list after a paged one");
  } finally {
    await wipe();
  }
});

test("lists: a list moves into the list above and out again with its sublists, and says why when it cannot", async (page) => {
  const index = () => page.$$eval("#lists-index .lists-index-item", (bs) => bs.slice(2).map((b) => b.title).join(" | "));
  const heading = (text) => page.waitForFunction((t) => document.querySelector("#lists-main h2")?.textContent === t, {}, text);
  const arrow = (glyph) => page.$$eval("#lists-main .lists-head button", (bs, g) => {
    const b = bs.find((x) => x.textContent === g);
    return `${b.disabled ? "off" : "on"} | ${b.getAttribute("aria-label")} | ${b.title}`;
  }, glyph);
  const click = (glyph) => page.$$eval("#lists-main .lists-head button", (bs, g) => bs.find((x) => x.textContent === g).click(), glyph);
  const wipe = () => page.evaluate(async () => {
    const m = await import("./lists.js");
    for (const l of m.namedLists().reverse()) m.deleteList(l);
  });
  try {
    await switchTab(page, "lists");
    await wipe();
    await page.$eval("#lists-transfer", (d) => { d.open = true; });
    await page.$eval("#lists-text", (t, v) => { t.value = v; t.dispatchEvent(new Event("input")); }, "FURC LIST A:\nFURC LIST a > B:\nFURC LIST B: 94116\nFURC LIST B > x:");
    await page.click("#lists-import");
    await page.$$eval("#lists-index .lists-index-item", (bs) => bs.find((b) => b.title === "B").click());
    await heading("B");
    assertEq(await arrow("\u25C4"), "off | Move out of its parent list | Move out of its parent list", "outdent on a root list");
    assertEq(await arrow("\u25BA"), 'off | Move into "A" | There already is a list called "A > B".', "indent onto a taken name says why");
    await page.$$eval("#lists-index .lists-index-item", (bs) => bs.find((b) => b.title === "A > B").click());
    await heading("A > B");
    assertEq(await arrow("\u25C4"), 'off | Move out of "A" | There already is a list called "B".', "outdent onto a taken name says why");
    await page.evaluate(async () => { const m = await import("./lists.js"); m.deleteList(m.findList("A > B")); });
    await page.$$eval("#lists-index .lists-index-item", (bs) => bs.find((b) => b.title === "B").click());
    await heading("B");
    assertEq(await arrow("\u25BA"), 'on | Move into "A" | Move into "A"', "indent under the list above");
    await click("\u25BA");
    await heading("A > B");
    assertEq(await index(), "A | A > B | A > B > x", "B and its sublist moved under A");
    await click("\u25C4");
    await heading("B");
    assertEq(await index(), "A | B | B > x", "back out again");
    assertEq(await page.$eval("#lists-text", (t) => t.value), "FURC LIST B: 94116", "the box shows the moved list with its item");
  } finally {
    await wipe();
  }
});

test("lists: crafting knowledge copies out as names, the selection shown: All, Known or Unknown", async (page) => {
  const box = () => page.$eval("#lists-text", (t) => t.value);
  const shown = () => page.$$eval(".lists-item-name", (ns) => ns.map((n) => n.lastChild.textContent.trim()));
  try {
    await switchTab(page, "lists");
    await page.$eval("#lists-transfer", (d) => { d.open = true; });
    await page.$eval("#lists-text", (t) => { t.value = "FURC KNOWN 1/1: 132173\nFURC UNKNOWN 1/1: 118991"; t.dispatchEvent(new Event("input")); });
    await page.click("#lists-import");
    await page.click("#lists-knowledge .lists-index-item");
    await page.waitForFunction(() => document.querySelectorAll(".lists-item").length === 2);
    assertEq(await page.$eval("#lists-format", (f) => f.value), "names", "knowledge opens as item names");
    await page.select("#lists-format", "ids");
    assertEq(await box(), "", "the game format has no knowledge export here");
    await page.$$eval("#lists-index .lists-index-item", (bs) => bs[0].click());
    assertEq(await page.$eval("#lists-format", (f) => f.value), "ids", "a list is ids again");
    await page.click("#lists-knowledge .lists-index-item");
    await page.waitForFunction(() => document.querySelectorAll(".lists-item").length === 2);
    const all = await shown();
    assertEq(all.length, 2);
    assertEq(await box(), ["Crafting knowledge: All", ...all].join("\n"), "All as names");
    await page.click('input[name="lists-knowledge-filter"][value="unknown"]');
    await page.waitForFunction(() => document.querySelectorAll(".lists-item").length === 1);
    assertEq(await box(), ["Crafting knowledge: Unknown", ...await shown()].join("\n"), "Unknown as names");
    await page.click('input[name="lists-knowledge-filter"][value="known"]');
    assertEq(await box(), ["Crafting knowledge: Known", ...await shown()].join("\n"), "Known as names");
  } finally {
    await page.evaluate(() => {
      [...document.querySelectorAll("#lists-main button")].find((b) => b.textContent === "Forget")?.click();
      [...document.querySelectorAll("#lists-main .lists-confirm button")].find((b) => b.textContent === "Forget it")?.click();
    });
    await page.select("#lists-format", "ids");
  }
});

test("lists: Delete all lists asks once, removes every list and keeps the favourites and the crafting knowledge", async (page) => {
  const danger = () => page.$$eval("#lists-main .lists-head button", (bs) => {
    const b = bs.find((x) => x.textContent === "Delete all lists");
    return `${b.disabled ? "off" : "on"} | ${b.title}`;
  });
  try {
    await switchTab(page, "lists");
    await page.$eval("#lists-transfer", (d) => { d.open = true; });
    await page.$eval("#lists-text", (t, v) => { t.value = v; t.dispatchEvent(new Event("input")); },
      "FURC KNOWN 1/1: 132173\nFURC FAVES: 94116\nFURC LIST Del A: 130326\nFURC LIST Del A > b:\nFURC LIST Del C:");
    await page.click("#lists-import");
    await page.$$eval("#lists-index .lists-index-item", (bs) => bs[0].click());
    await page.waitForFunction(() => document.querySelector("#lists-main h2")?.textContent === "All lists");
    assertEq(await danger(), "on | Delete every list. Favorites and crafting knowledge stay.", "the button with lists present");
    await page.$$eval("#lists-main .lists-head button", (bs) => bs.find((x) => x.textContent === "Delete all lists").click());
    assertEq(await page.$eval("#lists-main .lists-confirm", (p) => (p.hidden ? "" : p.firstChild.textContent)), "Delete all 3 lists and their items? ", "the one confirmation");
    assert((await page.$eval("#lists-index", (u) => u.textContent)).includes("Del C"), "a list went before the confirmation");
    await page.$$eval("#lists-main .lists-confirm button", (bs) => bs.find((b) => b.textContent === "Delete them").click());
    await page.waitForFunction(() => document.querySelector("#lists-index")?.textContent.includes("No lists yet"));
    assertEq(await page.$$eval("#lists-index .lists-index-item", (bs) => bs.length), 2, "only All lists and the favourites left");
    assertEq(await page.$eval("#lists-status", (p) => p.textContent), "All lists deleted", "the confirmation line");
    assertEq(await danger(), "off | Delete every list. Favorites and crafting knowledge stay.", "the button with no list left");
    await page.$$eval("#lists-index .lists-index-item", (bs) => bs[1].click());
    await page.waitForFunction(() => document.querySelector("#lists-main .lists-item")?.textContent.includes("#94116"));
    await page.click("#lists-knowledge .lists-index-item");
    await page.waitForFunction(() => [...document.querySelectorAll("#lists-main .lists-item")].some((li) => li.textContent.includes("#130326")
      && li.querySelector(".knowledge-mark")?.title === "You can craft this"));
  } finally {
    await page.evaluate(async () => {
      const lists = await import("./lists.js");
      if (lists.isFave(94116)) lists.toggleFave(94116);
      for (const l of lists.namedLists().reverse()) lists.deleteList(l);
      (await import("./knowledge.js")).forgetKnowledge();
    });
  }
});

test("favourites: the Browse star fills, the item shows under Favourites, which offers no rename or delete", async (page) => {
  await switchTab(page, "browse");
  await page.evaluate(() => {
    [...document.querySelectorAll("#browse-facet-list .browse-facet-link")].find((b) => /All items/.test(b.textContent))?.click();
    const b = document.querySelector("#browse-search");
    b.value = "94116";
    b.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const card = "#browse-grid .browse-card";
  await page.waitForFunction((sel) => [...document.querySelectorAll(sel)].some((c) => c.textContent.includes("#94116")), {}, card);
  await page.$$eval(card, (cs) => cs.find((c) => c.textContent.includes("#94116")).querySelector(".lists-fave").click());
  await page.waitForFunction((sel) => [...document.querySelectorAll(sel)]
    .some((c) => c.textContent.includes("#94116") && c.querySelector(".lists-fave")?.textContent === "\u2605"), {}, card);
  try {
    await switchTab(page, "lists");
    await page.$$eval("#lists-index .lists-index-item", (bs) => bs[1].click());
    await page.waitForFunction(() => document.querySelector(".lists-item")?.textContent.includes("#94116"));
    assertEq(await page.$("#lists-main .lists-title-button"), null, "the favourites can be renamed");
    assertEq(await page.$$eval("#lists-main .lists-head button", (bs) => bs.some((b) => b.textContent.endsWith("Delete"))), false,
      "the favourites can be deleted");
  } finally {
    assertEq(await page.$("#lists-main .lists-item .lists-fave"), null, "a star on a favourites row");
    const gap = await page.$eval("#lists-main .lists-item .lists-remove", (b) => b.getBoundingClientRect().left - b.previousElementSibling.getBoundingClientRect().right);
    assert(gap >= 16, `the remove button sits ${gap}px from its neighbour`);
    await page.evaluate(() => document.querySelector("#lists-main .lists-item .lists-remove")?.click());
  }
});

test("about: the page carries the landing page's links and the Luxury introduction", async (page) => {
  await switchTab(page, "about");
  const hrefs = await page.$$eval("#panel-about a", (as) => as.map((a) => a.href));
  for (const want of [
    "github.com/wookiefriseur/LFC",
    "info4804-LibFurnitureCatalogue",
    "info1617-FurnitureCatalogue",
  ]) {
    assert(hrefs.some((h) => h.includes(want)),
      `About does not carry the published landing page's ${want} link`);
  }
  const text = await page.$eval("#panel-about", (e) => e.textContent);
  assert(/Zanil Theran/.test(text), "the Luxury introduction did not move here");
  assert(/Send it/.test(text), "About does not say how to contribute");

  await switchTab(page, "luxury");
  const head = await page.$eval(".lux-title", (e) => e.textContent.trim());
  assert(!/Zanil Theran/.test(head),
    `the Luxury screen still opens on an introduction: "${head}"`);
});

test("browse: nothing offers a reason for an item being unconfirmed", async (page) => {
  await switchTab(page, "browse");
  await page.waitForSelector("#browse-search", { timeout: 10000 });
  await page.$$eval("#browse-facet-list .browse-facet-link", (bs) => {
    const all = bs.find((b) => /All items/.test(b.textContent));
    if (all) all.click();
  });
  await page.evaluate(() => {
    const b = document.querySelector("#browse-search");
    b.value = "Imperial Cauldron, Pitch-filled";
    b.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.waitForFunction(
    () => [...document.querySelectorAll("#browse-grid .browse-card")]
      .some((c) => c.textContent.includes("94116")),
    { timeout: 10000 },
  );
  await page.$$eval("#browse-grid .browse-card", (cs) => {
    cs.find((c) => c.textContent.includes("94116")).click();
  });
  await page.waitForFunction(
    () => { const d = document.querySelector("#browse-detail"); return d && !d.hidden; },
    { timeout: 10000 },
  );
  await page.$$eval("#browse-detail button", (bs) => {
    const f = bs.find((b) => /Quick Edit/.test(b.textContent));
    if (f) f.click();
  });
  await page.waitForSelector(".modal-backdrop", { timeout: 10000 });

  const retired = await page.$eval(".modal-backdrop", (d) =>
    (d.textContent.match(/Why it is unconfirmed|Heard about it|unverified/gi) || []));
  assertEq(retired.length, 0, `the editor still offers: ${retired.join(", ")}`);
  const onCard = await page.$eval("#panel-browse", (d) =>
    (d.textContent.match(/unverified/gi) || []));
  assertEq(onCard.length, 0, "an item still carries a second word for unconfirmed");

  const leaves = await page.evaluate(() =>
    window.__proto.taxonomy().leaves.filter((l) => l.startsWith("rumour")));
  assertEq(leaves.join(","), "rumour", `unsourced still has sub-leaves: ${leaves.join(", ")}`);
  const unknown = await page.evaluate(() => window.__proto.taxonomy().unknown);
  assertEq(unknown.length, 0, `records fell out of the tree: ${unknown.join(", ")}`);

  await page.$$eval(".modal-backdrop button", (bs) => {
    const x = bs.find((b) => /^(×|cancel|close)$/i.test(b.textContent.trim()));
    if (x) x.click();
  });
  // Leave the search as it was found: the later modal test picks whatever card is first, and a filter left behind decides that for it.
  await page.evaluate(() => {
    const b = document.querySelector("#browse-search");
    b.value = "";
    b.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.waitForFunction(
    () => document.querySelectorAll("#browse-grid .browse-card").length > 1,
    { timeout: 10000 },
  );
});

function fencedDiff(body) {
  const between = body.split("[//]: # (diff-begin)")[1]?.split("[//]: # (diff-end)")[0];
  if (between === undefined) throw new Error("the issue body carries no diff markers");
  return between.replace(/```/g, "").trim();
}

async function diffLines(page) {
  await page.click("#btn-submit");
  await page.waitForFunction(
    () => document.querySelector("#modal-diff")?.value.trim().length > 0,
    { timeout: 10000 },
  );
  const body = await page.$eval("#modal-diff", (e) => e.value);
  await page.click("#modal-close");
  await page.waitForFunction(
    () => !document.querySelector("#modal")?.classList.contains("open"),
    { timeout: 10000 },
  );
  return fencedDiff(body).split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

test("submit: the diff serialises one v:1 line per edited record", async (page) => {
  await page.click("#btn-submit");
  await page.waitForFunction(
    () => document.querySelector("#modal-diff")?.value.trim().length > 0,
    { timeout: 10000 },
  );
  const body = await page.$eval("#modal-diff", (e) => e.value);
  const lines = fencedDiff(body).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assertAtLeast(lines.length, 1, "diff lines");
  for (const l of lines) {
    assertEq(l.v, 1, "diff line version");
    assert(["add", "update", "delete", "add-enum", "name"].includes(l.op), `bad op ${l.op}`);
  }
  await page.click("#modal-close");
});

test("the send screen has no evidence field, and raw data is the whole issue", async (page) => {
  await page.click("#btn-submit");
  await page.waitForFunction(
    () => document.querySelector("#modal-diff")?.value.trim().length > 0,
    { timeout: 10000 },
  );

  const field = await page.$("#modal-evidence-text");
  assertEq(field, null, "the send screen still asks for evidence in a form field");
  const summary = await page.$eval("#modal-technical > summary", (e) => e.textContent.trim());
  assertEq(summary, "Raw data", "the expander is not labelled Raw data");

  const body = await page.$eval("#modal-diff", (e) => e.value);
  for (const want of ["## Summary", "## Diff",
                      "[//]: # (diff-begin)", "[//]: # (diff-end)"]) {
    assert(body.includes(want), `the raw box is not the whole issue - no "${want}"`);
  }
  assert(!body.includes("## How I know"),
    "the issue body still asks the contributor where they saw this");

  // The copy button's payload, taken from the clipboard call itself: headless Chromium has no clipboard permission
  await page.evaluate(() => {
    window.__copied = null;
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: (t) => { window.__copied = t; return Promise.resolve(); } },
      configurable: true,
    });
  });
  await page.click("#modal-copy");
  await page.waitForFunction(() => window.__copied !== null, { timeout: 5000 });
  const copied = await page.evaluate(() => window.__copied);
  assertEq(copied, body, "the clipboard carries something other than the raw box");
  await page.click("#modal-close");
});

test("crown store: an item sold only in a pack is an add, not an edit", async (page) => {
  const probe = await page.evaluate(() => {
    const s = window.__proto;
    const crown = s.records().filter((r) => r.source.type === "crown_store");
    const byId = new Map();
    for (const r of crown) {
      const e = byId.get(r.id) || { price: 0, pack: 0 };
      if (r.cost.length) e.price++; else if (r.source.packs) e.pack++;
      byId.set(r.id, e);
    }
    let packOnly = 0, both = 0;
    for (const e of byId.values()) {
      if (e.pack && !e.price) packOnly++;
      if (e.pack && e.price) both++;
    }
    return { packOnly, both };
  });
  assertAtLeast(probe.packOnly, 1, "items sold only in a pack");
  assertAtLeast(probe.both, 1, "items with both a crown price and a pack");
});


test("the placement editor writes what the validator accepts", async (page) => {
  await switchTab(page, "advanced");
  await page.waitForSelector("#panel-advanced table tbody tr", { timeout: 20000 });
  await page.click("#panel-advanced table tbody tr");
  await page.waitForSelector('[data-field="notes"]', { timeout: 10000 });
  await page.select('[name="source.type"]', "dungeon_drop");
  await page.waitForFunction(
    () => window.__proto.editing()?.source?.type === "dungeon_drop"
      && !!document.querySelector(".placement-list"),
    { timeout: 10000 });
  await page.evaluate(() => { delete window.__proto.editing().source.locations; });

  const codes = async () => page.evaluate(() => {
    const rec = window.__proto.editing();
    return rec ? window.__proto.validate(rec).errors.map((e) => e.code) : ["no-record"];
  });
  const first = await codes();
  assert(first.includes("required_field_missing"),
    `a dungeon_drop with no placement must report the missing axis, got [${first.join(",")}]`);

  await page.evaluate(() => {
    const add = [...document.querySelectorAll(".placement-list button")]
      .find((b) => b.textContent === "add a place");
    add.click();
  });
  await page.waitForSelector(".placement-row select", { timeout: 5000 });
  assert((await codes()).includes("placement_empty"),
    "an empty placement row must fail validation");
  assertEq(await page.$$eval(".placement-list.is-invalid", (n) => n.length), 1,
    "the empty row must mark the widget invalid");

  const zone = await page.evaluate(() => window.__proto.enums.locations[0].symbol);
  await page.select(".placement-row select", zone);
  assertEq((await codes()).length, 0,
    "a placement naming a zone must validate clean");
  assertEq(await page.$$eval(".placement-row", (n) => n.length), 1,
    "one placement, one row");

  await page.evaluate(() => {
    [...document.querySelectorAll(".placement-list button")]
      .find((b) => b.textContent === "add a place").click();
  });
  await page.waitForFunction(
    () => document.querySelectorAll(".placement-row").length === 2,
    { timeout: 5000 });
  await page.evaluate(() => {
    for (const b of [...document.querySelectorAll(".placement-row button")].reverse()) {
      b.click();
    }
  });
  await page.waitForFunction(
    () => document.querySelectorAll(".placement-row").length === 0,
    { timeout: 5000 });
  assert((await codes()).includes("required_field_missing"),
    "removing every row must leave the axis absent, not an empty list");
});

test("disclosure: required fields are always visible, the expander only adds", async (page) => {
  const bad = await page.evaluate(() => {
    const s = window.__proto;
    const out = { hiddenRequired: [], addableWithValue: [] };
    for (const type of s.sourceTypes) {
      const rec = s.sampleRecord(type);
      if (!rec) continue;
      const p = s.partition(rec._key);
      if (!p) { out.hiddenRequired.push(`${type}: no partition`); continue; }
      const req = (s.contracts[type].required || []).map((f) => `source.${f}`);
      for (const f of req) {
        if (!p.visible.includes(f)) out.hiddenRequired.push(`${type}:${f}`);
      }
      const populated = Object.keys(rec.source || {})
        .filter((k) => k !== "type").map((k) => `source.${k}`);
      for (const f of populated) {
        if (p.addable.includes(f)) out.addableWithValue.push(`${type}:${f}`);
      }
    }
    return out;
  });
  assertEq(bad.hiddenRequired.length, 0,
    `required fields behind the expander: ${bad.hiddenRequired.join(", ")}`);
  assertEq(bad.addableWithValue.length, 0,
    `fields with a value offered as "add": ${bad.addableWithValue.join(", ")}`);
});

test("modal: opens from Find an item, names which record, saves to the one buffer", async (page) => {
  await switchTab(page, "browse");
  await page.waitForSelector("#panel-browse .browse-card", { timeout: 15000 });
  await page.click("#panel-browse .browse-card");
  await page.waitForFunction(
    () => { const d = document.querySelector("#browse-detail"); return d && !d.hidden; },
    { timeout: 10000 },
  );
  const before = await page.$eval("#pending-count", (e) => e.textContent);
  await page.$$eval("#browse-detail button", (bs) => {
    const f = bs.find((b) => /Quick Edit/.test(b.textContent));
    if (f) f.click();
  });
  await page.waitForSelector(".modal-backdrop", { timeout: 10000 });

  assertEq(await page.$eval(".modal-batch", (b) => b.textContent), "Batch edit", "batch shortcut label");
  const corner = await page.$eval(".modal-backdrop .modal-close", (b) => {
    const box = b.getBoundingClientRect(), modal = b.closest(".modal").getBoundingClientRect();
    return box.top - modal.top < 24 && modal.right - box.right < 24;
  });
  assert(corner, "Quick Edit close button is not in the top corner");
  const head = await page.$eval(".modal-backdrop", (d) => d.textContent);
  assert(/record \d+ of \d+ for this item/.test(head),
    "the modal does not say which of the item's records is open");
  const locator = await page.$$eval(".modal-locator", (n) => n.length);
  assertAtLeast(locator, 1, "no source locator line in the modal header");

  const offered = await page.evaluate(() => {
    const m = document.querySelector(".modal-backdrop");
    return {
      typeSelect: !!m.querySelector('[name$="source.type"], [name="source.type"]'),
      del: [...m.querySelectorAll("button")].some((b) => /^delete$/i.test(b.textContent.trim())),
      idEditable: [...m.querySelectorAll("input")]
        .some((i) => /(^|-)id$/.test(i.id || "") && !i.readOnly && !i.disabled),
    };
  });
  assertEq(offered.typeSelect, false, "the modal offers a source.type select");
  assertEq(offered.del, false, "the modal offers Delete");
  assertEq(offered.idEditable, false, "the modal offers an editable id");

  const saved = await page.evaluate(() => {
    const m = document.querySelector(".modal-backdrop");
    const num = [...m.querySelectorAll('input[type="number"], input[inputmode="numeric"]')]
      .find((i) => !i.readOnly && !i.disabled);
    if (num) {
      num.value = String((parseInt(num.value, 10) || 0) + 7);
      num.dispatchEvent(new Event("input", { bubbles: true }));
      num.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }
    return false;
  });
  if (saved) {
    await page.$$eval(".modal-backdrop button", (bs) => {
      const b = bs.find((x) => /save/i.test(x.textContent));
      if (b) b.click();
    });
    await page.waitForFunction(
      (prev) => document.querySelector("#pending-count").textContent !== prev,
      { timeout: 10000 }, before,
    );
  }
  await page.keyboard.press("Escape");
  const stillOpen = await page.$(".modal-backdrop");
  assertEq(stillOpen, null, "Escape did not close the quick-edit modal");
});

test("modal: a record that was already broken can still be corrected", async (page) => {
  const fix = await page.evaluate(() => {
    const en = window.__proto.enums;
    en.crates.push({ symbol: "IRONY", crate: null, season: null, name: null,
                     undefined_in_library: true });
    const r = window.__proto.records().find(
      (x) => x.source && x.source.type === "crown_crate");
    if (!r) return null;
    const orig = r.source.crate ?? null;
    r.source.crate = "IRONY";
    return { key: r._key, orig };
  });
  assert(fix, "no crown_crate record to synthesise the known-bad fixture from");
  const key = fix.key;
  await page.evaluate((k) => window.__proto.openQuickEdit(k), key);
  await page.waitForSelector(".modal-backdrop", { timeout: 10000 });
  const text = await page.$eval(".modal-backdrop", (d) => d.textContent.toLowerCase());
  assert(/known problem|already had a problem/.test(text),
    "the modal does not say the record arrived broken");
  const crateLocked = await page.evaluate(() => {
    const m = document.querySelector(".modal-backdrop");
    const el = m.querySelector('[name$="source.crate"], [name="source.crate"]');
    return !el || el.disabled || el.readOnly || el.hasAttribute("aria-readonly");
  });
  assertEq(crateLocked, true, "the broken vocabulary value is editable - it invites a fabrication");
  await page.keyboard.press("Escape");
  await page.evaluate((f) => {
    const r = window.__proto.records().find((x) => x._key === f.key);
    if (r) {
      if (f.orig == null) delete r.source.crate;
      else r.source.crate = f.orig;
    }
    const en = window.__proto.enums;
    const i = en.crates.findIndex(
      (c) => c.symbol === "IRONY" && c.undefined_in_library);
    if (i >= 0) en.crates.splice(i, 1);
  }, fix);
});

test("split: Batch edit names what ships to the game and what does not", async (page) => {
  await switchTab(page, "advanced");
  await page.waitForSelector("#panel-advanced table tbody tr", { timeout: 20000 });
  await page.click("#panel-advanced table tbody tr");
  await page.waitForSelector("#panel-advanced fieldset", { timeout: 10000 });
  const legends = await page.$$eval("#panel-advanced legend", (n) =>
    n.map((x) => x.textContent.trim()));
  assertAtLeast(legends.length, 2, `expected two fieldsets, got ${legends.join(" | ")}`);
  assert(legends.some((l) => /ships to the game/i.test(l)),
    `no game-data legend: ${legends.join(" | ")}`);
  assert(legends.some((l) => /only on this site/i.test(l)),
    `no site-only legend: ${legends.join(" | ")}`);
});

test("words: no dotted schema path is visible in the editors", async (page) => {
  const leaked = await page.evaluate(() => {
    const paths = /\b(source|availability)\.[a-z_]+/g;
    const seen = new Set();
    const walk = (root) => {
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = w.nextNode())) {
        if (n.parentElement.closest('[role="tooltip"]')) continue;
        const m = n.nodeValue.match(paths);
        if (m) m.forEach((x) => seen.add(x));
      }
    };
    walk(document.querySelector("#panel-advanced"));
    return [...seen];
  });
  assertEq(leaked.length, 0, `schema paths rendered as text: ${leaked.join(", ")}`);
});

test("filter bar: the category select is gone and Add new still works", async (page) => {
  await switchTab(page, "advanced");
  const hasCategory = await page.$("#filter-category");
  assertEq(hasCategory, null, "the category filter survived");
  const selects = await page.$$eval("#panel-advanced select", (n) => n.length);
  assertAtLeast(selects, 1, "the filter bar lost every select");
});

test("add new: a preset fills source and currency and hides the container kind", async (page) => {
  // Any enabled preset with a fixed vendor and currency and only single-choice blanks will do; none enabled is not a failure.
  const blankOf = (p) => Object.keys(p.source).filter((k) => p.source[k] === "");
  const preset = PRESETS.find((p) => p.source.vendor && p.cost[0]?.currency
    && Object.values(p.source).every((v) => !Array.isArray(v) || v.length));
  if (!preset) return;
  const blanks = blankOf(preset);
  await switchTab(page, "advanced");
  await page.click("#btn-add");
  await page.waitForSelector("#adv-preset", { timeout: 10000 });
  const label = () => page.evaluate(() =>
    [...document.querySelectorAll("#detail label")].some((l) => l.textContent.trim() === "Container kind"));
  assertEq(await label(), true, "a new record without a preset lost its container kind");
  await page.select("#adv-preset", preset.id);
  await page.waitForFunction((id) => document.querySelector("#adv-preset")?.value === id, { timeout: 10000 }, preset.id);
  const read = (fields) => page.evaluate((fields) => {
    const out = {};
    for (const f of fields) out[f] = document.querySelector(`#detail [data-field="${f}"]`)?.value;
    out.errors = [...document.querySelectorAll("#detail [data-findings] .field-error")]
      .map((e) => e.closest("[data-findings]").getAttribute("data-findings"));
    out.expanderOpen = document.querySelector("#detail details.add-detail")?.open;
    out.preset = document.querySelector("#adv-preset")?.value;
    out.note = /like the last record you added/.test(document.querySelector("#detail .preset-row")?.textContent || "");
    return out;
  }, fields);
  const fields = ["source.vendor", "cost.0.currency", "cost.0.amount", ...blanks.map((b) => `source.${b}`)];
  const form = await read(fields);
  assertEq(form["source.vendor"], preset.source.vendor, "the preset did not pick its vendor");
  assertEq(form["cost.0.currency"], preset.cost[0].currency, "the preset did not pick its currency");
  assertEq(form.expanderOpen, false, "the preset left the rarely used fields open");
  for (const b of blanks) assert(form.errors.includes(`source.${b}`), `the blank source.${b} is not reported`);
  assertEq(await label(), false, "the preset still shows the container kind");

  // Saved, the next new record starts from the same choices, without the item and the price.
  await page.type("#adv-id", "999000002");
  const picked = await page.evaluate((blanks) => {
    const set = (sel, v) => {
      const el = document.querySelector(sel);
      el.value = v;
      el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    };
    const picked = {};
    for (const b of blanks) {
      const el = document.querySelector(`#detail [data-field="source.${b}"]`);
      picked[b] = [...el.options].find((o) => o.value).value;
      set(`#detail [data-field="source.${b}"]`, picked[b]);
    }
    set('#detail [data-field="cost.0.amount"]', "400");
    [...document.querySelectorAll("#detail button")].find((b) => /save to the change list/i.test(b.textContent)).click();
    return picked;
  }, blanks);
  await page.waitForFunction(() => /Saved\./.test(document.querySelector("#detail-message")?.textContent || ""),
    { timeout: 10000 });
  await page.click("#btn-add");
  await page.waitForFunction(() => !document.querySelector("#adv-id")?.value, { timeout: 10000 });
  const next = await read(fields);
  assertEq(next.preset, preset.id, "the next new record forgot the preset");
  assertEq(next["source.vendor"], preset.source.vendor, "the next new record forgot the vendor");
  assertEq(next["cost.0.currency"], preset.cost[0].currency, "the next new record forgot the currency");
  for (const b of blanks) assertEq(next[`source.${b}`], picked[b], `the next new record forgot source.${b}`);
  assertEq(next["cost.0.amount"], "", "the last item's price was carried over");
  assertEq(next.note, true, "the carried-over choices are not explained");

  // Leave Batch edit as the next test expects it: no open draft, results in view.
  await page.evaluate(() => {
    [...document.querySelectorAll("#detail button")].find((b) => b.textContent === "Discard")?.click();
    document.querySelector("#batch-show-results")?.click();
  });
});

test("id: read-only everywhere, with no unlock", async (page) => {
  const unlock = await page.evaluate(() =>
    [...document.querySelectorAll("button")]
      .some((b) => /change id/i.test(b.textContent)));
  assertEq(unlock, false, 'a "Change ID (advanced)" control still exists');
});

test("review: the submit modal leads with plain English, not JSONL", async (page) => {
  const pending = await page.$eval("#pending-count", (e) => e.textContent);
  assert(/[1-9]/.test(pending),
    `nothing is buffered, so the send flow is not exercised: "${pending}"`);
  await page.click("#btn-submit");
  await page.waitForSelector("#modal.open", { timeout: 10000 });

  await page.waitForFunction(
    () => document.querySelectorAll("#modal-changelist .chg-table .chg-row").length > 0,
    { timeout: 10000 },
  ).catch(() => {});
  const rows = await page.$$eval("#modal-changelist .chg-table .chg-row", (n) => n.length);
  assertAtLeast(rows, 1,
    "the submit modal's change list rendered no rows - an empty host is not a change list");

  const technical = await page.evaluate(() => {
    const d = document.querySelector("#modal-technical");
    return d ? d.tagName.toLowerCase() === "details" && !d.open : null;
  });
  assertEq(technical, true, "the raw diff is not behind a collapsed <details>");
  await page.click("#modal-close");
  await page.waitForFunction(
    () => !document.querySelector("#modal")?.classList.contains("open"),
    { timeout: 10000 },
  );
});

test("health: the code-word filter finds what it claims to find", async (page) => {
  await switchTab(page, "maintenance");
  await page.click("#maint-tab-check");
  await page.waitForSelector("#maint-filter", { timeout: 10000 });
  const opts = await page.$$eval("#maint-filter option", (o) => o.map((x) => x.value));
  assert(opts.includes("notesymbol"), `no code-word filter: ${opts.join(", ")}`);
  await page.select("#maint-filter", "notesymbol");
  await page.waitForFunction(
    () => (document.querySelector("#maint-count")?.textContent || "").trim().length > 0,
    { timeout: 10000 },
  );
  const rows = await page.$$eval("#maint-body tr", (n) => n.length);
  assertAtLeast(rows, 1,
    "the code-word filter returns nothing - it did that before the fix too");
});

test("an unpaired blueprint opens Quick Edit titled by its blueprint", async (page) => {
  await withRumourFixture(page, async () => {
    await switchTab(page, "maintenance");
    await page.click("#maint-tab-check");
    await page.waitForSelector("#maint-filter", { timeout: 10000 });
    await page.select("#maint-filter", "unpaired");
    await page.waitForSelector("#maint-body .maint-fix", { timeout: 10000 });
    // Clicked in the page: the table can redraw while the freshly reloaded app settles, which detaches a held node.
    await page.$eval("#maint-body .maint-fix", (b) => b.click());
    await page.waitForSelector(".modal-title", { timeout: 10000 });
    const title = await page.$eval(".modal-title", (e) => e.textContent);
    await page.keyboard.press("Escape");
    assert(!/undefined/.test(title), `title: ${title}`);
    assert(title.includes(`#${FIXTURE_BLUEPRINT}`), `title does not name blueprint ${FIXTURE_BLUEPRINT}: ${title}`);
  });
});

test("batch edit: Ctrl/Shift ticking, Selected only, links in the side pane", async (page) => {
  await switchTab(page, "advanced");
  await page.waitForSelector("#panel-advanced table tbody tr", { timeout: 20000 });
  const rows = "#table-body tr:not(.spacer)";
  assertEq(await page.$$eval(`${rows} td a`, (a) => a.length), 0, "the rows still carry links");
  const cell = async (i) => (await page.$$(`${rows} td:nth-child(2)`))[i];
  await page.keyboard.down("Control"); await (await cell(0)).click(); await page.keyboard.up("Control");
  await page.keyboard.down("Shift"); await (await cell(3)).click(); await page.keyboard.up("Shift");
  const ticked = await page.$$eval(`${rows} input[type=checkbox]`, (b) => b.filter((x) => x.checked).length);
  assertEq(ticked, 4, "Ctrl then Shift did not tick four rows");
  await page.click("#filter-selected");
  assertEq(await page.$$eval(rows, (r) => r.length), 4, "Selected only does not leave the four");
  await page.click("#filter-selected");
  await page.click("#tick-all");
  await page.click("#tick-all");
  assertEq(await page.$$eval(`${rows} input[type=checkbox]`, (b) => b.filter((x) => x.checked).length),
    0, "the ticks did not clear");
  await page.click(`${rows} td:nth-child(3)`);
  await page.waitForSelector("#detail .detail-links a", { timeout: 5000 });

  await switchTab(page, "maintenance");
  await page.click("#maint-tab-check");
  await page.waitForFunction(
    () => [...document.querySelectorAll("#maint-filter option")].every((o) => /\(\d[\d,]*\)$/.test(o.textContent)),
    { timeout: 20000 });
});

test("icons: the map beats a stale cache, and a failed icon retries on click", async (page) => {
  await page.evaluate(() => {
    localStorage.setItem("furcat-iconcache-v2-114327", "https://example.invalid/stale.png");
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await page.waitForFunction(() => window.__proto.refData().state === "ready", { timeout: 15000 });
  await switchTab(page, "browse");
  await page.$eval("#browse-search", (e) => {
    e.value = "114327";
    e.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.waitForFunction(() => {
    const img = document.querySelector("#panel-browse .browse-card img");
    return img && img.getAttribute("src").includes("housing_alt_fur_stool002");
  }, { timeout: 15000 });
  assertEq(await page.evaluate(() => localStorage.getItem("furcat-iconcache-v2-114327")),
    "https://esoicons.uesp.net/esoui/art/icons/housing_alt_fur_stool002.png",
    "the stale cache entry was not corrected");

  await page.$eval("#panel-browse .browse-card img", (i) => i.dispatchEvent(new Event("error")));
  await page.waitForSelector("#panel-browse .browse-card .ext-icon-placeholder", { timeout: 5000 });
  await page.click("#panel-browse .browse-card .ext-icon-placeholder");
  const src = await page.$eval("#panel-browse .browse-card img", (i) => i.getAttribute("src"));
  assert(src.endsWith("housing_alt_fur_stool002.png?retry=1"), `the retry did not reload: ${src}`);
});

test("help tooltips stay inside the viewport", async (page) => {
  const inside = async (tip) => {
    await tip.hover();
    return tip.evaluate((w) => {
      const r = w.querySelector(".tip-bubble").getBoundingClientRect();
      const b = w.querySelector(".tip-btn").getBoundingClientRect();
      const vw = document.documentElement.clientWidth;
      const vh = document.documentElement.clientHeight;
      const beside = r.left <= b.right && r.right >= b.left
        && (Math.abs(r.top - b.bottom) <= 12 || Math.abs(b.top - r.bottom) <= 12);
      return { ok: r.width > 0 && r.left >= 0 && r.top >= 0 && r.right <= vw && r.bottom <= vh
        && beside, rect: [r.left, r.top, r.right, r.bottom].map(Math.round), vw, vh };
    });
  };
  await switchTab(page, "advanced");
  await page.waitForSelector("#panel-advanced tbody tr:not(.spacer)", { timeout: 10000 });
  await page.click("#panel-advanced tbody tr:not(.spacer) td:nth-child(3)");
  await page.waitForSelector("#panel-advanced .form-fieldset-site .tip", { timeout: 10000 });
  const site = await page.$$("#panel-advanced .form-fieldset-site .tip");
  assertAtLeast(site.length, 1, "the site-only field lost its help");
  for (const tip of site) {
    const r = await inside(tip);
    assert(r.ok, `a site-only tooltip leaves the ${r.vw}x${r.vh} window or its "?": ${r.rect}`);
  }

  await page.setViewport({ width: 420, height: 640 });
  try {
    const corners = [["8px", null, "8px", null], [null, "8px", "8px", null],
      ["8px", null, null, "8px"], [null, "8px", null, "8px"]];
    for (const [left, right, top, bottom] of corners) {
      const tip = await page.$("#panel-advanced .form-fieldset-site .tip");
      await tip.evaluate((w, pos) => {
        Object.assign(w.style, { position: "fixed", zIndex: 99, left: pos[0] ?? "auto",
          right: pos[1] ?? "auto", top: pos[2] ?? "auto", bottom: pos[3] ?? "auto" });
      }, [left, right, top, bottom]);
      await page.mouse.move(210, 320);
      const r = await inside(tip);
      assert(r.ok, `a tooltip at ${[left, right, top, bottom]} leaves the window or its "?": ${r.rect}`);
    }
  } finally {
    await page.$eval("#panel-advanced .form-fieldset-site .tip", (w) => w.removeAttribute("style"));
    await page.setViewport({ width: 1400, height: 950 });
    await page.mouse.move(0, 0);
  }
});

test("a help bubble is never covered by a native tooltip", async (page) => {
  const check = async (scope, where) => {
    const labels = [];
    for (const l of await page.$$(`${scope} .form-label.has-tip`)) {
      if (await l.evaluate((e) => e.checkVisibility({ visibilityProperty: true }))) labels.push(l);
    }
    assertAtLeast(labels.length, 2, `${where}: too few labels with help`);
    for (const label of labels) {
      await label.hover();
      const r = await label.evaluate((l) => {
        const titled = (el) => el?.closest("[title]")?.getAttribute("title") || "";
        const btn = l.querySelector(".tip-btn");
        const bubble = l.querySelector(".tip-bubble");
        return { text: l.firstChild.textContent, own: titled(l), inner: [...l.querySelectorAll("[title]")].length,
          btn: titled(btn), shown: getComputedStyle(bubble).display !== "none",
          path: bubble.querySelector(".tip-path")?.textContent || "" };
      });
      assertEq(r.own, "", `${where}: "${r.text}" sits under a native tooltip`);
      assertEq(r.inner, 0, `${where}: "${r.text}" holds an element with a native tooltip`);
      assertEq(r.btn, "", `${where}: the "?" of "${r.text}" sits under a native tooltip`);
      assert(r.shown, `${where}: hovering "${r.text}" does not open its bubble`);
      if (where === "Batch edit") assert(r.path, `Batch edit: "${r.text}" lost its schema path`);
      else assertEq(r.path, "", `${where}: "${r.text}" shows a schema path`);
    }
  };
  await switchTab(page, "advanced");
  await page.waitForSelector("#panel-advanced tbody tr:not(.spacer)", { timeout: 10000 });
  await page.click("#panel-advanced tbody tr:not(.spacer) td:nth-child(3)");
  await page.waitForSelector("#panel-advanced .form-label.has-tip", { timeout: 10000 });
  await check("#panel-advanced", "Batch edit");

  await switchTab(page, "browse");
  await page.waitForSelector("#panel-browse .browse-card", { timeout: 15000 });
  await page.click("#panel-browse .browse-card");
  await page.waitForFunction(
    () => { const d = document.querySelector("#browse-detail"); return d && !d.hidden; },
    { timeout: 10000 });
  await page.$$eval("#browse-detail button", (bs) => bs.find((b) => /Quick Edit/.test(b.textContent))?.click());
  await page.waitForSelector(".modal-backdrop .form-label.has-tip", { timeout: 10000 });
  try {
    await check(".modal-backdrop", "Quick Edit");
  } finally {
    await page.mouse.move(0, 0);
    await page.keyboard.press("Escape");
  }
});

test("the Batch edit side form clips no value, and the update reads Version", async (page) => {
  await switchTab(page, "advanced");
  await page.waitForSelector("#panel-advanced tbody tr:not(.spacer)", { timeout: 10000 });
  const rows = await page.$$("#panel-advanced tbody tr:not(.spacer)");
  for (const tr of rows.slice(0, 5)) {
    await tr.$eval("td:nth-child(3)", (td) => td.click());
    await page.waitForSelector("#panel-advanced .detail-pane .form-row", { timeout: 10000 });
    const r = await page.evaluate(() => {
      const pane = document.querySelector("#panel-advanced .detail-pane");
      const ctx = document.createElement("canvas").getContext("2d");
      const ARROW = 20; // the select's own drop-down arrow
      const clipped = [];
      for (const el of pane.querySelectorAll(".form-row input, .form-row select")) {
        if (!el.checkVisibility({ visibilityProperty: true }) || el.type === "checkbox") continue;
        const cs = getComputedStyle(el);
        const room = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
        let need;
        if (el.tagName === "SELECT") {
          ctx.font = cs.font;
          need = ctx.measureText(el.selectedOptions[0]?.text || "").width + ARROW;
        } else {
          need = el.scrollWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
        }
        if (need > room + 1) clipped.push(`${el.id || el.name || el.tagName}: ${Math.round(need)} > ${Math.round(room)}`);
      }
      const version = [...pane.querySelectorAll(".form-label")]
        .find((l) => l.htmlFor && /availability-version/.test(l.htmlFor));
      return { clipped, version: version?.firstChild.textContent };
    });
    assertEq(r.clipped.join("; "), "", "a side-form value is clipped");
    assertEq(r.version, "Version", "the game-update label");
  }
});

test("Batch edit's Source header is whole and a long detail wraps to two lines", async (page) => {
  await switchTab(page, "advanced");
  await page.waitForSelector("#panel-advanced tbody tr:not(.spacer)", { timeout: 10000 });
  const r = await page.evaluate(() => {
    const th = [...document.querySelectorAll("#panel-advanced thead th")][3];
    const rows = [...document.querySelectorAll("#table-body tr:not(.spacer)")];
    const lines = (div) => Math.round(div.getBoundingClientRect().height
      / parseFloat(getComputedStyle(div).lineHeight));
    const clamps = rows.map((tr) => tr.querySelector(".cell-source-detail .clamp2"));
    const long = clamps.find((d) => d.scrollHeight > d.clientHeight + 1)
      || clamps.find((d) => lines(d) === 2);
    const total = parseInt(document.querySelector("#row-count").textContent.replace(/,/g, ""), 10);
    const tbody = document.querySelector("#table-body");
    return {
      head: th.textContent.trim(), headWhole: th.scrollWidth <= th.clientWidth,
      heights: [...new Set(rows.map((tr) => Math.round(tr.getBoundingClientRect().height)))],
      longLines: long ? lines(long) : 0,
      maxLines: Math.max(...clamps.map(lines)),
      longTitle: long ? long.parentElement.title.length >= long.textContent.trim().length : false,
      total, tbodyH: Math.round(tbody.getBoundingClientRect().height),
    };
  });
  assertEq(r.head, "Source", "the source column header");
  assert(r.headWhole, "the Source header is cut off");
  assertEq(r.heights.join(","), "36", "rows are not all ROW_H tall");
  assertEq(r.longLines, 2, "no long source detail shows on two lines");
  assert(r.maxLines <= 2, `a source detail shows on ${r.maxLines} lines`);
  assert(r.longTitle, "the clamped detail's title does not carry its whole text");
  assert(Math.abs(r.tbodyH - r.total * 36) <= 36,
    `the table's height ${r.tbodyH} is not ${r.total} rows of ROW_H`);
});

test("Browse's sidebar children align and its search box clears", async (page) => {
  await switchTab(page, "browse");
  await page.waitForSelector("#browse-facet-list .browse-facet-link.is-sub", { timeout: 10000 });
  const xs = await page.$$eval("#browse-facet-list .browse-facet-link.is-sub .bf-label",
    (ls) => ls.map((l) => Math.round(l.getBoundingClientRect().left)));
  assertAtLeast(xs.length, 3, "too few child entries to compare");
  assertEq([...new Set(xs)].join(","), String(xs[0]), "child entries start at different x");

  const count = () => page.$eval("#browse-count", (e) => e.textContent);
  const clearShown = () => page.$eval("#browse-search-clear", (b) => b.checkVisibility());
  // An earlier test leaves a query in the box; start from an empty one.
  await page.$eval("#browse-search", (e) => { e.value = ""; e.dispatchEvent(new Event("input")); });
  await new Promise((r) => setTimeout(r, 400));   // past the 150ms debounce
  const all = await count();
  assertEq(await clearShown(), false, "the x shows on an empty box");
  await page.type("#browse-search", "crate");
  await page.waitForFunction((c) => document.querySelector("#browse-count").textContent !== c,
    { timeout: 5000 }, all);
  assert(await clearShown(), "no x in a non-empty search box");
  await page.click("#browse-search-clear");
  await page.waitForFunction((c) => document.querySelector("#browse-count").textContent === c,
    { timeout: 5000 }, all);
  assertEq(await page.$eval("#browse-search", (i) => i.value), "", "the x did not empty the box");
  assertEq(await clearShown(), false, "the x stays after clearing");
});

test("Batch edit's search box clears with its own x", async (page) => {
  await switchTab(page, "advanced");
  await page.waitForSelector("#panel-advanced table tbody tr", { timeout: 20000 });
  const count = () => page.$eval("#row-count", (e) => e.textContent);
  const clearShown = () => page.$eval("#search-clear", (b) => b.checkVisibility());
  await page.$eval("#search", (e) => { e.value = ""; e.dispatchEvent(new Event("input")); });
  await new Promise((r) => setTimeout(r, 400));
  const all = await count();
  assertEq(await clearShown(), false, "the x shows on an empty box");
  await page.type("#search", "crate");
  await page.waitForFunction((c) => document.querySelector("#row-count").textContent !== c,
    { timeout: 5000 }, all);
  assert(await clearShown(), "no x in a non-empty search box");
  await page.click("#search-clear");
  await page.waitForFunction((c) => document.querySelector("#row-count").textContent === c,
    { timeout: 5000 }, all);
  assertEq(await page.$eval("#search", (i) => i.value), "", "the x did not empty the box");
  assertEq(await clearShown(), false, "the x stays after clearing");
});

test("Zanil flanks the Luxury column, blurred, mirrored, behind the controls", async (page) => {
  await page.setViewport({ width: 1500, height: 1000 });
  try {
    await switchTab(page, "luxury");
    await page.waitForFunction(() => [...document.querySelectorAll("#zanil-host img")]
      .every((i) => i.complete && i.naturalWidth > 0) && document.querySelectorAll("#zanil-host img").length === 2,
    { timeout: 10000 });
    const r = await page.evaluate(() => {
      const [left, right] = [...document.querySelectorAll("#zanil-host img")];
      const col = document.querySelector(".luxury-mask").getBoundingClientRect();
      const vw = document.documentElement.clientWidth;
      const L = left.getBoundingClientRect(), R = right.getBoundingClientRect();
      const host = document.querySelector("#zanil-host");
      host.style.pointerEvents = "auto";
      const covered = [...document.querySelectorAll(".luxury-mask input, .luxury-mask button, .luxury-mask textarea, .luxury-mask select")]
        .filter((c) => c.checkVisibility()).filter((c) => {
          const b = c.getBoundingClientRect();
          const top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
          return top && top.closest("#zanil-host");
        }).length;
      const cards = [...document.querySelectorAll(".luxury-mask .lux-step")].map((c) => c.getBoundingClientRect());
      let under = 0;
      for (const [x, fig] of [[L.right - 5, L], [R.left + 5, R]]) {
        for (let y = fig.top + 20; y < fig.bottom - 20; y += 20) {
          if (!cards.some((c) => x > c.left && x < c.right && y > c.top && y < c.bottom)) continue;
          if (document.elementFromPoint(x, y)?.closest("#zanil-host")) under++;
        }
      }
      host.style.pointerEvents = "";
      return {
        heights: [L.height, R.height].map(Math.round),
        mirrored: getComputedStyle(right).transform !== "none" && getComputedStyle(left).transform === "none",
        blurred: [left, right].every((i) => /blur/.test(getComputedStyle(i).filter)),
        inside: L.left >= 0 && R.right <= vw,
        colCentred: Math.abs((col.left + col.right) / 2 - vw / 2) <= 1,
        covered, under,
      };
    });
    assert(r.heights.every((h) => h >= 500), `Zanil is not at least 500px tall: ${r.heights}`);
    assert(r.mirrored, "the right figure is not the mirrored copy");
    assert(r.blurred, "a figure is not blurred");
    assert(r.inside, "a figure runs off the window at 1500px");
    assert(r.colCentred, "the Luxury column moved off centre");
    assertEq(r.covered, 0, "a Luxury control sits under Zanil");
    assertEq(r.under, 0, "Zanil paints over a step card");
    const col = await page.$eval(".luxury-mask", (m) => m.getBoundingClientRect().toJSON());
    const [L, R] = await page.$$eval("#zanil-host img", (is) => is.map((i) => i.getBoundingClientRect().toJSON()));
    assert(L.right > col.left && L.right - col.left <= 60, `the left figure is not tucked behind the column: ${L.right - col.left}`);
    assert(col.right > R.left && col.right - R.left <= 60, `the right figure is not tucked behind the column: ${col.right - R.left}`);
  } finally {
    await page.setViewport({ width: 1400, height: 950 });
  }
});

test("clicking a Browse card keeps the other cards' icons", async (page) => {
  await switchTab(page, "browse");
  await page.waitForSelector("#panel-browse .browse-card", { timeout: 15000 });
  await page.evaluate(() => {
    window.__icons = [...document.querySelectorAll("#panel-browse .browse-card .browse-card-icon > *")];
  });
  await page.click("#panel-browse .browse-card:nth-child(2)");
  const same = await page.evaluate(() => {
    const now = [...document.querySelectorAll("#panel-browse .browse-card .browse-card-icon > *")];
    return now.length === window.__icons.length && now.every((n, i) => n === window.__icons[i]);
  });
  assertEq(same, true, "a click rebuilt the icons, which makes them flicker");
  await switchTab(page, "about");
  await switchTab(page, "browse");
  const reused = await page.evaluate(() => {
    const now = new Set(document.querySelectorAll("#panel-browse .browse-card .browse-card-icon > img"));
    return window.__icons.filter((n) => n.tagName === "IMG").some((n) => now.has(n));
  });
  assertEq(reused, true, "reopening Browse built every icon again");
});

test("Quick Edit shows only what a contributor should reach for", async (page) => {
  const labels = (scope) => page.$$eval(`${scope} .form-label`, (ls) => ls.map((l) => ({
    text: l.firstChild.textContent.trim(),
    tip: l.querySelector(".tip-bubble")?.firstChild?.textContent || "",
  })));
  const quick = async (type) => {
    const key = await page.evaluate((t) => window.__proto.sampleRecord(t)._key, type);
    await page.evaluate((k) => window.__proto.openQuickEdit(k), key);
    await page.waitForSelector(".modal-backdrop .form-label", { timeout: 10000 });
    const ls = await labels(".modal-backdrop");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector(".modal-backdrop"), { timeout: 5000 });
    return ls;
  };

  const drop = await quick("drop");
  const names = drop.map((l) => l.text);
  for (const gone of ["Flags", "Drop rarity", "Last seen"]) {
    assert(!names.includes(gone), `Quick Edit on a drop offers ${gone}: ${names.join(", ")}`);
  }
  assert(!names.some((n) => /goes to the game data/.test(n)), "a label still says it goes to the game data");
  const note = drop.find((l) => l.text === "Extra detail");
  assert(note, `no "Extra detail" in Quick Edit: ${names.join(", ")}`);
  assert(/in game/i.test(note.tip), `the note's help does not explain where it appears: ${note.tip}`);
  assertEq(drop.find((l) => l.text === "Price")?.tip, "Blank means no price.", "the price help");

  const lux = await quick("luxury");
  const seen = lux.find((l) => l.text === "Last seen");
  assert(seen, `Quick Edit on a Luxury record has no Last seen: ${lux.map((l) => l.text).join(", ")}`);
  assertEq(seen.tip, "Date this item was last offered (only relevant for Luxury furnishings)", "the Last seen help");

  await switchTab(page, "advanced");
  await page.waitForSelector("#panel-advanced tbody tr:not(.spacer)", { timeout: 10000 });
  await page.click("#panel-advanced tbody tr:not(.spacer) td:nth-child(3)");
  await page.waitForSelector("#panel-advanced .detail-pane .form-label", { timeout: 10000 });
  const batch = (await labels("#panel-advanced .detail-pane")).map((l) => l.text);
  for (const kept of ["Last seen", "Drop rarity"]) {
    assert(batch.includes(kept), `Batch edit no longer offers ${kept}: ${batch.join(", ")}`);
  }
  assert(!batch.includes("Flags"), "Batch edit still offers Flags");

  const zero = await page.evaluate(() => {
    const r = structuredClone(window.__proto.sampleRecord("drop"));
    r.cost = [{ currency: "GOLD", amount: 0 }];
    return window.__proto.validate(r).errors.map((e) => e.code);
  });
  assert(zero.includes("cost_amount_invalid"), `a price of 0 is accepted: ${zero}`);
});

test("Batch edit sizes id, price and version to their content", async (page) => {
  const measure = () => page.evaluate(() => {
    const ths = [...document.querySelectorAll("#scroller thead th")];
    const w = (i) => Math.round(ths[i].getBoundingClientRect().width);
    const ver = [...document.querySelectorAll("#table-body tr:not(.spacer) td:nth-child(7)")]
      .filter((td) => td.scrollWidth > td.clientWidth).map((td) => td.textContent);
    return { id: w(1), name: w(2), details: w(4), price: w(5), version: w(6),
      heads: ths.filter((t) => t.scrollWidth > t.clientWidth).map((t) => t.textContent.trim()), ver };
  });
  await switchTab(page, "advanced");
  await page.waitForSelector("#panel-advanced tbody tr:not(.spacer)", { timeout: 10000 });
  try {
    await page.setViewport({ width: 1280, height: 900 });
    const small = await measure();
    await page.setViewport({ width: 1920, height: 1080 });
    const big = await measure();
    for (const [k, m] of [["1280", small], ["1920", big]]) {
      assertEq(m.heads.join(", "), "", `a header is cut off at ${k}px`);
      assertEq(m.ver.join(", "), "", `a version is cut off at ${k}px`);
    }
    for (const col of ["id", "price", "version"]) {
      assertEq(big[col], small[col], `the ${col} column grows with the window`);
    }
    assert(small.details >= 200, `Details is only ${small.details}px at 1280px`);
    assert(small.details > small.price, "Details is narrower than Price at 1280px");
  } finally {
    await page.setViewport({ width: 1400, height: 950 });
  }
});

test("an invalid price marks the price input in both editors", async (page) => {
  const zeroIn = async (scope) => {
    await page.$eval(`${scope} [data-field="cost.0.amount"]`, (i) => {
      i.value = "0";
      i.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.waitForFunction((s) => document.querySelector(`${s} [data-field="cost.0.amount"]`)
      ?.closest(".form-row")?.classList.contains("is-invalid"), { timeout: 5000 }, scope)
      .catch(() => {});
    return page.$eval(`${scope} [data-field="cost.0.amount"]`, (i) => {
      const r = i.closest(".form-row");
      return { marked: r.classList.contains("is-invalid"),
        red: getComputedStyle(i).borderTopColor, message: r.querySelector(".field-error")?.textContent || "" };
    });
  };
  const red = await page.evaluate(() => {
    const p = document.createElement("p"); p.style.color = "var(--danger)"; document.body.append(p);
    const c = getComputedStyle(p).color; p.remove(); return c;
  });

  const key = await page.evaluate(() => window.__proto.sampleRecord("vendor")._key);
  await page.evaluate((k) => window.__proto.openQuickEdit(k), key);
  await page.waitForSelector('.modal-backdrop [data-field="cost.0.amount"]', { timeout: 10000 });
  const quick = await zeroIn(".modal-backdrop");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector(".modal-backdrop"), { timeout: 5000 });
  for (const [where, r] of [["Quick Edit", quick]]) {
    assert(r.marked, `${where}: the price row is not marked invalid`);
    assertEq(r.red, red, `${where}: the price input is not painted`);
    assert(/1 or more/.test(r.message), `${where}: no price message in the row: "${r.message}"`);
  }

  await switchTab(page, "advanced");
  await page.waitForSelector("#panel-advanced tbody tr:not(.spacer)", { timeout: 10000 });
  await page.click("#panel-advanced tbody tr:not(.spacer) td:nth-child(3)");
  await page.waitForSelector('#panel-advanced .detail-pane [data-field="cost.0.amount"]', { timeout: 10000 });
  const batch = await zeroIn("#panel-advanced .detail-pane");
  assert(batch.marked, "Batch edit: the price row is not marked invalid");
  assertEq(batch.red, red, "Batch edit: the price input is not painted");
  assert(/1 or more/.test(batch.message), `Batch edit: no price message in the row: "${batch.message}"`);
  // Leave the record as it was for the tests after this one.
  await page.$eval('#panel-advanced .detail-pane [data-field="cost.0.amount"]', (i) => {
    i.value = "100"; i.dispatchEvent(new Event("input", { bubbles: true }));
  });
});

test("Luxury, Crown, Maintenance and About share one box width", async (page) => {
  await page.setViewport({ width: 1500, height: 950 });
  const box = (sel) => page.$eval(sel, (e) => Math.round(e.getBoundingClientRect().width));
  const widths = {};
  try {
    await switchTab(page, "luxury");
    widths.luxury = await box("#panel-luxury .lux-step");
    await switchTab(page, "crown-store");
    await page.click("#subtab-crown-store-add-prices");
    await page.waitForSelector(".cstore-controls", { visible: true, timeout: 10000 });
    widths.prices = await box(".cstore-controls");
    await page.click("#subtab-crown-store-crate-seasons");
    await page.waitForSelector(".crate-mask .lux-step", { visible: true, timeout: 10000 });
    widths.crates = await box(".crate-mask .lux-step");
    await switchTab(page, "maintenance");
    for (const s of ["check", "sources", "vocab"]) {
      await page.click(`#maint-tab-${s}`);
      await page.waitForSelector(`#maint-${s}:not([hidden])`, { timeout: 10000 });
      widths[s] = await box(`#maint-${s}`);
    }
    await switchTab(page, "about");
    widths.about = await box("#panel-about .about-box");
  } finally {
    await page.setViewport({ width: 1400, height: 950 });
  }
  const sizes = [...new Set(Object.values(widths))];
  assertEq(sizes.length, 1, `the boxes differ: ${JSON.stringify(widths)}`);
  const text = await page.$eval("#panel-about .about-box", (e) => e.textContent);
  assert(/How to contribute/.test(text), "About's text is not inside its box");
});

test("names: an English item name is changed on the Names tab and shows in Batch edit until reverted", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "names");
  await page.waitForFunction(() => /^\d+ entries$/.test(document.querySelector("#names-count")?.textContent || ""),
    { timeout: 15000 });
  await page.click('#names-lists [data-list="game:items"]');
  await page.type("#names-search", "114327");
  const cell = '#names-table td.names-editable[data-name-id="114327"]';
  await page.waitForSelector(`${cell} .names-edit-button`, { timeout: 10000 });
  const gameName = await page.$eval(cell, (e) => e.textContent);
  assert(gameName && !/add name/i.test(gameName), `114327 has no name to show: ${gameName}`);

  const NEW = "Test Renamed Stool";
  await page.$eval(`${cell} .names-edit-button`, (e) => e.click());
  await page.$eval(`${cell} input`, (e, v) => { e.value = v; e.dispatchEvent(new Event("input")); }, NEW);
  await page.keyboard.press("Enter");
  const mine = (await diffLines(page)).filter((l) => l.id === 114327);
  assertEq(JSON.stringify(mine), JSON.stringify([{ v: 1, op: "name", kind: "items", id: 114327, locale: "en", name: NEW }]),
    "the rename is not one English item name line");

  await switchTab(page, "advanced");
  await page.evaluate(() => {
    const c = document.querySelector("#filter-changed");
    if (c.checked) c.click();
    const s = document.querySelector("#search");
    s.value = "114327";
    s.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const shown = () => page.evaluate(() => [...document.querySelectorAll("#panel-advanced tbody tr:not(.spacer)")]
    .find((tr) => tr.cells[1]?.textContent === "114327")?.cells[2].textContent);
  await page.waitForFunction((v) => [...document.querySelectorAll("#panel-advanced tbody tr:not(.spacer)")]
    .some((tr) => tr.cells[1]?.textContent === "114327" && tr.cells[2].textContent === v), { timeout: 10000 }, NEW).catch(() => {});
  assertEq(await shown(), NEW, "Batch edit does not show the renamed item");
  assertEq(await page.$('#panel-advanced [data-field="name_overrides.en"]'), null, "the record form still has an Item name box");

  await switchTab(page, "names");
  await page.click("#names-table tr.is-pending .names-revert");
  assertEq(await page.$eval(cell, (e) => e.textContent), gameName, "Revert did not restore the game's name");
  assert(await page.$eval("#btn-submit", (e) => e.disabled), "the reverted rename can still be sent");
});

test("icons show loading until the map lands, then turn into the icon", async (page) => {
  let release;
  refDataGate = new Promise((res) => { release = res; });
  try {
    await page.evaluate(() => {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (/^furcat-(iconcache|refdata)-/.test(k)) localStorage.removeItem(k);
      }
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForBoot(page);

    await page.evaluate(async () => {
      const m = await import("./external-links.js");
      const host = document.createElement("div");
      host.id = "t270";
      host.append(m.itemIconImg(114327, "known"), m.itemIconImg(50000, "uncovered"));
      document.body.append(host);
    });
    const loading = await page.$$eval("#t270 > *", (n) => n.map((e) =>
      e.classList.contains("ext-icon-loading")));
    assertEq(loading.join(","), "true,true", "a cell does not say it is loading");

    await switchTab(page, "browse");
    await page.$eval("#browse-search", (e) => {
      e.value = "114327";
      e.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.waitForSelector("#panel-browse .browse-card .ext-icon-loading", { timeout: 10000 });

    release();
    await page.waitForFunction(() => {
      const [a, b] = document.querySelectorAll("#t270 > *");
      return a?.tagName === "IMG" && b && !b.classList.contains("ext-icon-loading");
    }, { timeout: 15000 });
    const [known, uncovered] = await page.$$eval("#t270 > *", (n) => n.map((e) =>
      ({ tag: e.tagName, src: e.getAttribute("src") || "", title: e.title || "" })));
    assert(known.src.includes("housing_alt_fur_stool002"), `the wrong icon arrived: ${known.src}`);
    assert(/no icon known/.test(uncovered.title), `the uncovered id reads "${uncovered.title}"`);
    await page.waitForFunction(() => {
      const img = document.querySelector("#panel-browse .browse-card img");
      return img && img.getAttribute("src").includes("housing_alt_fur_stool002");
    }, { timeout: 15000 });
    assertEq(await page.$$eval(".ext-icon-loading", (n) => n.length), 0,
      "a placeholder is still loading after the map arrived");
  } finally {
    refDataGate = null;
    release?.();
    await page.evaluate(() => document.querySelector("#t270")?.remove());
  }
});

test("a page opened on Batch edit shows zone names once they arrive, without losing a click in progress", async (page) => {
  const ROW = "#panel-advanced tbody tr:not(.spacer)";
  const zones = () => page.$$eval(`${ROW} .cell-source-detail`, (cells) =>
    cells.map((c) => c.textContent).find((text) => text.includes("; ")) || "");
  let release;
  refDataGate = new Promise((res) => { release = res; });
  try {
    await page.evaluate(() => { history.replaceState(null, "", `${location.pathname}#advanced`); });
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForBoot(page);
    await page.waitForSelector(ROW, { timeout: 10000 });
    const symbols = await zones();
    assert(/\b[A-Z]{4,}; [A-Z]{4,}\b/.test(symbols), `no row lists zone symbols before the names are in: "${symbols}"`);

    // Held down while the names land: the rows under the pointer must survive until the release.
    const cell = await page.$(`${ROW} td:nth-child(3)`);
    const box = await cell.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    const names = page.waitForResponse((r) => /\/reference-data\/names\./.test(r.url()), { timeout: 15000 });
    release();
    await names;
    await new Promise((r) => setTimeout(r, 300));
    await page.mouse.up();
    await page.waitForSelector("#panel-advanced #detail h2", { timeout: 5000 });
    assert(await page.$(`${ROW}.selected`), "the click held while the names arrived selected no row");

    await page.waitForFunction((sel, was) => [...document.querySelectorAll(`${sel} .cell-source-detail`)]
      .every((c) => !c.textContent.includes(was)), { timeout: 5000 }, ROW, symbols.split(" \u00b7 ").pop());
    const named = await zones();
    assert(/[a-z]{3,}; /.test(named), `the zones still read as symbols: "${named}"`);
  } finally {
    refDataGate = null;
    release?.();
    await page.mouse.up().catch(() => {});
    await page.evaluate(() => { history.replaceState(null, "", location.pathname); });
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForBoot(page);
  }
});

test("findings mark their own field, follow the edit, and have no block", async (page) => {
  await switchTab(page, "advanced");
  await page.waitForSelector("#panel-advanced table tbody tr", { timeout: 20000 });
  await page.evaluate(() => {
    [...document.querySelectorAll("#panel-advanced button")]
      .find((b) => /add new/i.test(b.textContent)).click();
  });
  await page.waitForSelector("#adv-id", { timeout: 10000 });

  const shape = () => page.evaluate(() => {
    const pathOf = (el) => el.querySelector("[data-findings]")?.getAttribute("data-findings");
    return {
      marked: [...document.querySelectorAll("#panel-advanced .form-row.is-invalid")]
        .map(pathOf).sort(),
      messaged: [...document.querySelectorAll("#panel-advanced .form-row .field-error")]
        .map((p) => p.closest("[data-findings]")?.getAttribute("data-findings")).sort(),
      block: document.querySelectorAll(
        "#panel-advanced .detail-validation, #panel-advanced .v-list").length,
    };
  });

  const before = await shape();
  assertAtLeast(before.marked.length, 2, "a new record marks fewer than two rows");
  assertEq(before.marked.join(","), before.messaged.join(","),
    "a row states an error without marking itself, or marks itself without saying why");
  assert(before.marked.includes("id"), `the id row is not marked: [${before.marked}]`);
  assertEq(before.block, 0, "the summary block under the form is still there");

  await page.click("#adv-id");
  await page.type("#adv-id", "999000001");
  await page.waitForFunction(
    () => !document.querySelector("#adv-id")?.closest(".form-row")?.classList.contains("is-invalid"),
    { timeout: 5000 },
  );
  assertEq(await page.evaluate(() => document.activeElement?.id), "adv-id",
    "the form was rebuilt under the contributor: focus left the input");
  const fixed = await shape();
  assert(!fixed.marked.includes("id"), `the id row is still marked: [${fixed.marked}]`);
  assertEq(fixed.marked.join(","), fixed.messaged.join(","),
    "a mark and its message parted company mid-edit");

  await page.evaluate(() => {
    const i = document.querySelector("#adv-id");
    i.value = "";
    i.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.waitForFunction(
    () => document.querySelector("#adv-id")?.closest(".form-row")?.classList.contains("is-invalid"),
    { timeout: 5000 },
  );

  const multi = await page.evaluate(() => {
    const perCat = new Map(), perId = new Map();
    for (const r of window.__proto.records()) {
      const k = `${r._category}|${r.id}`;
      perCat.set(k, (perCat.get(k) || 0) + 1);
      perId.set(r.id, (perId.get(r.id) || 0) + 1);
    }
    for (const [k, n] of perCat) {
      const id = Number(k.split("|")[1]);
      if (n > 1 && perId.get(id) === n) return id;
    }
    return null;
  });
  assert(multi, "no item in the data set has two records in one category");
  await page.evaluate((id) => {
    const s = document.querySelector("#search");
    s.value = id;
    s.dispatchEvent(new Event("input", { bubbles: true }));
  }, String(multi));
  await page.waitForFunction(
    (want) => {
      const tr = document.querySelector("#panel-advanced table tbody tr");
      return tr && tr.textContent.includes(want);
    },
    { timeout: 10000 }, String(multi),
  );
  await page.click("#panel-advanced table tbody tr");
  await page.waitForSelector("#adv-id", { timeout: 10000 });
  const idRow = await page.$eval('#panel-advanced [data-findings="id"]', (h) => h.textContent);
  assert(/other records here/.test(idRow),
    `the duplicate warning did not reach the id row: "${idRow}"`);
});

test("a crate season is added and filled in one place, with no paste and no price", async (page) => {
  await switchTab(page, "crown-store");
  await page.click("#subtab-crown-store-crate-seasons");
  await page.waitForSelector("#crate-item", { timeout: 10000 });

  assertEq(await page.$("#crate-paste"), null, "the crate screen still expects a paste");
  const headers = await page.$$eval("#panel-crown-store .lux-preview th",
    (n) => n.map((e) => e.textContent.trim().toLowerCase()));
  assert(!headers.some((h) => /price|cost/.test(h)),
    `the item list still has a price column: ${headers.join(", ")}`);

  const CRATE_NAME = "Test Hunt";
  const SYMBOL = "TEST_HUNT";
  const before = await page.evaluate(
    () => window.__proto.enums.crates.map((c) => c.symbol || c));
  assert(!before.includes(SYMBOL), "the test crate already exists in the data");
  await page.click("#crate-new-open");
  await page.waitForSelector("#crate-new-name", { timeout: 5000 });
  await page.type("#crate-new-name", CRATE_NAME);
  // An old season on purpose: a dateless crate sorts to the top of the picker, so without one this would pass even if adding the crate did not select it.
  await page.type("#crate-new-season", "2020-01");
  const shown = await page.$eval("#crate-new-symbol", (e) => e.textContent);
  assert(shown.includes(SYMBOL), `the code word is not shown before adding: "${shown}"`);
  const prefilled = await page.$eval("#crate-new-id", (e) => e.value);
  assert(Number(prefilled) > 0, `the crown crate id was not prefilled: "${prefilled}"`);
  await page.click("#crate-new-add");
  await page.waitForFunction(
    (sym) => document.querySelector("#crate-crate")?.value === sym,
    { timeout: 10000 }, SYMBOL,
  );
  const known = await page.evaluate(
    () => window.__proto.enums.crates.map((c) => c.symbol || c));
  assert(known.includes(SYMBOL), "the new crate never reached the live vocabulary");

  const ids = await page.evaluate(() => {
    const have = new Set(window.__proto.records().map((r) => r.id));
    const out = [];
    for (let id = 9910001; out.length < 2; id++) if (!have.has(id)) out.push(id);
    return out;
  });
  for (const id of ids) {
    await page.click("#crate-item");
    await page.type("#crate-item", String(id));
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      (want) => document.querySelectorAll("#crate-preview-body tr").length === want,
      { timeout: 10000 }, ids.indexOf(id) + 1,
    );
  }
  const emptied = await page.$eval("#crate-item", (e) => e.value);
  assertEq(emptied, "", "the item box keeps the last item instead of taking the next");

  await page.click("#crate-commit");
  await page.waitForFunction(
    () => /Added to the change list: [1-9]/.test(
      document.querySelector("#crate-commit-status")?.textContent || ""),
    { timeout: 10000 },
  );
  const made = await page.evaluate((wanted) => window.__proto.records()
    .filter((r) => wanted.includes(r.id))
    .map((r) => ({ id: r.id, crate: r.source?.crate, costs: (r.cost || []).length })), ids);
  assertEq(made.length, 2, "the items did not reach the records");
  for (const r of made) {
    assertEq(r.crate, SYMBOL, `id ${r.id} was not filed under the new crate`);
    assertEq(r.costs, 0, `id ${r.id} carries a price a crate item cannot have`);
  }

  const lines = await diffLines(page);
  const enumLine = lines.find((l) => l.op === "add-enum" && l.value === SYMBOL);
  assert(enumLine, "the new crate is not in the submission");
  assertEq(enumLine.enum, "crates", `the crate was queued as ${enumLine.enum}`);
  assertEq(enumLine.meta?.name, CRATE_NAME, "the crate's name did not ride along");
  assertEq(enumLine.meta?.season, "2020-01", "the season did not ride along");
});

test("crate seasons: an item is found by name and picked from the matches", async (page) => {
  await switchTab(page, "crown-store");
  await page.evaluate(() => [...document.querySelectorAll("button")]
    .find((b) => /crate seasons/i.test(b.textContent))?.click());
  await page.waitForSelector("#crate-item", { timeout: 10000 });
  await page.click("#crate-clear");
  await page.click("#crate-item");
  await page.type("#crate-item", "Khajiit Stool");
  await page.waitForSelector("#crate-matches li", { timeout: 5000 });
  const first = await page.$eval("#crate-matches li .cstore-match-id", (e) => e.textContent);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelectorAll("#crate-preview-body tr").length >= 1,
    { timeout: 5000 });
  const row = await page.$eval("#crate-preview-body tr", (tr) => tr.textContent);
  assert(row.includes(first.replace("#", "")), `the picked match ${first} is not the listed row: ${row}`);
  assertEq(await page.$$eval("#crate-matches li", (l) => l.length), 0, "the matches stay open");
  await page.click("#crate-clear");
});

test("a record added and then edited exports one add line with the edit", async (page) => {
  const NEW_ID = 9900101;
  await switchTab(page, "advanced");
  await page.evaluate(() => {
    [...document.querySelectorAll("#panel-advanced button")]
      .find((b) => /add new/i.test(b.textContent)).click();
  });
  await page.waitForSelector("#adv-id", { timeout: 10000 });
  await page.click("#adv-id");
  await page.type("#adv-id", String(NEW_ID));
  await page.select('#panel-advanced [name="source.type"]', "drop");
  await page.waitForFunction(
    () => window.__proto.editing()?.source?.type === "drop", { timeout: 5000 });

  const save = async () => {
    await page.$$eval("#panel-advanced .form-actions button", (bs) => {
      const b = bs.find((x) => /save to the change list/i.test(x.textContent));
      if (b) b.click();
    });
  };
  await save();
  await page.waitForFunction(
    (id) => window.__proto.records().some((r) => r.id === id), { timeout: 10000 }, NEW_ID);

  const other = await page.evaluate(() => {
    const sel = document.querySelector('#panel-advanced [name="availability.version"]');
    const opts = [...sel.options].map((o) => o.value).filter((v) => v && v !== sel.value);
    return opts[0];
  });
  assert(other, "only one game update to choose from");
  await page.select('#panel-advanced [name="availability.version"]', other);
  await save();

  const mine = (await diffLines(page)).filter((l) => l.id === NEW_ID);
  assertEq(mine.length, 1, `the record exports ${mine.length} lines, not one`);
  assertEq(mine[0].op, "add",
    `an edited add exports an ${mine[0].op} line, addressed to a record the file has never had`);
  assertEq(mine[0].record?.availability?.version, other,
    "the add line does not carry the edit");
});

const DUMP_IDS = [9900001, 9900002];

test("an in-game Gold trader dump pastes with no source question, arrives Unconfirmed with its price, and shows in Maintenance", async (page) => {
  await switchTab(page, "advanced");
  assertEq(await page.$("#adv-import-category"), null,
    "the paste panel still asks which source a dump comes from");

  const dump = DUMP_IDS
    .map((id) => JSON.stringify({ format: "furniture-discovery-v1", locale: "en", apiVersion: 101051, record: { id },
      meta: { id, name: `Test Dump Item ${id}`, icon: "/esoui/art/icons/test.dds", quality: 2, cat: 5, sub: 6, theme: 0 },
      offer: { currency: "GOLD", amount: 1234 } }))
    .join("\n");
  await page.evaluate((text) => {
    document.querySelector("#btn-add-dump").click();
    document.querySelector("#adv-import-paste").value = text;
  }, dump);
  await page.click("#adv-import-run");
  await page.waitForFunction(
    () => (document.querySelector("#adv-import-status")?.textContent || "").length > 0,
    { timeout: 10000 },
  );
  const status = await page.$eval("#adv-import-status", (e) => e.textContent);

  const rows = await page.evaluate((ids) => window.__proto.records()
    .filter((r) => ids.includes(r.id))
    .map((r) => ({ id: r.id, type: r.source?.type, keys: Object.keys(r.source || {}),
                   costs: (r.cost || []).length, cat: r._category,
                   version: r.availability?.version })), DUMP_IDS);
  assertEq(rows.length, DUMP_IDS.length, `the dump did not land: "${status}"`);
  for (const r of rows) {
    assertEq(r.type, "rumour", `id ${r.id} arrived with a source the dump cannot know`);
    assertEq(r.keys.join(","), "type", `id ${r.id} carries source detail it cannot have`);
    assertEq(r.costs, 1, `id ${r.id} lost the dumped price`);
    assertEq(r.cat, "rumour", `id ${r.id} was filed under ${r.cat}`);
  }
  assert(status.includes("2 Unconfirmed with a price"), `the priced rumours are not reported: "${status}"`);
  await switchTab(page, "maintenance");
  await page.waitForSelector("#maint-filter", { timeout: 10000 });
  await page.select("#maint-filter", "pricedrumour");
  await page.waitForFunction((ids) => ids.every((id) => (document.querySelector("#maint-body")?.textContent || "").includes(String(id))),
    { timeout: 10000 }, DUMP_IDS);
  await switchTab(page, "advanced");
});

test("several ticked rows take one source in a single edit", async (page) => {
  await page.evaluate(() => {
    const s = document.querySelector("#search");
    s.value = "990000";
    s.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.waitForFunction(
    () => document.querySelectorAll("#panel-advanced tbody tr:not(.spacer)").length === 2,
    { timeout: 10000 },
  );

  await page.click("#tick-all");
  await page.waitForSelector("#multi-apply", { timeout: 10000 });
  const count = await page.$eval("#multi-count", (e) => e.textContent);
  assertEq(count, "2 records ticked", `the batch panel miscounts: "${count}"`);
  const fields = await page.$$eval("#panel-advanced .edit-form [data-field]",
    (n) => n.map((e) => e.getAttribute("data-field")));
  const BATCH = ["cost.0.amount", "cost.0.currency", "availability.version", "availability.last_seen", "notes"];
  assert(fields.every((f) => f.startsWith("source.") || BATCH.includes(f)),
    `the batch form offers a per-record field: ${fields.join(", ")}`);

  await page.select('#panel-advanced [name="source.type"]', "drop");
  await page.click("#multi-apply");
  await page.waitForFunction(
    () => (document.querySelector("#multi-message")?.textContent || "").length > 0,
    { timeout: 10000 },
  );
  const msg = await page.$eval("#multi-message", (e) => e.textContent);

  const after = await page.evaluate((ids) => window.__proto.records()
    .filter((r) => ids.includes(r.id))
    .map((r) => ({ id: r.id, type: r.source?.type, cat: r._category })), DUMP_IDS);
  assertEq(after.length, DUMP_IDS.length, "a record vanished");
  for (const r of after) {
    assertEq(r.type, "drop", `id ${r.id} did not take the source: "${msg}"`);
    assertEq(r.cat, "drop", `id ${r.id} was not re-filed: "${msg}"`);
  }
  assert(/2 changes/.test(msg), `the batch edit does not say what it did: "${msg}"`);

  const lines = await diffLines(page);
  for (const id of DUMP_IDS) {
    const mine = lines.filter((l) => l.id === id);
    assertEq(mine.length, 1, `id ${id} exports ${mine.length} lines, not one`);
    assertEq(mine[0].op, "add", `id ${id} exports an ${mine[0].op} line for a record the file has never had`);
    assertEq(mine[0].record?.source?.type, "drop",
      `id ${id} exports a line that does not carry the source just set`);
    assertEq(mine[0].category, "drop", `id ${id} is addressed to ${mine[0].category}`);
  }

  await page.$$eval("#panel-advanced .form-actions button", (bs) => {
    const b = bs.find((x) => /untick/i.test(x.textContent));
    if (b) b.click();
  });
  await page.waitForFunction(() => !document.querySelector("#multi-apply"),
    { timeout: 5000 });
  const ticksLeft = await page.$$eval("#panel-advanced tbody .cell-tick input",
    (n) => n.filter((x) => x.checked).length);
  assertEq(ticksLeft, 0, "a row stayed ticked after Untick them");
});

test("a batch edit writes only the field that was changed", async (page) => {
  await switchTab(page, "advanced");
  const pair = await page.evaluate(() => {
    const by = new Map();
    for (const r of window.__proto.records()) {
      if (!Number.isInteger(r.id) || r.blueprint != null) continue;
      if (Object.keys(r.source || {}).length < 2 || (r.cost || []).length !== 1) continue;
      const k = JSON.stringify(r.source);
      const seen = by.get(k);
      const other = seen?.find((s) => s.availability?.version !== r.availability?.version
        && s.id !== r.id);
      if (other) return [other, r].map((x) => ({ key: x._key, id: x.id,
        version: x.availability.version, source: x.source, cost: x.cost }));
      by.set(k, [...(seen || []), r]);
    }
    return null;
  });
  assert(pair, "no two records share a source and differ in game update");
  const [a, b] = pair;
  // An earlier import leaves "Changed only" on, these rows are unchanged.
  await page.evaluate(() => {
    const c = document.querySelector("#filter-changed");
    if (c.checked) c.click();
  });

  const tickById = async (id) => {
    await page.evaluate((q) => {
      const s = document.querySelector("#search");
      s.value = q;
      s.dispatchEvent(new Event("input", { bubbles: true }));
    }, String(id));
    await page.waitForFunction((q) => [...document.querySelectorAll(
      "#panel-advanced tbody tr:not(.spacer)")].some((tr) => tr.cells[1]?.textContent === q),
    { timeout: 10000 }, String(id));
    await page.evaluate((q) => {
      const tr = [...document.querySelectorAll("#panel-advanced tbody tr:not(.spacer)")]
        .find((x) => x.cells[1]?.textContent === q);
      tr.querySelector(".cell-tick input").click();
    }, String(id));
  };

  await tickById(a.id);
  await page.waitForFunction((id) => window.__proto.editing()?.id === id,
    { timeout: 5000 }, a.id);
  assertEq(await page.$("#multi-apply"), null, "one ticked row opened the batch panel");

  await tickById(b.id);
  await page.waitForSelector("#multi-apply", { timeout: 5000 });
  const shown = await page.evaluate(() => {
    const q = (n) => document.querySelector(`#panel-advanced [name="${n}"]`);
    const ver = q("availability.version");
    return {
      type: q("source.type")?.value,
      version: ver?.selectedOptions[0]?.textContent,
      price: document.querySelector('#panel-advanced [data-field="cost.0.amount"]')?.value,
      sourceFields: [...document.querySelectorAll('#panel-advanced .edit-form [data-field^="source."]')]
        .map((e) => [e.getAttribute("data-field"), e.value]),
    };
  });
  assertEq(shown.type, a.source.type, "the shared source type is not preselected");
  assertEq(shown.version, "(mixed - leave unchanged)",
    "a game update the records disagree on is not shown as mixed");
  assertEq(shown.price, JSON.stringify(a.cost) === JSON.stringify(b.cost) ? String(a.cost[0].amount) : "",
    "the price box does not show what the records share");
  for (const [f, v] of shown.sourceFields) {
    const want = a.source[f.slice("source.".length)];
    if (typeof want === "string" || typeof want === "number") {
      assertEq(v, String(want), `${f} does not show the value both records share`);
    }
  }

  const PRICE = 424242;
  await page.$eval('#panel-advanced [data-field="cost.0.amount"]', (el, v) => {
    el.value = String(v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }, PRICE);
  await page.click("#multi-apply");
  await page.waitForFunction(
    () => (document.querySelector("#multi-message")?.textContent || "").length > 0,
    { timeout: 10000 });
  const msg = await page.$eval("#multi-message", (e) => e.textContent);

  const after = await page.evaluate((keys) => window.__proto.records()
    .filter((r) => keys.includes(r._key))
    .map((r) => ({ key: r._key, version: r.availability?.version, source: r.source,
      cost: r.cost })), [a.key, b.key]);
  for (const was of [a, b]) {
    const now = after.find((r) => r.key === was.key);
    assertEq(now.version, was.version, `id ${was.id} lost its game update: "${msg}"`);
    assertEq(JSON.stringify(now.source), JSON.stringify(was.source),
      `id ${was.id} had its source rewritten`);
    assertEq(now.cost[0]?.amount, PRICE, `id ${was.id} did not take the price: "${msg}"`);
  }

  await page.$$eval("#panel-advanced .form-actions button", (bs) => {
    bs.find((x) => /untick/i.test(x.textContent))?.click();
  });
  await page.evaluate(() => {
    const s = document.querySelector("#search");
    s.value = "";
    s.dispatchEvent(new Event("input", { bubbles: true }));
  });
  // The search box applies after a delay; a test that ends before it leaves a table redraw to land under the next test's click.
  await page.waitForFunction((q) => [...document.querySelectorAll(
    "#panel-advanced tbody tr:not(.spacer)")].some((tr) => tr.cells[1]?.textContent !== q),
  { timeout: 10000 }, String(b.id));
});

test("the send screen's Edit changes opens Batch edit on the changed rows", async (page) => {
  await page.click("#btn-submit");
  await page.waitForSelector("#modal.open", { timeout: 10000 });
  const header = await page.$$eval("#modal-changelist th", (ths) => ths.map((t) => t.textContent.trim()));
  assertEq(header[header.length - 1], "Check", "the marker column has no header");
  const markers = await page.$$eval("#modal-changelist .chg-marker", (ms) => ms.map((m) => [m.textContent, m.title]));
  assert(!markers.some(([t]) => t === "10x"), "the cryptic 10x marker is back");
  assert(markers.every(([, tip]) => tip), `a marker has no explanation: ${JSON.stringify(markers)}`);
  const small = await page.evaluate(() => ({
    href: document.querySelector("#modal-open-issue").getAttribute("href") || "",
    shown: !document.querySelector("#modal-oversize").hidden,
  }));
  assert(small.href.includes("/issues/new?") && small.href.includes("body="), "a small submission is not a one-click issue");
  assertEq(small.shown, false, "a small submission shows the two-step guide");
  const danger = await page.$eval("#modal-discard", (b) => b.classList.contains("btn-danger"));
  assertEq(danger, true, "Start over is not a red button");
  await page.click("#modal-edit-changes");
  const state = await page.evaluate(() => ({
    modalOpen: document.querySelector("#modal").classList.contains("open"),
    batchShown: !document.querySelector("#panel-advanced")?.hidden,
    changedOnly: document.querySelector("#filter-changed").checked,
    rows: document.querySelectorAll("#panel-advanced tbody tr:not(.spacer)").length,
  }));
  assertEq(state.modalOpen, false, "the send screen stayed open");
  assertEq(state.batchShown, true, "Batch edit did not open");
  assertEq(state.changedOnly, true, "Changed only is off");
  assert(state.rows > 0, "Changed only shows no rows although changes are pending");
});

test("Batch edit remembers whether Add a detail was open", async (page) => {
  await switchTab(page, "advanced");
  const open = async () => {
    await page.click("#panel-advanced tbody tr:not(.spacer) td:nth-child(3)");
    await page.waitForSelector("#panel-advanced details.add-detail", { timeout: 10000 });
    return page.$eval("#panel-advanced details.add-detail", (d) => d.open);
  };
  const before = await open();
  await page.$eval("#panel-advanced details.add-detail > summary", (s) => s.click());
  await page.waitForFunction((was) => document.querySelector("#panel-advanced details.add-detail").open !== was, {}, before);
  await switchTab(page, "browse");
  await switchTab(page, "advanced");
  assertEq(await open(), !before, "the expander forgot its state");
  await page.$eval("#panel-advanced details.add-detail > summary", (s) => s.click());
});

test("the send screen discards the session's changes, after asking", async (page) => {
  const pending = await page.$eval("#pending-count", (e) => e.textContent);
  assert(/[1-9]/.test(pending),
    `nothing is buffered, so there is nothing to discard: "${pending}"`);
  await page.click("#btn-submit");
  await page.waitForSelector("#modal.open", { timeout: 10000 });

  await page.click("#modal-discard");
  const asked = await page.evaluate(() => {
    const ask = document.querySelector("#modal-discard-ask");
    return { shown: ask?.offsetParent !== null,
             question: document.querySelector("#modal-discard-question")?.textContent || "" };
  });
  assertEq(asked.shown, true, "the discard control asks nothing before discarding");
  assert(/discard all .* change/i.test(asked.question),
    `the question does not say what would go: "${asked.question}"`);

  await page.click("#modal-discard-no");
  const kept = await page.$eval("#pending-count", (e) => e.textContent);
  assertEq(kept, pending, "answering 'Keep them' dropped the changes anyway");

  await page.click("#modal-discard");
  await page.click("#modal-discard-yes");
  const deadline = Date.now() + 30000;
  let after = "";
  while (Date.now() < deadline) {
    after = await page.$eval("#pending-count", (e) => e.textContent).catch(() => "");
    if (after === "Nothing to send yet.") break;
    await new Promise((r) => setTimeout(r, 250));
  }
  await waitForBoot(page);
  assertEq(after, "Nothing to send yet.", "the discard left changes behind");
  const sendHidden = await page.$eval("#btn-submit", (b) => b.hidden);
  assertEq(sendHidden, true, "the send button outlived the changes it sends");
});

// Driver

// LAST, deliberately: this one RELOADS the page, and a reload empties the change buffer that the tests above build up between them
test("recipes: a crafted record shows the item it makes, and its icon", async (page) => {
  const manifestURL = "/reference-data/manifest.json";
  const recipesURL = "/reference-data/recipes.json";
  const shipped = JSON.parse(
    await fs.readFile(path.join(ROOT, "reference-data/manifest.json"), "utf8"));

  const { blueprint, made } = await page.evaluate(() => {
    const recipe = window.__proto.records().find(
      (r) => r.source?.type === "recipe" && r.id && r.blueprint);
    return { blueprint: recipe.blueprint, made: recipe.id };
  });

  const manifest = JSON.parse(JSON.stringify(shipped));
  manifest.datasets.recipes = {
    record_format: "furniture-recipes-v1", file: "recipes.json", count: 1,
  };
  overrides.set(manifestURL, JSON.stringify(manifest));
  overrides.set(recipesURL, JSON.stringify({ [String(blueprint)]: made }));
  try {
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForBoot(page);
    await page.waitForFunction(
      () => window.__proto.refData().state === "ready", { timeout: 15000 });

    const resolved = await page.evaluate(async (ids) => {
      const f = window.__proto.refData();
      for (let i = 0; i < 60 && f.resultOf(ids.blueprint) === null; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      for (let i = 0; i < 60 && !f.iconPath(ids.made); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      return {
        made: f.resultOf(ids.blueprint),
        viaRecipe: f.iconPath(ids.blueprint),
        ofItem: f.iconPath(ids.made),
        metaName: f.meta(ids.blueprint)?.name ?? null,
        itemName: f.meta(ids.made)?.name ?? null,
      };
    }, { blueprint, made });
    assertEq(resolved.made, made, "the blueprint does not resolve to its item");
    assert(resolved.ofItem, "the furnishing resolves no icon");
    assertEq(resolved.metaName, resolved.itemName,
      "a blueprint's metadata is not the metadata of the item it makes");

    await switchTab(page, "browse");
    await page.waitForSelector("#panel-browse .browse-card", { timeout: 15000 });
    await page.$eval("#browse-search", (e, id) => {
      e.value = String(id);
      e.dispatchEvent(new Event("input", { bubbles: true }));
    }, blueprint);
    await page.waitForFunction(
      (id) => {
        const c = document.querySelector("#panel-browse .browse-card");
        return c && c.textContent.includes(`#${id}`);
      },
      { timeout: 10000 }, made,
    );
    const card = await page.$eval("#panel-browse .browse-card",
      (c) => c.textContent.replace(/\s+/g, " "));
    assert(card.includes(`#${made}`), `the card does not name the item: ${card}`);
    const src = await page.$eval("#panel-browse .browse-card img",
      (i) => i.getAttribute("src") || "");
    assert(src.includes(resolved.ofItem),
      `the card does not show the furnishing's icon: ${src} vs ${resolved.ofItem}`);
    assert(card.includes(`from recipe #${blueprint}`),
      `the card does not name the recipe it came from: ${card}`);

    await page.$eval("#browse-search", (e, id) => {
      e.value = String(id);
      e.dispatchEvent(new Event("input", { bubbles: true }));
    }, made);
    await page.waitForFunction(
      (id) => [...document.querySelectorAll("#panel-browse .browse-card")]
        .some((c) => c.textContent.includes(`from recipe #${id}`)),
      { timeout: 10000 }, blueprint,
    );
  } finally {
    overrides.delete(manifestURL);
    overrides.delete(recipesURL);
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForBoot(page);
  }
});



test("discovery: metadata and recipe links survive paste and review", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "advanced");
  const dump = { format: "furniture-discovery-v1", locale: "en", apiVersion: 101051,
    record: { id: 9900081, blueprint: 9900082 },
    meta: { id: 9900081, name: 'Discovered Chair "new"', quality: 3, cat: 4, sub: 5,
      theme: 6, icon: "/esoui/art/icons/chair.dds" } };
  await page.evaluate((text) => {
    document.querySelector("#btn-add-dump").click();
    document.querySelector("#adv-import-paste").value = text;
  }, JSON.stringify(dump));
  await page.click("#adv-import-run");
  assert((await page.$eval("#adv-import-status", (e) => e.textContent)).includes("1 added"),
    "discovery was not added");
  const line = (await diffLines(page)).find((l) => l.id === dump.record.id);
  assertEq(line.record.blueprint, dump.record.blueprint, "blueprint was lost");
  assertEq(line.reference.meta.name, dump.meta.name, "name was lost");
  assertEq(line.reference.apiVersion, dump.apiVersion, "API evidence was lost");
  assertEq(line.record.meta, undefined, "metadata leaked into canonical source data");
  const meta = await page.evaluate((id) => window.__proto.refData().meta(id), dump.record.blueprint);
  assertEq(meta.icon, dump.meta.icon, "reference overlay did not resolve blueprint metadata");
  await page.click("#adv-import-run");
  assert((await page.$eval("#adv-import-status", (e) => e.textContent)).includes("1 already catalogued"),
    "repeat discovery was not skipped");
});

test("item details: Maintenance requests the ids, and a discovery of a published item becomes an item change", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "maintenance");
  await page.waitForSelector("#maint-filter", { timeout: 10000 });
  await page.select("#maint-filter", "missingname");
  assertEq(await page.$eval("#maint-request", (b) => b.hidden), false, "the request button is hidden");
  // Whatever the data lists today: the request carries exactly the rows shown.
  await page.waitForFunction(() => !document.querySelector("#maint-summary")?.textContent.startsWith("Still loading"),
    { timeout: 20000 });
  await page.click("#maint-request");
  const rows = await page.$eval("#maint-count", (e) => parseInt(e.textContent.replace(/\D/g, ""), 10) || 0);
  const ids = await page.$eval("#maint-request-ids", (t) => t.value.split(" ").filter(Boolean));
  assertEq(ids.length, rows, "the request does not list every row");
  // A stub row (placeholder icon, no category) is requested like a missing one; skipped once the data holds none.
  const stub = await page.evaluate(async () => {
    const manifest = await (await fetch("reference-data/manifest.json")).json();
    const known = new Set(window.__proto.records().map((r) => r.id));
    for (const shard of manifest.datasets.meta.shards) {
      const rows = (await (await fetch(`reference-data/${shard.file}`)).text()).split("\n").filter(Boolean).map((l) => JSON.parse(l));
      const row = rows.find((r) => known.has(r.id) && r.icon === "icon_missing" && r.cat == null);
      if (row) return row.id;
    }
    return null;
  });
  if (stub) assert(ids.includes(String(stub)), `stub metadata of ${stub} is not requested`);
  await page.select("#maint-filter", "invalid");
  assertEq(await page.$eval("#maint-request", (b) => b.hidden), true, "a check without requests offers one");

  await switchTab(page, "advanced");
  const id = await page.evaluate(() => window.__proto.records().find((r) => Number.isInteger(r.id)
    && r.source?.type !== "ignored" && r.source?.type !== "rumour").id);
  const line = JSON.stringify({ format: "furniture-discovery-v1", locale: "en", apiVersion: 101051,
    record: { id, source: { type: "rumour" }, cost: [], availability: { version: "NONE" } },
    meta: { id, name: "Renamed by the game", quality: 5, cat: 2, sub: 50, theme: 13,
      icon: "/esoui/art/icons/housing_test001.dds" } });
  const status = await pasteImport(page, line);
  assert(status.includes("1 item detail change"), `no item change: "${status}"`);
  const lines = await diffLines(page);
  assertEq(lines.length, 1, "the item change is not the only change");
  assertEq(lines[0].op, "item", "wrong operation");
  assertEq(lines[0].reference.meta.name, "Renamed by the game", "the game name was lost");
  assert(await page.$eval("#filter-changed", (c) => c.checked)
    && (await page.$$eval("#table-body tr:not(.spacer)", (r) => r.length)) > 0, "Changed only does not show the item whose details changed");
  assert((await pasteImport(page, line)).includes("1 item(s) already up to date"), "a repeat paste changed something");
});

test("item details: a German dump brings everything but the name", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "advanced");
  const meta = await page.evaluate(async () => {
    const manifest = await (await fetch("reference-data/manifest.json")).json();
    const ids = new Set(window.__proto.records().filter((r) => Number.isInteger(r.id) && r.source?.type !== "ignored").map((r) => r.id));
    for (const shard of manifest.datasets.meta.shards) {
      const rows = (await (await fetch(`reference-data/${shard.file}`)).text()).split("\n").filter(Boolean).map((l) => JSON.parse(l));
      const row = rows.find((r) => ids.has(r.id) && r.name && r.icon && r.icon !== "icon_missing" && !r.blueprint);
      if (row) return row;
    }
    return null;
  });
  const line = (icon) => JSON.stringify({ format: "furniture-discovery-v1", locale: "de", apiVersion: 101051, record: { id: meta.id },
    meta: { id: meta.id, name: "Deutscher Name", quality: meta.quality, cat: meta.cat, sub: meta.sub, theme: meta.theme,
      icon: `/esoui/art/icons/${icon}.dds` } });
  const same = await pasteImport(page, line(meta.icon));
  assert(same.includes("1 name(s) in another language left out") && same.includes("1 item(s) already up to date"),
    `a German dump of matching details changed something: "${same}"`);
  const moved = await pasteImport(page, line("housing_test_de001"));
  assert(moved.includes("1 item detail change"), `the new icon is not an item change: "${moved}"`);
  const report = await page.evaluate(() => document.querySelector("#adv-import-report")?.textContent || "");
  const lines = await diffLines(page);
  assertEq(JSON.stringify(lines.map((l) => [l.op, l.reference?.locale])), JSON.stringify([["item", "de"]]), "not one German item line");
  assert(!report.includes("Deutscher Name"), "the German name is reported as a change");
});

test("discovery: a new blueprint of a confirmed item becomes a recipe, and problems are named", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "advanced");
  // Any item whose only record is an event drop: the data may still change which items those are.
  const id = await page.evaluate(() => {
    const all = window.__proto.records();
    return all.find((r) => r.source?.type === "event_drop" && Number.isInteger(r.id)
      && all.filter((o) => o.id === r.id || o.blueprint === r.id).length === 1).id;
  });
  const dump = { format: "furniture-discovery-v1", locale: "en", apiVersion: 101051,
    record: { id, blueprint: 9900132 },
    meta: { id, name: "Dropped Chair", quality: 3, cat: 11, sub: 124, theme: 15, icon: "/esoui/art/icons/chair.dds" } };
  const status = await pasteImport(page, JSON.stringify(dump));
  assert(status.includes("1 new blueprint(s) of confirmed items as Crafting"), `blueprint was not made a recipe: ${status}`);
  const line = (await diffLines(page)).find((l) => l.blueprint === 9900132);
  assertEq(line.category, "recipe", "blueprint was filed as a rumour");
  assertEq(line.record.availability.version, "NONE", "the version was guessed");

  // Imported anyway, explained in the page and marked red; only sending is blocked.
  await pasteImport(page, JSON.stringify({ id, source: { type: "rumour" }, cost: [], availability: { version: "NONE" } }));
  const report = await page.$eval("#adv-import-report", (e) => e.textContent);
  assert(report.includes(`id ${id}`) && report.includes("already has a confirmed source (Event drop)"),
    `the clashing rumour was not explained in the page: ${report}`);
  const red = await page.$$eval("#table-body tr.dirty-error", (rows) => rows.map((r) => r.title));
  assert(red.some((t) => t.includes("already has a confirmed source")), `the clashing row is not red: ${red}`);

  await page.click("#btn-submit");
  await page.waitForSelector("#modal.open", { timeout: 10000 });
  const findings = await page.$eval("#modal-validation", (e) => e.textContent);
  assert(findings.startsWith("Fix these changes") && findings.includes(`(${id}), UNCONFIRMED: This item already has a confirmed source`),
    `the send screen did not name the blocking change: ${findings}`);
  await page.click("#modal-close");
});

// Selects the Batch-edit row for one record: a search by number can match several rows.
async function selectRecord(page, key, number) {
  await page.evaluate((n) => {
    const changed = document.querySelector("#filter-changed");
    if (changed.checked) changed.click();
    const box = document.querySelector("#search");
    box.value = String(n);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  }, number);
  await page.waitForFunction((n) => document.querySelector("#search").value === String(n)
    && document.querySelectorAll("#table-body tr:not(.spacer)").length > 0, { timeout: 5000 }, number);
  await new Promise((r) => setTimeout(r, 300));
  const rows = await page.$$("#table-body tr:not(.spacer) td:nth-child(3)");
  for (const row of rows) {
    await row.click();
    if (await page.evaluate((k) => window.__proto.editing()?._key === k, key)) return;
  }
  const seen = await page.$$eval("#table-body tr:not(.spacer)", (r) => r.map((x) => x.textContent.slice(0, 80)));
  throw new Error(`no Batch-edit row selects ${key}: ${JSON.stringify(seen)} editing=${await page.evaluate(() => window.__proto.editing()?._key)}`);
}

test("delete and pair: a struck-through deletion stops clashing, and a pair replaces the unconfirmed records", async (page) => {
  await withRumourFixture(page, async () => {
    await switchTab(page, "advanced");
    const { item, bp } = await page.evaluate((itemId, blueprint) => {
      const all = window.__proto.records();
      return { item: { key: all.find((r) => r.id === itemId)._key, id: itemId },
        bp: { key: all.find((r) => r.blueprint === blueprint)._key, blueprint } };
    }, FIXTURE_ITEM, FIXTURE_BLUEPRINT);

    // A confirmed record beside the rumour blocks sending until the rumour is deleted.
    await pasteImport(page, JSON.stringify({ id: item.id, source: { type: "writ_vendor", vendor: "ROLIS" },
      cost: [{ currency: "WRIT_VOUCHERS", amount: 125 }], availability: { version: "NONE" } }));
    assert(await page.$("#table-body tr.dirty-error"), "the confirmed record beside a rumour is not red");
    await selectRecord(page, item.key, item.id);
    await page.click("#detail .form-actions .btn-danger");
    await page.click("#detail-message .btn-danger");
    await page.waitForSelector("#table-body tr.deleted", { timeout: 5000 });
    const struck = await page.$eval("#table-body tr.deleted td:nth-child(3)", (td) => getComputedStyle(td).textDecorationLine);
    assertEq(struck, "line-through", "the deleted row is not struck through");
    assertEq(await page.$("#table-body tr.dirty-error"), null, "a deleted rumour still blocks the confirmed record");
    assert(await page.$eval("#detail", (d) => d.textContent.includes("Undo delete") && !d.querySelector("#adv-source-type")),
      "a deleted row still opens the edit form");

    // Undo restores the row; deleting it again leaves it deleted for the rest of the test.
    await page.evaluate(() => [...document.querySelectorAll("#detail button")].find((b) => b.textContent === "Undo delete").click());
    await page.waitForFunction(() => !document.querySelector("#table-body tr.deleted"), { timeout: 5000 });
    await page.click("#detail .form-actions .btn-danger");
    await page.click("#detail-message .btn-danger");
    await page.waitForSelector("#table-body tr.deleted", { timeout: 5000 });

    // Pair the blueprint-only rumour with the item: one Crafting record replaces it, with no note for the maintainer.
    await selectRecord(page, bp.key, bp.blueprint);
    await page.click("#detail .form-pair");
    await page.select("#adv-source-type", "recipe");
    await page.evaluate((id) => {
      const box = document.querySelector("#adv-id");
      box.value = String(id);
      box.dispatchEvent(new Event("input", { bubbles: true }));
      box.dispatchEvent(new Event("change", { bubbles: true }));
    }, item.id);
    await page.click("#detail .btn-primary");
    const lines = await diffLines(page);
    const pair = lines.find((l) => l.op === "add" && l.category === "recipe" && l.record.blueprint === bp.blueprint);
    assert(pair && pair.record.id === item.id && pair.record.notes === undefined, `pair line: ${JSON.stringify(pair)}`);
    assert(lines.some((l) => l.op === "delete" && l.category === "rumour" && l.blueprint === bp.blueprint),
      "the paired rumour was not deleted");

    await page.click("#btn-submit");
    await page.waitForSelector("#modal.open", { timeout: 10000 });
    const findings = await page.$eval("#modal-validation", (e) => e.textContent);
    assert(!findings.includes("Fix these changes"), `the send screen still blocks: ${findings}`);
    await page.click("#modal-close");
  });
});

test("folio: a master writ recipe pair moves into a listed folio or into a new one", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "advanced");
  const [one, two] = await page.evaluate(() => window.__proto.records()
    .filter((r) => r.source?.type === "writ_vendor" && !r.container && Number.isInteger(r.id) && Number.isInteger(r.blueprint))
    .slice(0, 2).map((r) => ({ key: r._key, id: r.id, blueprint: r.blueprint })));
  const folio = await page.evaluate(() => window.__proto.records().find((r) => r.container === "folio").id);
  const folioKey = await page.evaluate((id) => window.__proto.records().find((r) => r.id === id)._key, folio);
  await selectRecord(page, folioKey, folio);
  assertEq(await page.$("#detail .form-folio"), null, "a folio offers to move itself into a folio");

  const save = () => page.evaluate(() => [...document.querySelectorAll("#detail .form-actions .btn-primary")].pop().click());
  await selectRecord(page, one.key, one.id);
  await page.click("#detail .form-folio");
  await page.type("#folio-search", String(folio));
  await page.select("#folio-pick", String(folio));
  await save();
  await page.waitForFunction(() => document.querySelector("#detail-message")?.textContent.startsWith("Saved"), { timeout: 5000 });

  // The second move starts from Browse, where the action sits on the vendor record.
  const openInBrowse = async (id) => {
    await switchTab(page, "browse");
    await page.waitForSelector("#browse-search", { timeout: 10000 });
    await page.$$eval("#browse-facet-list .browse-facet-link", (bs) => bs.find((b) => /All items/.test(b.textContent))?.click());
    await page.evaluate((id) => {
      const b = document.querySelector("#browse-search");
      b.value = String(id);
      b.dispatchEvent(new Event("input", { bubbles: true }));
    }, id);
    await page.waitForFunction((id) => [...document.querySelectorAll("#browse-grid .browse-card")]
      .some((c) => c.textContent.includes(String(id))), { timeout: 10000 }, id);
    await page.$$eval("#browse-grid .browse-card", (cs, id) => cs.find((c) => c.textContent.includes(String(id))).click(), id);
    await page.waitForFunction(() => !document.querySelector("#browse-detail")?.hidden, { timeout: 10000 });
  };
  await openInBrowse(folio);
  assertEq(await page.$("#browse-detail .browse-folio"), null, "Browse offers to move a folio into a folio");
  await openInBrowse(two.id);
  await page.click("#browse-detail .browse-folio");
  await page.waitForSelector("#folio-pick", { timeout: 10000 });
  // A folio the containers vocabulary names without a record is offered with its id filled in.
  const named = await page.evaluate(() => {
    const ids = new Set(window.__proto.records().map((r) => r.id));
    return (window.__proto.enums.containers || []).find((c) => /_FOLIO$/.test(c.symbol) && !ids.has(c.item))?.item;
  });
  const fresh = named ?? 9900091;
  if (named) {
    // A search matching only a folio that is not listed yet still says there is something to pick.
    await page.type("#folio-search", String(named));
    assertEq(await page.$eval("#folio-pick option", (o) => o.textContent), "(pick a folio)", "the filter claims no match");
    await page.select("#folio-pick", `new:${named}`);
    assertEq(await page.$eval("#folio-new-id", (i) => i.value), String(named), "the vocabulary folio id is not filled in");
  } else {
    await page.select("#folio-pick", "new");
    await page.type("#folio-new-id", String(fresh));
  }
  await page.type("#folio-new-price", "700");
  await save();
  await page.waitForFunction(() => document.querySelector("#detail-message")?.textContent.startsWith("Saved"), { timeout: 5000 });

  const lines = await diffLines(page);
  for (const [it, part] of [[one, folio], [two, fresh]]) {
    const add = lines.find((l) => l.op === "add" && l.category === "container" && l.id === it.id);
    assert(add && add.record.blueprint === it.blueprint && add.record.source.part_of === part
      && add.record.source.vendor === undefined && add.record.cost.length === 0, `folio entry: ${JSON.stringify(add)}`);
    assert(lines.some((l) => l.op === "delete" && l.category === "writ_vendor" && l.id === it.id), "the vendor record stayed");
  }
  const made = lines.find((l) => l.op === "add" && l.id === fresh);
  assert(made && made.record.container === "folio" && made.record.cost[0].amount === 700, `new folio: ${JSON.stringify(made)}`);
  await page.click("#btn-submit");
  await page.waitForSelector("#modal.open", { timeout: 10000 });
  const findings = await page.$eval("#modal-validation", (e) => e.textContent);
  assert(!findings.includes("Fix these changes"), `the send screen blocks: ${findings}`);
  await page.click("#modal-close");
});

test("diff: an English item name set by a loaded diff shows in the Batch-edit table", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "advanced");
  const rec = await page.evaluate(() => {
    const r = window.__proto.records().find((x) => Number.isInteger(x.id) && x.source?.type === "writ_vendor");
    return { id: r.id, key: r._key };
  });
  const line = { v: 1, op: "name", kind: "items", id: rec.id, locale: "en", name: "Zz Loaded Name" };
  const status = await pasteImport(page, `[//]: # (diff-begin)\n${JSON.stringify(line)}\n[//]: # (diff-end)`);
  assert(/1 change/.test(status), `the diff did not load: ${status}`);
  await selectRecord(page, rec.key, rec.id);
  const shown = await page.$eval("#table-body tr.selected", (tr) => tr.textContent);
  assert(shown.includes("Zz Loaded Name"), `the table does not show the loaded name: ${shown}`);
});

test("dump import: a writ voucher price types a new item as a writ vendor, which cannot be sent until the trader is picked", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "advanced");
  const id = await page.evaluate(() => {
    const taken = new Set(window.__proto.records().flatMap((r) => [r.id, r.blueprint]));
    let n = 990101;
    while (taken.has(n)) n++;
    return n;
  });
  const line = JSON.stringify({ format: "furniture-discovery-v1", locale: "en", apiVersion: 101051, record: { id },
    meta: { id, name: "Test Writ Item", icon: "/esoui/art/icons/test.dds", quality: 3, cat: 5, sub: 6, theme: 0 },
    offer: { currency: "WRIT_VOUCHERS", amount: 800 } });
  const status = await pasteImport(page, line);
  assert(status.includes("1 typed from their price's currency"), `the typing is not reported: ${status}`);
  const rec = await page.evaluate((n) => window.__proto.records().find((r) => r.id === n), id);
  assertEq(JSON.stringify([rec?.source, rec?.cost]), JSON.stringify([{ type: "writ_vendor" }, [{ currency: "WRIT_VOUCHERS", amount: 800 }]]),
    "the record did not take the type and price");
  await page.click("#btn-submit");
  const blocked = await page.evaluate(() => document.querySelector("#modal-validation .v-error") !== null);
  assert(blocked, "a writ vendor record without its trader can be sent");
  await page.evaluate(() => document.querySelector("#modal")?.classList.remove("open"));
});

test("dump import: a trader line replaces the price of the record in its currency, and another currency adds a record", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "advanced");
  const { single, mixed, goldOnly } = await page.evaluate(() => {
    const trader = new Set(["vendor", "pvp_vendor", "writ_vendor", "luxury", "event_vendor", "crown_store"]);
    const byId = new Map();
    for (const r of window.__proto.records()) {
      if (!Number.isInteger(r.id)) continue;
      if (!byId.has(r.id)) byId.set(r.id, []);
      byId.get(r.id).push(r);
    }
    const sellersOf = (recs) => recs.filter((r) => trader.has(r.source?.type));
    const gold = (r) => r.cost?.length === 1 && r.cost[0].currency === "GOLD";
    const goldVendors = [...byId.values()].filter((recs) => recs.length === 1 && sellersOf(recs).length === 1 && gold(recs[0])
      && recs[0].source.type === "vendor" && recs[0].source.achievement != null);
    // Several trader records, one of them the only one priced in its currency.
    const many = [...byId.values()].find((recs) => sellersOf(recs).length > 1 && sellersOf(recs).some((r) => r.cost?.length === 1
      && sellersOf(recs).filter((o) => o.cost?.some((c) => c.currency === r.cost[0].currency)).length === 1));
    const target = sellersOf(many).find((r) => r.cost?.length === 1
      && sellersOf(many).filter((o) => o.cost?.some((c) => c.currency === r.cost[0].currency)).length === 1);
    const one = goldVendors[0][0];
    return { single: { id: one.id, amount: one.cost[0].amount, achievement: one.source.achievement },
      mixed: { id: many[0].id, currency: target.cost[0].currency, amount: target.cost[0].amount,
        others: JSON.stringify(sellersOf(many).filter((r) => r !== target).map((r) => r.cost)) },
      goldOnly: { id: goldVendors[1][0].id, cost: JSON.stringify(goldVendors[1][0].cost) } };
  });
  const line = (id, currency, amount) => JSON.stringify({ format: "furniture-discovery-v1", locale: "en", apiVersion: 101051, record: { id },
    meta: { id, name: `Item ${id}`, icon: "/esoui/art/icons/test.dds", quality: 2, cat: 5, sub: 6, theme: 0 },
    offer: { currency, amount } });
  const status = await pasteImport(page, [line(single.id, "GOLD", single.amount + 1), line(mixed.id, mixed.currency, mixed.amount + 1),
    line(goldOnly.id, "AP", 300)].join("\n"));
  assert(status.includes("2 price(s) or gate(s) replaced from the dump"), `the replacements are not reported: ${status}`);
  assert(status.includes("1 additional offer(s) added as new records (pick the trader)"), `the added offer is not reported: ${status}`);
  const after = await page.evaluate((s) => {
    const recs = window.__proto.records();
    const trader = new Set(["vendor", "pvp_vendor", "writ_vendor", "luxury", "event_vendor", "crown_store"]);
    const target = recs.find((r) => r.id === s.mixed.id && r.cost?.[0]?.currency === s.mixed.currency);
    return {
      one: recs.find((r) => r.id === s.single.id),
      target: target?.cost[0].amount,
      others: JSON.stringify(recs.filter((r) => r.id === s.mixed.id && trader.has(r.source?.type) && r !== target).map((r) => r.cost)),
      goldOnly: recs.filter((r) => r.id === s.goldOnly.id).map((r) => ({ source: r.source, cost: r.cost })),
    };
  }, { single, mixed, goldOnly });
  assertEq(after.one.cost[0].amount, single.amount + 1, "the single trader record kept its old price");
  assertEq(after.one.source.achievement, single.achievement, "a dump without a gate removed the record's gate");
  assertEq(after.target, mixed.amount + 1, "the record in the offer's currency kept its old price");
  assertEq(after.others, mixed.others, "a record in another currency was changed");
  assertEq(JSON.stringify(after.goldOnly.map((r) => r.cost)), JSON.stringify([JSON.parse(goldOnly.cost), [{ currency: "AP", amount: 300 }]]),
    "the gold record changed, or no Alliance Point record was added");
  assertEq(after.goldOnly[1]?.source?.type, "pvp_vendor",
    "an Alliance Point offer did not leave the gold record alone and add a Player vs Player trader record");
  const lines = await diffLines(page);
  assert(lines.some((l) => l.op === "update" && l.id === single.id && l.fields?.cost), "the replacement is not in the change list");
  assert(lines.some((l) => l.op === "add" && l.id === goldOnly.id), "the added offer is not in the change list");
  await page.click("#btn-submit");
  const blocked = await page.evaluate(() => document.querySelector("#modal-validation .v-error") !== null);
  assert(blocked, "an added trader record without its trader can be sent");
  await page.evaluate(() => document.querySelector("#modal")?.classList.remove("open"));
});

test("vocabulary: the zone name search fills the zone id and symbol, and names an existing entry", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "maintenance");
  await page.click("#maint-tab-vocab");
  await page.select("#maint-enum-kind", "locations");
  const name = "Alik'r Desert";   // zone 104 in the published names
  await page.waitForFunction((n) => [...document.querySelectorAll("#maint-enum-meta-zoneName-list option")]
    .some((o) => o.value === `${n} (104)`), { timeout: 10000 }, name);
  await page.evaluate((n) => {
    const input = document.querySelector("#maint-enum-meta-zoneName");
    input.value = `${n} (104)`;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, name);
  const got = await page.evaluate(() => ({
    name: document.querySelector("#maint-enum-meta-zoneName").value,
    zone: document.querySelector("#maint-enum-meta-zone").value,
    symbol: document.querySelector("#maint-enum-value").value,
    status: document.querySelector("#maint-enum-status").textContent,
  }));
  assertEq(got.name, name, "the pick kept its id suffix");
  assertEq(got.zone, "104", "the pick did not fill the zone id");
  assert(got.symbol.length > 0, "the pick did not suggest a symbol");
  assert(got.status.includes("already in the vocabulary as ALIKR"), `the existing entry was not named: ${got.status}`);
});

test("unsent changes survive a reload, and a kept diff that no longer fits is offered for review", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "advanced");
  const dump = { format: "furniture-discovery-v1", locale: "en", apiVersion: 101051, record: { id: 9900091 },
    meta: { id: 9900091, name: "Kept Chair", quality: 3, cat: 4, sub: 5, theme: 6, icon: "/esoui/art/icons/chair.dds" } };
  await pasteImport(page, JSON.stringify(dump));
  const before = await diffLines(page);
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  const note = await page.$eval("#pending-restore", (e) => e.textContent);
  assert(note.includes("Restored 1 change"), `nothing was restored: ${note}`);
  assertEq(JSON.stringify(await diffLines(page)), JSON.stringify(before), "the restored change differs");

  const stale = JSON.stringify({ v: 1, op: "delete", id: 1, category: "drop" });
  await page.evaluate((diff) => {
    window.__proto.forgetPending();
    localStorage.setItem("furcat-pending-v1", JSON.stringify({ savedAt: new Date().toISOString(), diff }));
  }, stale);
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  const note2 = await page.$eval("#pending-restore", (e) => e.textContent);
  assert(note2.includes("no longer fit the catalogue"), `the stale diff was not reported: ${note2}`);
  await switchTab(page, "advanced");
  const kept = await page.evaluate(() => [localStorage.getItem("furcat-pending-unrestored-v1"),
    document.querySelector("#adv-import-paste").value]);
  assertEq(JSON.parse(kept[0] || "{}").diff, stale, "the stale diff was not kept");
  assertEq(kept[1], stale, "the stale diff was not offered in the import box");
});

async function pasteImport(page, text) {
  await page.evaluate((t) => {
    const panel = document.querySelector("#adv-import");
    if (panel.hidden) document.querySelector("#btn-add-dump").click();
    document.querySelector("#adv-import-paste").value = t;
    document.querySelector("#adv-import-status").textContent = "";
  }, text);
  await page.click("#adv-import-run");
  await page.waitForFunction(
    () => (document.querySelector("#adv-import-status")?.textContent || "").length > 0,
    { timeout: 10000 },
  );
  return page.$eval("#adv-import-status", (e) => e.textContent);
}

test("discovery: unfinished furnishings are skipped while valid lines import", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "advanced");
  const unfinished = { format: "furniture-discovery-v1", locale: "en", apiVersion: 101052,
    record: { id: 225452 }, meta: { id: 225452, name: "Ambient Light", quality: 3, theme: 0,
      icon: "/esoui/art/icons/icon_missing.dds" } };
  const valid = { ...unfinished, record: { id: 9900092 },
    meta: { ...unfinished.meta, id: 9900092, name: "Finished Light", cat: 11, sub: 120 } };
  const invalid = { ...valid, record: { id: 9900093 }, meta: { ...valid.meta, id: 9900093, quality: -1 } };
  const status = await pasteImport(page, [unfinished, valid, invalid, unfinished].map(JSON.stringify).join("\n"));
  assert(status.includes("1 added"), status);
  const report = await page.$eval("#adv-import-report", (e) => e.textContent);
  assert(report.includes("not seem to be finalised") && report.includes("next game update: 225452"), report);
  assertEq(report.split("225452").length - 1, 1, "unfinished ids should not repeat");
  assert(report.includes("item 9900093") && report.includes("meta.quality"), report);
  const changes = await diffLines(page);
  assert(changes.some((line) => line.record?.id === 9900092), "valid item missing");
  assert(!changes.some((line) => [225452, 9900093].includes(line.record?.id)), "invalid item imported");
  await pasteImport(page, JSON.stringify(unfinished));
  assert((await page.$eval("#adv-import-report", (e) => e.textContent)).includes("225452"), "warning missing for entirely unfinished dump");
});

test("issue diff: a pasted issue body loads its changes for review, only into an empty change list", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "advanced");
  const lux = await page.evaluate(() => {
    const r = window.__proto.records().find((x) => x._category === "luxury" && x.id === 184200);
    return { source: r.source, availability: r.availability };
  });
  const nextDate = lux.availability.last_seen === "2026-09-18" ? "2026-09-11" : "2026-09-18";
  const diff = { v: 1, op: "update", id: 184200, category: "luxury", match: lux.source,
    fields: { availability: { ...lux.availability, last_seen: nextDate } } };
  const body = ["## Summary", "", "Seen {today}", "", "[//]: # (diff-begin)", "```",
    JSON.stringify(diff), "```", "[//]: # (diff-end)"].join("\n");

  const mixed = await pasteImport(page, JSON.stringify(diff) + "\n" +
    JSON.stringify({ id: 9900071, source: { type: "rumour" }, cost: [], availability: { version: "NONE" } }));
  assert(mixed.startsWith("Diff not imported"), `a mixed paste was not refused: "${mixed}"`);
  assertEq(await page.$eval("#pending-count", (e) => e.textContent), "Nothing to send yet.",
    "a refused paste changed the change list");

  const loaded = await pasteImport(page, body);
  assert(loaded.startsWith("Diff loaded: 1 change"), `the diff did not load: "${loaded}"`);
  const lines = await diffLines(page);
  assertEq(lines.length, 1, "the change list is not the issue's");
  assertEq(lines[0].fields.availability.last_seen, nextDate, "the edit was lost");

  const again = await pasteImport(page, body);
  assert(again.includes("send or discard"), `a second diff was merged into unsaved work: "${again}"`);
});

test("discovery: ignored items and recipes never enter the change buffer", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "advanced");
  const dump = { format: "furniture-discovery-v1", locale: "en", apiVersion: 101051,
    record: { id: 191611, blueprint: 9900092 },
    meta: { id: 191611, name: "Ignored station", quality: 3, cat: 4, sub: 5,
      theme: 6, icon: "/esoui/art/icons/chair.dds" } };
  const regular = { id: 191611, source: { type: "rumour" }, cost: [], availability: { version: "NONE" } };
  await page.evaluate((text) => {
    document.querySelector("#btn-add-dump").click();
    document.querySelector("#adv-import-paste").value = text;
  }, [JSON.stringify(dump), JSON.stringify(regular)].join("\n"));
  await page.click("#adv-import-run");
  const status = await page.$eval("#adv-import-status", (e) => e.textContent);
  assert(status.includes("0 added") && status.includes("2 ignored (skipped)"), status);
  assert(await page.$eval("#btn-submit", (e) => e.hidden && e.disabled), "ignored items reached the change buffer");
});

test("missing ids: a pasted list from Detect deleted is reviewed, and only confirming turns it into delete lines", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "advanced");
  // 116442 has two records, 191611 is ignored, 227445 is the blueprint of 117765 (not listed), 99999999 is not catalogued
  const status = await pasteImport(page, "furniture-missing-ids-v1\n116442\n191611\nfurniture-missing-ids-v1\n227445\n99999999\n116442\n");
  assert(status.includes("4 missing id(s) read, 3 record(s) would be deleted"), status);
  const review = await page.$$eval("#adv-import-report li", (items) => items.map((e) => e.textContent));
  assertEq(review.length, 4, review.join(" | "));
  assert(review[0].startsWith("116442 ") && review[0].includes("would be deleted - ") && review[0].includes("; "), review[0]);
  assert(review[1].startsWith("191611 Jewelry Station") && review[1].endsWith("would be removed from the ignored list"), review[1]);
  assert(review[2].startsWith("227445: blueprint of ") && review[2].includes("(#117765)") && review[2].includes("record kept"), review[2]);
  assertEq(review[3], "Not in the catalogue, skipped: 99999999", "an id the catalogue does not hold must be reported");
  assert(await page.$eval("#btn-submit", (e) => e.hidden && e.disabled), "the review alone must not change anything");
  await page.click("#adv-import-status .btn-danger");
  assert((await page.$eval("#adv-import-status", (e) => e.textContent)).startsWith("3 delete line(s) are in the change list"), "confirming did not report the delete lines");
  const lines = await diffLines(page);
  assertEq(lines.map((l) => `${l.op} ${l.id}`).sort().join(","), "delete 116442,delete 116442,delete 191611", "one delete line per record of a missing id");
  assertEq(lines.find((l) => l.id === 191611).category, "ignored", "an ignored id leaves ignored.jsonl");
  // a second paste finds nothing left to delete
  const again = await pasteImport(page, "furniture-missing-ids-v1\n116442\n");
  assertEq(again, "1 missing id(s) read, no record to delete.", "a deleted record must not be listed twice");
  // a list with anything but ids is refused whole
  const refused = await pasteImport(page, "furniture-missing-ids-v1\n116457\n{\"id\":1}\n");
  assert(refused.startsWith("Not read: the list of missing ids has 1 line(s)"), refused);
});

test("discovery: ignored catalogue entries are searchable and can be restored", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "browse");
  await page.waitForSelector("#browse-search");
  await page.$eval("#browse-search", (e) => {
    e.value = "191611";
    e.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.waitForFunction(() => document.querySelector(".browse-card")?.textContent.includes("191611"));
  const card = await page.$eval(".browse-card", (e) => e.textContent);
  assert(card.includes("Jewelry Station (Old Growth Brewer)"), card);
  await page.evaluate(() => document.querySelector(".browse-card").click());
  await page.waitForFunction(() => document.querySelector("#panel-browse")?.textContent.includes("does not track this item on purpose"));
  await page.evaluate(() => document.querySelector(".browse-batch-edit").click());
  await page.waitForSelector('#detail [name="source.type"]');
  await page.select('#detail [name="source.type"]', "rumour");
  await page.click('#detail .form-actions .btn-primary');
  const lines = await diffLines(page);
  assertEq(lines.length, 2, "restoring an ignored record must move it between files");
  assertEq(lines[0].category, "ignored", "removal must target ignored.jsonl");
  assertEq(lines[0].op, "delete", "old exclusion must be removed");
  assertEq(lines[1].record.source.type, "rumour", "restored source did not reach review");

});

test("ignored source: batch ignore and restore preserve notes and export source moves", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "advanced");
  await page.select("#filter-type", "rumour");
  await page.waitForSelector('#panel-advanced tbody .cell-tick input');
  const ids = await page.evaluate(() => {
    const boxes = [...document.querySelectorAll('#panel-advanced tbody .cell-tick input')].slice(0, 2);
    const ids = boxes.map((b) => Number(b.closest("tr").children[1].textContent));
    for (const id of ids) {
      const row = [...document.querySelectorAll("#panel-advanced tbody tr")].find((r) => Number(r.children[1]?.textContent) === id);
      row.querySelector(".cell-tick input").click();
    }
    return ids;
  });
  await page.waitForSelector("#multi-apply");
  await page.select('#detail [name="source.type"]', "ignored");
  await page.$eval('#detail [data-field="notes"]', (e) => {
    e.value = "Old item IDs; replaced by newer entries";
    e.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.click("#multi-apply");
  let lines = await diffLines(page);
  for (const id of ids) {
    const mine = lines.filter((l) => l.id === id);
    assertEq(mine.length, 2, `missing source move for ${id}`);
    assertEq(mine[0].category, "rumour", "old source file is wrong");
    assertEq(mine[1].category, "ignored", "new source file is wrong");
    assertEq(mine[1].record.notes, "Old item IDs; replaced by newer entries", "batch note lost");
    assertEq(JSON.stringify(mine[1].record.source), JSON.stringify({type:"ignored"}), "acquisition details survived ignoring");
  }
  await page.select('#detail [name="source.type"]', "rumour");
  await page.click("#multi-apply");
  lines = await diffLines(page);
  for (const id of ids) {
    const mine = lines.filter((l) => l.id === id);
    assertEq(mine.length, 1, "restoring the original source should collapse the move");
    assertEq(mine[0].op, "update", "only the data note should remain changed");
    assertEq(mine[0].category, "rumour", "re-edit lost original category");
    assertEq(mine[0].fields.notes, "Old item IDs; replaced by newer entries", "restoring lost the note");
  }
});

test("batch import leaves a field the pasted line omits, and reports a line that is no record", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "advanced");
  await page.evaluate(() => { if (document.querySelector("#adv-import").hidden) document.querySelector("#btn-add-dump").click(); });
  const full = (await fs.readFile(path.join(ROOT, "data/housing.jsonl"), "utf8")).split("\n").map((l) => l && JSON.parse(l)).find((r) => r?.notes);
  const { notes, ...withoutNotes } = full;
  await page.$eval("#adv-import-paste", (e, text) => { e.value = text; }, [JSON.stringify(withoutNotes), "null"].join("\n"));
  await page.click("#adv-import-run");
  const status = await page.$eval("#adv-import-status", (e) => e.textContent);
  assert(status.includes("1 error"), `the null line was not reported: ${status}`);
  // with nothing to send, the Send button is not offered
  assert(await page.$eval("#btn-submit", (b) => b.disabled || !b.checkVisibility()),
    `re-pasting a record without its notes (${notes.slice(0, 20)}...) queued a change`);
});

test("dump import: button, display order and unlimited manual submissions", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "advanced");
  const order = await page.$$eval("#filter-type option", (els) => els.map((e) => e.value));
  assertEq(order.slice(-2).join(","), "rumour,ignored", "fallback sources are not last");
  assertEq(await page.$eval("#adv-import", (e) => e.hidden), true, "paste panel starts open");
  await page.click("#btn-add-dump");
  assertEq(await page.$eval("#btn-add-dump", (e) => e.getAttribute("aria-expanded")), "true", "button did not open paste");
  assertEq(await page.$(".adv-import-format"), null, "JSONL spoiler remains");
  const records = Array.from({length: 120}, (_, i) => ({id: 9900500 + i,
    source: {type: "rumour"}, cost: [], availability: {version: "NONE"}}));
  await page.$eval("#adv-import-paste", (e, text) => { e.value = text; }, records.map(JSON.stringify).join("\n"));
  await page.click("#adv-import-run");
  assert((await page.$eval("#adv-import-status", (e) => e.textContent)).includes("120 added"), "large import was limited");
  const lines = await diffLines(page);
  assertEq(lines.length, 120, "large submission lost records");
  await page.click("#btn-submit");
  const panel = () => page.evaluate(() => ({
    validation: document.querySelector("#modal-validation").textContent,
    href: document.querySelector("#modal-open-issue").getAttribute("href"),
    send: document.querySelector("#modal-open-issue").textContent,
    shown: !document.querySelector("#modal-oversize").hidden,
    steps: [...document.querySelectorAll("#modal-oversize li")].map((li) => li.textContent.replace(/\s+/g, " ").trim()),
    blank: document.querySelector("#modal-oversize-open").getAttribute("href"),
    focused: document.activeElement?.id,
  }));
  let review = await panel();
  assert(!review.validation.includes("cannot be sent"), review.validation);
  assertEq(review.href, null, "large submission still links an oversized URL");
  assertEq(review.send, "Send using GitHub", "the send button changed its name");
  assertEq(review.shown, false, "the two-step guide shows before Send is clicked");
  await page.click("#modal-open-issue");
  review = await panel();
  assertEq(review.shown, true, "clicking Send on a large submission explains nothing");
  assert(/^1?\s*Copy to clipboard/.test(review.steps[0]) && /Open blank issue.*paste/i.test(review.steps[1]),
    `the steps do not read copy, then open and paste: ${JSON.stringify(review.steps)}`);
  assertEq(review.focused, "modal-oversize-copy", "step 1 is not focused");
  const blank = new URL(review.blank);
  assertEq(blank.origin + blank.pathname, "https://github.com/wookiefriseur/LFC/issues/new", "the blank issue goes elsewhere");
  assertEq(blank.searchParams.get("labels"), "db-edit", "the blank issue lost its label");
  assert(blank.searchParams.get("title")?.startsWith("DB update"), "the blank issue lost its title");
  assertEq(blank.searchParams.get("body"), null, "the blank issue carries a body again");
  await page.click("#modal-close");
});

test("Batch edit: a field's error sentence spans the whole row, not the label column", async (page) => {
  await switchTab(page, "advanced");
  await page.waitForSelector("#panel-advanced tbody tr:not(.spacer)", { timeout: 10000 });
  await page.click("#panel-advanced tbody tr:not(.spacer) td:nth-child(3)");
  await page.waitForSelector('#panel-advanced [name="source.type"]', { timeout: 10000 });
  await page.select('#panel-advanced [name="source.type"]', "container");
  await page.waitForSelector("#panel-advanced .field-findings .field-error", { timeout: 10000 });
  const r = await page.$eval("#panel-advanced .field-findings .field-error", (p) => {
    const row = p.closest(".form-row").getBoundingClientRect();
    return { error: p.getBoundingClientRect().width, row: row.width, text: p.textContent };
  });
  assert(r.error > r.row * 0.9, `the error is ${Math.round(r.error)}px in a ${Math.round(r.row)}px row: ${r.text}`);
});

test("Batch edit: ticked Luxury records take one last-seen date, and a mixed date left empty changes nothing", async (page) => {
  await page.evaluate(() => window.__proto.forgetPending());
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "advanced");
  await page.select("#filter-type", "luxury");
  await page.waitForSelector('#panel-advanced tbody .cell-tick input');
  // Two rows whose dates differ, so the panel starts on "(mixed)".
  const ids = await page.evaluate(() => {
    const seen = (id) => window.__proto.records().find((r) => r.id === id && r.source?.type === "luxury")?.availability?.last_seen ?? null;
    const rows = [...document.querySelectorAll("#panel-advanced tbody tr")].filter((r) => r.querySelector(".cell-tick input"));
    const first = rows[0];
    const other = rows.find((r) => seen(Number(r.children[1].textContent)) !== seen(Number(first.children[1].textContent)));
    const picked = [first, other].filter(Boolean).map((r) => Number(r.children[1].textContent));
    // A tick re-renders the table, so each row is looked up again.
    for (const id of picked) {
      const row = [...document.querySelectorAll("#panel-advanced tbody tr")].find((r) => Number(r.children[1]?.textContent) === id);
      row.querySelector(".cell-tick input").click();
    }
    return picked;
  });
  assertEq(ids.length, 2, "no two Luxury rows with different last-seen dates");
  await page.waitForSelector("#multi-apply");
  const date = '#detail [data-field="availability.last_seen"]';
  await page.waitForSelector(date, { timeout: 5000 });
  assertEq(await page.$eval(date, (e) => e.value), "", "a mixed date shows a value");
  const message = async () => page.$eval("#multi-message", (e) => e.textContent);
  await page.$eval("#multi-apply", (b) => b.click());
  assert(!/saved to the change list/.test(await message()), `an untouched mixed date wrote a change: ${await message()}`);

  await page.$eval(date, (e) => { e.value = "2026-10-09"; e.dispatchEvent(new Event("input", { bubbles: true })); });
  await page.$eval("#multi-apply", (b) => b.click());
  const lines = (await diffLines(page)).filter((l) => ids.includes(l.id));
  assertEq(lines.length, 2, "both ticked records should carry the date");
  for (const l of lines) {
    assertEq(l.op, "update", `id ${l.id} exports ${l.op}`);
    assertEq(l.fields?.availability?.last_seen, "2026-10-09", `id ${l.id} did not take the date: ${JSON.stringify(l)}`);
  }
});

test("Batch edit: justice drop subtypes sit in their own group and keep the record's value", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "advanced");
  // One search hit, so selecting it does not re-render the rows under the click
  const rec = await page.evaluate(() => {
    const all = window.__proto.records();
    return all.find((r) => r.source?.type === "drop" && r.source.subtype === "safebox"
      && all.filter((o) => String(o.id ?? "").includes(String(r.id)) || String(o.blueprint ?? "").includes(String(r.id))).length === 1);
  });
  assert(rec, "no safebox drop record");
  await selectRecord(page, rec._key, rec.id);
  const sel = '#detail select[name="source.subtype"]';
  // The detail panel re-renders once after selection, so wait for the select that stays
  await page.waitForFunction((q) => document.querySelector(q)?.value === "safebox", { timeout: 5000 }, sel);
  const r = await page.$eval(sel, (s) => ({
    value: s.value,
    justice: [...s.querySelectorAll('optgroup[label="Justice"] option')].map((o) => o.value).sort(),
    loose: [...s.children].filter((c) => c.tagName === "OPTION").map((o) => o.value),
  }));
  assertEq(r.value, "safebox", "the stored subtype is not selected");
  assertEq(r.justice.join(","), "cabinet,pickpocket,safebox,steal,wardrobe", "justice group");
  assert(r.loose.includes("chest") && !r.loose.includes("steal"), `ungrouped options: ${r.loose}`);
});

test("Batch edit: a pack list shows its labels, keeps a second pack, and an edit writes a list", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "advanced");
  const rec = await page.evaluate(() => window.__proto.records()
    .find((r) => Array.isArray(r.source?.packs) && r.source.packs.length === 2));
  assert(rec, "no record with two packs");
  await selectRecord(page, rec._key, rec.id);
  const picks = '#detail .pack-list .pack-row select';
  await page.waitForSelector(picks, { timeout: 5000 });
  const shown = await page.$$eval(picks, (s) => s.map((x) => ({ value: x.value, text: x.selectedOptions[0].textContent })));
  assertEq(shown.map((x) => x.value).join(","), rec.source.packs.join(","), "the packs are not both shown");
  assert(shown.every((x) => !/not in the list/.test(x.text)), `a listed pack reads as unknown: ${JSON.stringify(shown)}`);
  // Remove the second pack: the record keeps a one-element list, not a bare symbol.
  await page.$$eval('#detail .pack-list .pack-row .clear-link', (b) => b[1].click());
  const after = await page.evaluate(() => window.__proto.editing()?.source?.packs);
  assertEq(JSON.stringify(after), JSON.stringify([rec.source.packs[0]]), "removing a pack did not leave a list");
});

test("names symbols and edit controls stay within their cells", async (page) => {
  try {
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForBoot(page);
    await switchTab(page, "names");
    const target = await page.evaluate(() => Object.entries(window.__proto.enums)
      .flatMap(([kind, list]) => Array.isArray(list) ? list.filter(e => e && typeof e === "object" && typeof e.name === "string" && typeof e.symbol === "string")
        .map(e => ({ kind, symbol: e.symbol })) : []).sort((a, b) => b.symbol.length - a.symbol.length)[0]);
    await page.$eval(`#names-lists [data-list="vocab:${target.kind}"]`, e => e.click());
    await page.$eval("#names-search", (e, symbol) => { e.value = symbol; e.dispatchEvent(new Event("input")); }, target.symbol);
    await page.waitForFunction(symbol => document.querySelector("#names-table tbody tr .names-id")?.textContent === symbol, {}, target.symbol);
    const measurements = [];
    for (const width of [1440, 390]) {
      await page.setViewport({ width, height: 900 });
      await page.$eval("#names-table tbody tr", e => e.scrollIntoView({ block: "center" }));
      await page.hover("#names-table .names-edit-button");
      if (process.env.NAMES_EVIDENCE) await page.screenshot({ path: `${process.env.NAMES_EVIDENCE}-${width}.png` });
      measurements.push(await page.$eval("#names-table tbody tr", row => {
        const symbol = row.querySelector(".names-id"), edit = row.querySelector(".names-edit-button");
        const cell = symbol.getBoundingClientRect(), box = edit.getBoundingClientRect();
        const range = document.createRange(); range.selectNodeContents(symbol);
        const parts = [...range.getClientRects()];
        return { width: innerWidth, symbol: symbol.textContent,
          visible: parts.every(r => r.left >= cell.left - 1 && r.right <= cell.right + 1 && r.bottom <= cell.bottom + 1),
          overlaps: parts.some(r => r.left < box.right && r.right > box.left && r.top < box.bottom && r.bottom > box.top) };
      }));
    }
    for (const m of measurements) {
      assert(m.visible, `symbol clipped at ${m.width}px: ${m.symbol}`);
      assert(!m.overlaps, `name control covers symbol at ${m.width}px`);
    }
    await page.focus("#names-table .names-edit-button");
    await page.keyboard.press("Space");
    await page.waitForSelector("#names-table input.names-edit");
    await page.keyboard.press("Escape");
    assert(await page.$eval("#names-table .names-edit-button", b => b === document.activeElement), "keyboard cancellation lost focus");
  } finally {
    await page.setViewport({ width: 1440, height: 900 });
    await page.evaluate(() => window.__proto.forgetPending());
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForBoot(page);
  }
});

test("names categories collapse at mobile widths and reopen on desktop", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await page.setViewport({ width: 390, height: 844 });
  await switchTab(page, "names");
  assert(!await page.$eval("#names-filters", (e) => e.open), "mobile categories initially cover the list");
  await page.focus("#names-filters summary");
  await page.keyboard.press("Enter");
  assert(await page.$eval("#names-filters", (e) => e.open), "mobile categories do not open from keyboard");
  await page.setViewport({ width: 1440, height: 900 });
  await page.waitForFunction(() => document.querySelector("#names-filters").open);
  assertEq(await page.$eval("#names-filters summary", (e) => e.tabIndex), -1, "desktop categories leave a disabled toggle in tab order");
});

test("names: vocabulary labels can be edited, restored after reload, cancelled and reverted", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "names");
  await page.waitForFunction(() => /^\d+ entries$/.test(document.querySelector("#names-count")?.textContent || ""));
  await page.click('#names-lists [data-list="vocab:events"]');
  const cell = '#names-table tbody tr:last-child td:nth-child(2)';
  const original = await page.$eval(cell, (e) => e.textContent);
  const symbol = await page.$eval('#names-table tbody tr:last-child td:first-child', (e) => e.textContent);
  await page.focus(`${cell} .names-edit-button`);
  await page.keyboard.press("Enter");
  // Always differs from the published label, whatever the data says today
  const renamed = `${original} (renamed)`;
  await page.$eval(`${cell} input`, (e, name) => { e.value = name; }, renamed);
  await page.keyboard.press("Enter");
  assertEq(await page.$eval(cell, (e) => e.textContent), renamed, "edited event label");
  assert(await page.$eval(`${cell} .names-edit-button`, (b) => document.activeElement === b), "keyboard edit did not restore focus");
  assert(await page.$eval('#names-lists [data-list="vocab:events"]', (b) => b.classList.contains("is-pending")), "changed category is not highlighted");
  let lines = await diffLines(page);
  assert(lines.some((l) => l.op === "enum-name" && l.enum === "events" && l.value === symbol && l.name === renamed), "missing event diff");
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "names");
  await page.waitForFunction(() => /^\d+ entries$/.test(document.querySelector("#names-count")?.textContent || ""));
  await page.click('#names-lists [data-list="vocab:events"]');
  assertEq(await page.$eval(cell, (e) => e.textContent), renamed, "restored event label");
  await page.click(cell);
  await page.$eval(`${cell} input`, (e) => { e.value = "Cancelled"; });
  await page.keyboard.press("Escape");
  assertEq(await page.$eval(cell, (e) => e.textContent), renamed, "cancelled edit");
  await page.click("#names-table tr.is-pending .names-revert");
  assertEq(await page.$eval(cell, (e) => e.textContent), original, "reverted label");
  assert(!await page.$eval('#names-lists [data-list="vocab:events"]', (b) => b.classList.contains("is-pending")), "reverted category is still highlighted");
  assertEq(await page.$$eval("#names-table tr.is-pending", (rs) => rs.length), 0, "reverted event is still pending");
  assert(await page.$eval("#btn-submit", (e) => e.disabled), "reverted change is still submit-able");
});

test("names: a library string is translated, checked for its placeholders, and reverted", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "names");
  await page.select("#names-locale", "de");
  await page.waitForSelector('#names-lists [data-list="strings:library"]', { timeout: 10000 });
  // the tab is redrawn as the German files arrive, so a click must not hold a node across that
  await page.$eval('#names-lists [data-list="strings:library"]', (e) => e.click());
  const row = (id) => `#names-table td.names-editable[data-name-id="${id}"]`;
  // untranslated strings come first, and say what the English text is
  assertEq(await page.$eval("#names-table tbody tr td:nth-child(2)", (e) => e.textContent), "Translate", "the list does not start with what is untranslated");
  const edit = async (id, text) => {
    await page.waitForSelector(`${row(id)} .names-edit-button`, { timeout: 10000 });
    await page.$eval(`${row(id)} .names-edit-button`, (e) => e.click());
    await page.$eval(`${row(id)} input`, (e, t) => { e.value = t; e.dispatchEvent(new Event("input")); }, text);
  };
  await edit("SI_FURC_RANK", "Stufe");
  assertEq(await page.$eval(`${row("SI_FURC_RANK")} input`, (e) => e.getAttribute("aria-invalid")), "true", "a translation without its placeholder is accepted");
  await page.keyboard.press("Escape");
  await edit("SI_FURC_RANK", "Stufe <<1>>");
  await page.keyboard.press("Enter");
  assertEq(await page.$eval(row("SI_FURC_RANK"), (e) => e.textContent), "Stufe <<1>>", "the edited translation");
  const lines = await diffLines(page);
  assert(lines.some((l) => l.op === "string" && l.locale === "de" && l.id === "SI_FURC_RANK" && l.text === "Stufe <<1>>"), "missing translation line");
  assert(await page.$eval('#names-lists [data-list="strings:library"]', (b) => b.classList.contains("is-pending")), "the list is not marked as changed");
  await page.click("#names-table tr.is-pending .names-revert");
  assertEq(await page.$eval(row("SI_FURC_RANK"), (e) => e.textContent), "Rang <<1>>", "the reverted translation");
  assert(await page.$eval("#btn-submit", (e) => e.disabled), "the reverted translation is still submit-able");
  // English is the master: listed, not edited here
  await page.select("#names-locale", "en");
  await page.waitForFunction(() => document.querySelectorAll("#names-table td.names-editable").length === 0, { timeout: 5000 })
    .catch(() => { throw new Error("the English strings are editable"); });
});

test("language: tab names and source kinds follow the interface translation, and an interface text is translated in Names", async (page) => {
  try {
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForBoot(page);
    await page.select("#language-select", "de");
    await page.waitForFunction(() => document.querySelector("#tab-lists")?.textContent === "Listen", { timeout: 10000 })
      .catch(() => { throw new Error("the tab names are not German"); });
    assertEq(await page.$eval("#tab-browse", (b) => b.textContent.trim()), "Katalog", "the Catalogue tab is translated");
    // no tab or subtab shows a bare text id
    const bare = await page.$$eval(".tab, .subtab", (els) => els.map((e) => e.textContent).filter((text) => /\btab\./.test(text)));
    assertEq(bare.join("; "), "", "tabs without a text in the master file");
    // the footer is part of the page file itself
    assertEq(await page.$eval("#pending-count", (e) => e.textContent), "Noch nichts zu senden.", "the footer count");
    assertEq(await page.$eval("#language-select", (e) => e.getAttribute("aria-label")), "Sprache", "the language label");
    assertEq(await page.$eval('#theme-select option[value="dark"]', (e) => e.textContent), "Dunkel", "a theme choice");
    assertEq(await page.$eval('#theme-select option[value="light"]', (e) => e.textContent), "Light", "an untranslated theme choice");
    // Lists is the landing page: fixed markup, drawn text, and markup inside a translated sentence
    await switchTab(page, "lists");
    assertEq(await page.$eval("#lists-new button", (e) => e.textContent), "Anlegen", "the Create button");
    assertEq(await page.$eval("#lists-index .lists-index-all span", (e) => e.textContent), "Alle Listen", "the All lists row");
    assertEq(await page.$eval("#lists-help p:last-child", (e) => `${e.textContent} | ${e.querySelector("code")?.textContent}`),
      "Es lassen sich auch nur IDs importieren (115647,118303); sie landen in der gerade gewählten Liste. | 115647,118303", "the help line keeps its example");
    // Luxury: a heading from the source kinds, and a sentence that keeps two pieces of markup in their German places
    await switchTab(page, "luxury");
    assertEq(await page.$eval("#panel-luxury .lux-title", (e) => e.textContent), "Luxusausstatter", "the Luxury heading");
    assertEq(await page.$eval("#panel-luxury .lux-step h3", (e) => e.textContent), "Wann?", "the first step");
    assertEq(await page.$eval("#panel-luxury .lux-help-list p", (e) => [...e.children].map((c) => `${c.tagName}:${c.textContent}`).join(" ")),
      "CODE:/furcdev EM:Add all from trader", "the help sentence keeps its command and button");
    assert((await page.$eval("#panel-luxury .lux-help-list p", (e) => e.textContent)).startsWith("Öffne im Spiel"), "the help sentence is not German");
    // Crown: both subtabs, and a field label and tooltip taken from the record fields
    await switchTab(page, "crown-store");
    assertEq(await page.$eval("#panel-crown-store .cstore-head h2", (e) => e.textContent), "Preise im Kronen-Shop", "the Prices heading");
    assertEq(await page.$eval("#cstore-session-count", (e) => e.textContent), "0 Gegenstände", "the session count");
    await page.click("#subtab-crown-store-crate-seasons");
    await page.waitForSelector("#crate-new-open", { timeout: 10000 });
    assertEq(await page.$eval("#crate-new-open", (e) => e.textContent), "Neue Kiste", "the New crate button");
    assertEq(await page.$eval("#crate-new-symbol", (e) => e.textContent), "Recorded as -", "an untranslated drawn text");
    // Batch edit: a button, a column head taken from the record fields, and the counted row line
    await switchTab(page, "advanced");
    assertEq(await page.$eval("#btn-add", (e) => e.textContent), "+ Neu", "the Add button");
    assertEq(await page.$eval("#panel-advanced thead th:nth-child(6)", (e) => e.textContent), "Preis", "the price column");
    await page.waitForFunction(() => /^[\d.,]+ Einträge - /.test(document.querySelector("#row-count")?.textContent || ""), { timeout: 10000 })
      .catch(() => { throw new Error("the Batch edit row count is not German"); });
    // a page's own text: fixed markup, drawn text and a filled hole, and back to English without a reload
    await switchTab(page, "browse");
    await page.waitForFunction(() => /Gegenstände/.test(document.querySelector("#browse-count")?.textContent || ""), { timeout: 10000 })
      .catch(() => { throw new Error("the Browse item count is not German"); });
    assertEq(await page.$eval("#browse-filters summary", (e) => e.textContent), "Quellenfilter", "the filter heading");
    assertEq(await page.$eval("#browse-search", (e) => e.placeholder), "Suche nach ID oder Name…", "the search placeholder");
    assertEq(await page.$eval("#browse-facet-list .bf-label", (e) => e.textContent), "Alle Gegenstände", "the first source filter");
    assertEq(await page.$eval('#browse-category option[value=""]', (e) => e.textContent), "Alle Kategorien", "the category choice");
    await page.select("#language-select", "en");
    await page.waitForFunction(() => document.querySelector("#browse-filters summary")?.textContent === "Source filter", { timeout: 10000 })
      .catch(() => { throw new Error("Browse did not return to English"); });
    assertEq(await page.$eval("#browse-facet-list .bf-label", (e) => e.textContent), "All items", "the first source filter in English");
    assert(/^[\d,.]+ items - showing 1–\d+$/.test(await page.$eval("#browse-count", (e) => e.textContent)), "the English item count");
    await page.select("#language-select", "de");
    await page.waitForFunction(() => document.querySelector("#browse-filters summary")?.textContent === "Quellenfilter", { timeout: 10000 });
    await switchTab(page, "names");
    await page.select("#names-locale", "fr");
    await page.waitForSelector('#names-lists [data-list="strings:interface"]', { timeout: 10000 });
    // the sidebar is redrawn as the French files arrive, so the click must not hold a node across that
    await page.$eval('#names-lists [data-list="strings:interface"]', (e) => e.click());
    // the list is longer than what the table draws at once, so the text is searched for by its id
    await page.$eval("#names-search", (e) => { e.value = "field.cost"; e.dispatchEvent(new Event("input", { bubbles: true })); });
    const cell = '#names-table td.names-editable[data-name-id="field.cost"]';
    // the search is applied a moment after typing, and redraws the table when it is
    await page.waitForFunction(() => document.querySelectorAll("#names-table tbody tr").length < 20, { timeout: 10000 });
    await page.waitForSelector(`${cell} .names-edit-button`, { timeout: 10000 });
    await page.$eval(`${cell} .names-edit-button`, (e) => e.click());
    await page.$eval(`${cell} input`, (e) => { e.value = "Prix"; });
    await page.keyboard.press("Enter");
    assertEq(await page.$eval(cell, (e) => e.textContent), "Prix", "the edited interface text");
    const lines = await diffLines(page);
    assert(lines.some((l) => l.op === "text" && l.locale === "fr" && l.id === "field.cost" && l.text === "Prix"), "missing interface text line");
    await page.click("#names-table tr.is-pending .names-revert");
    assert(await page.$eval("#btn-submit", (e) => e.disabled), "the reverted interface text is still submit-able");
  } finally {
    await page.evaluate(() => localStorage.removeItem("furcat-prefs-v1"));
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForBoot(page);
  }
});

test("names: the tab lists the game names, a pasted dump becomes name lines, and Browse shows house names", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "names");
  await page.waitForFunction(() => /^\d+ entries$/.test(document.querySelector("#names-count")?.textContent || ""),
    { timeout: 15000 });
  const houses = await page.$eval("#names-count", (e) => e.textContent);
  assertAtLeast(Number.parseInt(houses, 10), 100, "house names");
  const published = await page.$eval("#names-table tbody tr td:nth-child(2)", (td) => td.textContent);
  const firstId = await page.$eval("#names-table tbody tr td:nth-child(1)", (td) => td.textContent);
  await page.click("#names-table tbody tr td:nth-child(2)");
  await page.$eval("#names-table input.names-edit", (e) => { e.value += " corrected"; });
  await page.keyboard.press("Enter");
  assert(await page.$eval('#names-lists [data-list="game:houses"]', (b) => b.classList.contains("is-pending")), "changed game category is not highlighted");
  await page.click("#names-table tr.is-pending .names-revert");
  assertEq(await page.$eval("#names-table tbody tr td:nth-child(2)", (td) => td.textContent), published, "game name Revert did not restore published name");
  assert(!await page.$eval('#names-lists [data-list="game:houses"]', (b) => b.classList.contains("is-pending")), "reverted game category is still highlighted");

  await page.click('#names-lists [data-list="game:zones"]');
  await page.type("#names-search", "Glenumbra");
  await page.waitForFunction(() => / of \d+ entries$/.test(document.querySelector("#names-count").textContent),
    { timeout: 5000 });
  assert(await page.$$eval("#names-table tbody tr", (rs) => rs.some((r) => r.textContent.includes("Glenumbra"))),
    "zone search finds no Glenumbra");

  await page.click("#names-search-clear");
  await page.click('#names-lists [data-list="vocab:vendors"]');
  await page.waitForFunction(() => /^\d+ entries$/.test(document.querySelector("#names-count").textContent), { timeout: 5000 });
  assertAtLeast(await page.$$eval("#names-table tbody tr", (rs) => rs.length), 1, "the vendors vocabulary is empty");

  await page.click("#names-import-toggle");
  const applyShown = () => page.$eval("#names-import-apply", (b) => b.checkVisibility());
  assertEq(await applyShown(), false, "the apply button shows before anything was read");
  await page.$eval("#names-import-paste", (e, text) => { e.value = text; },
    `-- houses, en\nhouses = {\n  [${firstId}] = "${published.replace(/"/g, '\\"')}",\n}`);
  await page.click("#names-import-read");
  await page.waitForFunction(() => document.querySelector("#names-import-report").textContent.includes("unchanged"),
    { timeout: 10000 });
  assertEq(await applyShown(), false, "the apply button shows for 0 changes");
  const dump = `-- houses, en, API 101051, 2 names\nhouses = {\n  [${firstId}] = "Renamed \\"House\\"",\n  [999999] = "Test House",\n}`;
  await page.$eval("#names-import-paste", (e, text) => { e.value = text; }, dump);
  await page.click("#names-import-read");
  await page.waitForFunction(() => !document.querySelector("#names-import-apply").hidden, { timeout: 10000 });
  const report = await page.$eval("#names-import-report", (e) => e.textContent);
  assert(report.includes("1 new, 1 changed"), `report: ${report}`);
  await page.click("#names-import-apply");

  const lines = await diffLines(page);
  const names = lines.filter((l) => l.op === "name");
  assertEq(names.length, 2, "name lines");
  const renamed = names.find((l) => l.id === Number(firstId));
  assertEq(renamed?.name, 'Renamed "House"', "the escaped quote");
  assertEq(renamed?.kind, "houses", "the name kind");
  assertEq(renamed?.locale, "en", "the name locale");

  await page.click('#names-lists [data-list="game:houses"]');
  await page.$eval("#names-search", (e) => { e.value = ""; e.dispatchEvent(new Event("input")); });
  await page.waitForFunction(() => document.querySelector("#names-table tbody tr.is-pending"), { timeout: 5000 });
  const pendingText = await page.$eval("#names-table tbody tr.is-pending", (r) => r.textContent);
  assert(pendingText.includes(`was: ${published}`), `pending row: ${pendingText}`);

  // Inline correction and a new id, both through the add/edit controls.
  const second = await page.$eval("#names-table tbody tr:nth-child(2) td:nth-child(1)", (td) => td.textContent);
  await page.click("#names-table tbody tr:nth-child(2) td:nth-child(2)");
  await page.waitForSelector("#names-table input.names-edit", { timeout: 5000 });
  await page.$eval("#names-table input.names-edit", (i) => { i.value = "Edited inline"; });
  await page.keyboard.press("Enter");
  await page.type("#names-add-id", "888888");
  await page.type("#names-add-name", "Added by hand");
  await page.click("#names-add-run");
  const more = (await diffLines(page)).filter((l) => l.op === "name");
  assertEq(more.length, 4, "name lines after the inline edit and the add");
  assertEq(more.find((l) => l.id === Number(second))?.name, "Edited inline", "the inline edit");
  assertEq(more.find((l) => l.id === 888888)?.name, "Added by hand", "the added name");

  // Browse names the house an item comes with, and uses the pending name.
  const itemId = await page.evaluate((id) => window.__proto.records()
    .find((r) => Array.isArray(r.source?.houses) && r.source.houses.includes(id))?.id ?? null, Number(firstId));
  if (itemId) {
    await switchTab(page, "browse");
    await page.$eval("#browse-search", (e, v) => { e.value = v; e.dispatchEvent(new Event("input")); }, String(itemId));
    await page.waitForFunction(() => document.querySelectorAll("#panel-browse .browse-card").length >= 1, { timeout: 10000 });
    await page.click("#panel-browse .browse-card");
    await page.waitForSelector("#browse-detail:not([hidden])", { timeout: 10000 });
    await page.waitForFunction((id) => document.querySelector("#browse-detail").textContent.includes(`Renamed "House" (${id})`),
      { timeout: 10000 }, firstId);
  }
});

test("language: German names show and are found in Browse, and a list copies out as German names", async (page) => {
  const manifestURL = "/reference-data/manifest.json";
  const namesURL = "/reference-data/names.de.json";
  const manifest = JSON.parse(await fs.readFile(path.join(ROOT, "reference-data", "manifest.json"), "utf8"));
  manifest.datasets.names.translations = { ...manifest.datasets.names.translations, de: { file: "names.de.json" } };
  overrides.set(manifestURL, JSON.stringify(manifest));
  // the game's own no-break space, which a typed search must still match
  overrides.set(namesURL, JSON.stringify({
    items: { 94097: "kaiserliches Testbett,\u00a0Koje" }, houses: {}, quests: {}, achievements: {}, zones: {},
    fallback: { items: {}, houses: {}, quests: {}, achievements: {}, zones: {} },
  }));
  const isGerman = () => page.waitForFunction(() => document.documentElement.dataset.nameLanguage === "de", { timeout: 10000 });
  const englishName = JSON.parse(await fs.readFile(path.join(ROOT, "data", "names.en.json"), "utf8"))["94097"];
  try {
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForBoot(page);
    await switchTab(page, "browse");
    await page.select("#language-select", "de");
    await isGerman();
    await page.click("#browse-search", { clickCount: 3 });
    await page.type("#browse-search", "testbett, koje");
    await page.waitForFunction(() => document.querySelectorAll("#panel-browse .browse-card").length === 1, { timeout: 5000 })
      .catch(() => { throw new Error("the German search does not narrow Browse to the one item"); });
    assertEq(await page.$eval("#panel-browse .browse-card-name", (e) => e.textContent.trim()), "Kaiserliches Testbett, Koje");
    await page.click("#panel-browse .browse-card .lists-fave");
    await switchTab(page, "lists");
    await page.select("#lists-format", "names");
    assertEq(await page.$eval("#lists-text", (el) => el.value), "Favorites\nKaiserliches Testbett, Koje", "the names export");
    await page.select("#lists-format", "ids");
    assert((await page.$eval("#lists-text", (el) => el.value)).includes("94097"), "the game export lost the id");
    // a change shows in German on the page, and in English in the issue the maintainers read
    await switchTab(page, "advanced");
    const imported = await pasteImport(page, JSON.stringify({ v: 1, op: "update", id: 94097, category: "crown_store",
      fields: { cost: [{ currency: "CROWNS", amount: 96 }] } }));
    await page.click("#btn-submit");
    await page.waitForSelector("#modal-changelist .chg-item", { timeout: 10000 }).catch(() => { throw new Error(`no change row after: ${imported}`); });
    assert((await page.$eval("#modal-changelist .chg-item", (e) => e.textContent)).startsWith("Kaiserliches Testbett, Koje"), "the page names the item in German");
    assertEq(await page.$eval("#modal-changelist .chg-what", (e) => e.textContent), "Preis", "the page names the field in German");
    const issue = await page.$eval("#modal-diff", (e) => e.value);
    assert(issue.includes(`| ${englishName} (94097) |`) && issue.includes("| Price | 95 Crowns | 96 Crowns |"), `the issue is not English: ${issue.slice(0, 400)}`);
    assert(!issue.includes("Testbett") && !issue.includes("Preis"), "the issue carries German text");
    await page.click("#modal-close");
    await switchTab(page, "names");
    await page.waitForFunction(() => document.querySelector("#names-locale")?.value === "de", { timeout: 5000 })
      .catch(() => { throw new Error("the Names tab does not open in the chosen language"); });
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForBoot(page);
    await isGerman();
    assertEq(await page.$eval("#language-select", (el) => el.value), "de", "the language was not remembered");
  } finally {
    overrides.delete(manifestURL);
    overrides.delete(namesURL);
    await page.evaluate(() => { localStorage.removeItem("furcat-prefs-v1"); document.querySelector("#panel-browse .browse-card .lists-fave.is-on")?.click(); window.__proto.forgetPending(); });
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForBoot(page);
  }
});

test("language: vocabulary labels, zone names and string-id notes follow the language, English where it has none", async (page) => {
  const detailOf = async (id) => {
    await page.$eval("#browse-search", (e) => { e.value = ""; });
    await page.type("#browse-search", String(id));
    await page.waitForFunction((n) => { const cards = document.querySelectorAll("#panel-browse .browse-card"); return cards.length === 1 && cards[0].textContent.includes(`#${n}`); }, { timeout: 5000 }, id);
    await page.click("#panel-browse .browse-card");
    await page.waitForFunction((n) => document.querySelector("#browse-detail:not([hidden]) .browse-detail-links")?.textContent.includes(String(n)), { timeout: 5000 }, id);
    return page.$eval("#browse-detail", (d) => d.textContent);
  };
  try {
    await switchTab(page, "browse");
    await page.select("#language-select", "de");
    await page.waitForFunction(() => document.documentElement.dataset.nameLanguage === "de", { timeout: 10000 });
    assert((await detailOf(116506)).includes("Luxusausstatter"), "the vendor is not named in German");
    const vault = await detailOf(194419);
    assert(vault.includes("Die Halle der Schriftmeister"), "the zone is not named in German");
    assert(vault.includes("vault chests") && !vault.includes("SI_FURC_"), "a note without a German text does not show the English one");
    await page.select("#language-select", "en");
    await page.waitForFunction(() => document.documentElement.dataset.nameLanguage === "en", { timeout: 10000 });
    assert((await detailOf(116506)).includes("Luxury Furnisher"), "the vendor is not named in English again");
  } finally {
    await page.evaluate(() => localStorage.removeItem("furcat-prefs-v1"));
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForBoot(page);
  }
});

test("browse: the game's category, subcategory and style narrow the grid, and only groups with items are offered", async (page) => {
  const count = () => page.$eval("#browse-count", (e) => Number(e.textContent.replace(/,/g, "").match(/\d+/)[0]));
  const pick = async (selector, label) => {
    const value = await page.$eval(selector, (el, want) => [...el.options].find((o) => o.textContent.replace(/^[\s└]+/, "") === want)?.value, label);
    assert(value, `${selector} offers no "${label}"`);
    const before = await page.$eval("#browse-count", (e) => e.textContent);
    await page.select(selector, value);
    await page.waitForFunction((b) => document.querySelector("#browse-count").textContent !== b, { timeout: 5000 }, before);
  };
  try {
    await switchTab(page, "browse");
    await page.waitForFunction(() => document.querySelector("#browse-category")?.options.length > 1, { timeout: 20000 });
    const all = await count();
    const groups = await page.$$eval("#browse-category option.browse-category-head", (os) => os.map((o) => o.textContent));
    assert(groups.includes("Suite") && groups.includes("Lighting"), `categories offered: ${groups}`);
    assert(!groups.includes("Mounts") && !groups.includes("Horses"), "a category without furnishings is offered");
    await pick("#browse-category", "Suite");
    const suite = await count();
    assert(suite > 0 && suite < all, `Suite holds ${suite} of ${all}`);
    await pick("#browse-category", "Bedding");
    const bedding = await count();
    assert(bedding > 0 && bedding < suite, `Bedding holds ${bedding} of Suite's ${suite}`);
    await pick("#browse-style", "High Elf");
    const elven = await count();
    assert(elven > 0 && elven < bedding, `High Elf bedding: ${elven} of ${bedding}`);
    assert(!await page.$$eval("#browse-style option", (os) => os.some((o) => o.textContent === "All Themes")), "the game's catch-all is offered as a style");
  } finally {
    await page.select("#browse-category", "");
    await page.select("#browse-style", "");
  }
});

test("browse: a crafting skill filter appears once the reference data says which skill makes what", async (page) => {
  const manifestURL = "/reference-data/manifest.json";
  const manifest = JSON.parse(await fs.readFile(path.join(ROOT, "reference-data", "manifest.json"), "utf8"));
  try {
    delete manifest.datasets.crafts;
    overrides.set(manifestURL, JSON.stringify(manifest));
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForBoot(page);
    await switchTab(page, "browse");
    await page.waitForFunction(() => document.querySelector("#browse-category")?.options.length > 1, { timeout: 20000 });
    assert(await page.$eval("#browse-skill", (el) => el.hidden), "the skill filter shows without data");

    manifest.datasets.crafts = { file: "crafts.json" };
    overrides.set(manifestURL, JSON.stringify(manifest));
    overrides.set("/reference-data/crafts.json", JSON.stringify({ 114327: 6, 114328: 6, 130326: 2 }));
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForBoot(page);
    await switchTab(page, "browse");
    await page.waitForFunction(() => document.querySelector("#browse-skill")?.options.length === 3, { timeout: 20000 });
    assertEq(await page.$eval("#browse-skill", (el) => el.hidden), false, "the skill filter stays hidden");
    await page.select("#browse-skill", "6");
    await page.waitForFunction(() => document.querySelectorAll("#panel-browse .browse-card").length === 2, { timeout: 5000 })
      .catch(() => { throw new Error("skill 6 does not narrow Browse to its two furnishings"); });
  } finally {
    overrides.delete(manifestURL);
    overrides.delete("/reference-data/crafts.json");
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForBoot(page);
  }
});

test("theme: follows the system, a choice overrides it and survives a reload", async (page) => {
  const bodyBg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const brightness = async () => (await bodyBg()).match(/\d+/g).slice(0, 3).reduce((a, b) => a + Number(b), 0);
  try {
    await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
    assert(await brightness() < 150, `system dark is not followed: ${await bodyBg()}`);
    await page.select("#theme-select", "light");
    assert(await brightness() > 600, `light does not override a dark system: ${await bodyBg()}`);
    await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
    await page.select("#theme-select", "dark");
    assert(await brightness() < 150, `dark does not override a light system: ${await bodyBg()}`);
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForBoot(page);
    assert(await brightness() < 150, "the chosen theme did not survive a reload");
    assertEq(await page.$eval("#theme-select", (el) => el.value), "dark", "the select forgot the choice");
    await page.select("#theme-select", "system");
    assert(await brightness() > 600, "System does not return to the system setting");
    assertEq(await page.evaluate(() => document.documentElement.hasAttribute("data-theme")), false);
  } finally {
    await page.emulateMediaFeatures([]);
    await page.evaluate(() => localStorage.removeItem("furcat-prefs-v1"));
  }
});

test("names: another game language has its own names, and an id it has none for shows the English one as such", async (page) => {
  const manifestURL = "/reference-data/manifest.json";
  const namesURL = "/reference-data/names.de.json";
  const manifest = JSON.parse(await fs.readFile(path.join(ROOT, "reference-data", "manifest.json"), "utf8"));
  manifest.datasets.names.translations = { ...manifest.datasets.names.translations, de: { file: "names.de.json" } };
  overrides.set(manifestURL, JSON.stringify(manifest));
  overrides.set(namesURL, JSON.stringify({
    items: { 94097: "Kaiserliches Bett, Koje" }, houses: {}, quests: {}, achievements: {}, zones: { 3: "Glenumbra" },
    fallback: { items: { 94098: "Imperial Carpet, Arkay" }, zones: { 19: "Stormhaven" } },
  }));
  try {
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForBoot(page);
    await switchTab(page, "names");
    await page.waitForSelector('#names-lists [data-list="game:items"]', { timeout: 10000 });
    await page.select("#names-locale", "de");
    await page.waitForSelector('#names-lists [data-list="game:items"]', { timeout: 10000 });
    await page.click('#names-lists [data-list="game:items"]');
    const rowOf = (id) => page.$$eval("#names-table tbody tr", (rs, want) =>
      rs.find((r) => r.querySelector(".names-id").textContent === want)?.textContent ?? null, String(id));
    assert((await rowOf(94097)).includes("Kaiserliches Bett, Koje"), "the German item name is missing");
    assert((await rowOf(94098)).includes("English: Imperial Carpet, Arkay"), `fallback row: ${await rowOf(94098)}`);
    await page.click('#names-lists [data-list="game:zones"]');
    // the same text as the English name, but read from a German client: a name, not a fallback
    assert(!(await rowOf(3)).includes("English:"), `translated row: ${await rowOf(3)}`);
    assert((await rowOf(19)).includes("English: Stormhaven"), "the zone fallback is missing");

    if (!await page.$eval("#names-import", (s) => !s.hidden)) await page.click("#names-import-toggle");
    await page.select("#names-locale", "en");
    await page.$eval("#names-import-paste", (e, text) => { e.value = text; },
      '-- items, de, API 101048, 2 names\nitems = {\n  [94097] = "Kaiserliches Bett, Koje",\n  [94098] = "Imperial Carpet, Arkay",\n}');
    await page.click("#names-import-read");
    await page.waitForFunction(() => !document.querySelector("#names-import-apply").hidden, { timeout: 10000 });
    assertEq(await page.$eval("#names-locale", (s) => s.value), "de", "the tab did not follow the dump's language");
    const report = await page.$eval("#names-import-report", (e) => e.textContent);
    assert(report.includes("1 new, 0 changed, 1 unchanged"), `report: ${report}`);
    await page.click("#names-import-apply");
    const german = (await diffLines(page)).filter((l) => l.op === "name" && l.locale === "de");
    assertEq(german.length, 1, "German name lines");
    assertEq(german[0].kind, "items", "the name kind");
    assertEq(german[0].name, "Imperial Carpet, Arkay", "a name equal to the English one is still a name");
  } finally {
    overrides.delete(manifestURL);
    overrides.delete(namesURL);
  }
});

test("submit split: each part has its own copy, preview and numbered issue link", async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBoot(page);
  await switchTab(page, "advanced");
  await page.click("#btn-add-dump");
  const records = Array.from({ length: 200 }, (_, i) => ({ id: 9900500 + i,
    source: { type: "rumour" }, cost: [], availability: { version: "NONE" }, notes: "x".repeat(700) }));
  await page.$eval("#adv-import-paste", (e, text) => { e.value = text; }, records.map(JSON.stringify).join("\n"));
  await page.click("#adv-import-run");
  await page.click("#btn-submit");
  const parts = await page.$$eval("#modal-parts section", (els) => els.map((el) => ({
    body: el.querySelector("textarea").value,
    href: el.querySelector("a").href,
  })));
  assert(parts.length > 1, "large contribution was not split");
  assert(await page.$eval("#modal-single-actions", (e) => e.hidden), "whole-body actions remain visible");
  assert(await page.$eval("#modal-technical", (e) => e.hidden), "oversized raw body remains visible");
  assertEq(await page.$eval("#modal-diff", (e) => e.value), "", "stale whole-body payload remains");
  const exported = parts.flatMap((p) => fencedDiff(p.body).split("\n").map(JSON.parse));
  assertEq(exported.length, records.length, "split lost or duplicated changes");
  assertEq(new Set(exported.map((r) => r.id)).size, records.length, "split repeated IDs");
  await page.evaluate(() => {
    window.__copied = null;
    Object.defineProperty(navigator, "clipboard", { configurable: true,
      value: { writeText: (text) => { window.__copied = text; return Promise.resolve(); } } });
  });
  for (const [i, part] of parts.entries()) {
    assert(part.body.length <= 60000, "part exceeds the body budget");
    const url = new URL(part.href);
    assertEq(url.searchParams.get("labels"), "db-edit", "part lost the issue label");
    assertEq(url.searchParams.get("body"), null, "part uses an oversized prefilled URL");
    assert(url.searchParams.get("title").includes(`Part ${i + 1} of ${parts.length}`), "part title is not numbered");
    assert(part.body.includes("finish each issue in order (first part 1, then 2"), "part lost the processing instructions");
    const button = `#modal-parts section:nth-of-type(${i + 1}) button`;
    await page.click(button);
    assertEq(await page.evaluate(() => window.__copied), part.body, "clipboard does not match this part's raw preview");
    assertEq(await page.$eval(button, (e) => e.textContent), `Part ${i + 1} copied`, "copy has no per-part feedback");
  }
  await page.evaluate(() => { navigator.clipboard.writeText = () => Promise.reject(new Error("denied")); });
  await page.click("#modal-parts section button");
  assert((await page.$eval("#modal-parts section button", (e) => e.textContent)).includes("Copy failed"), "clipboard failure is hidden");
  await page.click("#modal-close");
  await page.click("#btn-submit");
  const reopened = await page.$$eval("#modal-parts textarea", (els) => els.map((e) => e.value));
  assertEq(JSON.stringify(reopened), JSON.stringify(parts.map((p) => p.body)), "copying cleared or changed the contribution");
  await page.click("#modal-close");
});

// Last, because it reloads the page: earlier tests share what the page holds in memory.
test("router: every page opens from its fragment, switching writes it, reload keeps it, Back returns, and unknown parts are ignored", async (page) => {
  const loadAt = async (hash) => {
    await page.evaluate((h) => { history.replaceState(null, "", location.pathname + h); }, hash);
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForBoot(page);
  };
  const shown = async (id) => {
    // Maintenance takes long on its first show.
    if (id) await page.waitForSelector(`#panel-${id}:not([hidden])`, { timeout: 60000 });
    return page.$eval(".panel:not([hidden])", (p) => p.id.replace(/^panel-/, ""));
  };
  const hash = () => page.evaluate(() => location.hash);
  try {
    for (const id of ["lists", "browse", "luxury", "crown-store", "advanced", "maintenance", "names", "about"]) {
      await loadAt(`#${id}`);
      assertEq(await shown(id), id, `the page for #${id}`);
    }
    await loadAt("#LISTS");
    assertEq(await shown("lists"), "lists", "#LISTS, compared without case");

    await switchTab(page, "browse");
    assertEq(await hash(), "#browse", "a tab click writes the fragment");
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForBoot(page);
    assertEq(await shown("browse"), "browse", "reload keeps the page");
    await switchTab(page, "names");
    await page.evaluate(() => history.back());
    assertEq(await shown("browse"), "browse", "Back returns to the page before");
    await page.evaluate(() => history.forward());
    assertEq(await shown("names"), "names", "Forward goes to it again");
    await page.evaluate(() => { location.hash = "#luxury"; });
    assertEq(await shown("luxury"), "luxury", "a fragment changed in place");
    await page.evaluate(async () => (await import("./masks.js")).switchMask("browse"));
    assertEq(await hash(), "#browse", "a switch made by the app writes the fragment");

    await loadAt("#browse~itm~223344");
    assertEq(await shown("browse"), "browse", "a pair this version does not know is ignored");
    assertEq(await hash(), "#browse~itm~223344", "and left in the address");

    await loadAt("#maintenance~tab~sources");
    assertEq(await shown("maintenance"), "maintenance", "the Maintenance page");
    await page.waitForSelector("#maint-sources:not([hidden])", { timeout: 60000 });
    await page.click("#maint-tab-vocab");
    assertEq(await hash(), "#maintenance~tab~vocab", "a Maintenance section click writes the fragment");
    await page.evaluate(() => history.back());
    await page.waitForSelector("#maint-sources:not([hidden])");
    await loadAt("#crown-store~TAB~crate-seasons");
    await page.waitForSelector("#subpanel-crown-store-crate-seasons:not([hidden])");
    await page.click("#subtab-crown-store-add-prices");
    assertEq(await hash(), "#crown-store~tab~add-prices", "a subtab click writes the fragment");
    await loadAt("#maintenance~tab~nonsense");
    assertEq(await shown("maintenance"), "maintenance", "an unknown tab value still opens the page");

    await page.evaluate(() => localStorage.removeItem("furcat-last-tab"));
    await loadAt("#nonsense~x~1");
    assertEq(await shown("lists"), "lists", "an unknown page opens the start page");
    assertEq(await hash(), "#nonsense~x~1", "and is not rewritten");
  } finally {
    await loadAt("");
  }
});

async function main() {
  const { server, port } = await serve(ROOT);
  const browser = await puppeteer.launch({
    executablePath: CHROMIUM,
    headless: !HEADFUL,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1400, height: 950 });

  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    // The browser logs a refused GitHub request; the app handles that itself.
    if (m.location().url?.startsWith("https://api.github.com/")) return;
    if (m.type() === "error") pageErrors.push(`console.error: ${m.text()}`);
  });
  await page.setRequestInterception(true);
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.hostname === "127.0.0.1" || u.hostname === "localhost") {
      // A test can hold the icon map back to see the page before it arrives.
      if (refDataGate && u.pathname.includes("/reference-data/")) {
        refDataGate.then(() => r.continue().catch(() => {}));
        return;
      }
      if (rumourFixture && u.pathname.endsWith("/data/rumour.jsonl")) {
        fs.readFile(path.join(ROOT, "data/rumour.jsonl"), "utf8")
          .then((text) => r.respond({ status: 200, contentType: MIME[".jsonl"], body: text + rumourFixture }))
          .catch(() => {});
        return;
      }
      r.continue().catch(() => {});
      return;
    }
    if (r.resourceType() === "image") {
      externalImages.push(r.url());
      r.respond({ status: 200, contentType: "image/png", body: STUB_PNG })
        .catch(() => {});
      return;
    }
    if (u.hostname === "api.github.com" && u.pathname.endsWith("/commits")) {
      commitRequests++;
      if (commitStatus !== 200) {
        r.respond({ status: commitStatus, contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" }, body: "{}" }).catch(() => {});
        return;
      }
      r.respond({ status: 200, contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" },
        body: JSON.stringify([{ sha: "0123abcdef", html_url: "https://github.com/wookiefriseur/LFC/commit/0123abcdef",
          commit: { committer: { date: "2026-10-19T01:56:12Z" } } }]) }).catch(() => {});
      return;
    }
    r.abort().catch(() => {});
  });

  let failed = 0;
  let ran = 0;
  try {
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
    await waitForBoot(page);

    for (const t of tests) {
      if (FILTER && !t.name.includes(FILTER)) continue;
      ran++;
      const before = pageErrors.length;
      try {
        await page.evaluate(() => window.__proto?.forgetPending());
        await t.fn(page);
        const fresh = pageErrors.slice(before);
        if (fresh.length) throw new Error(`page errors during test:\n    ${fresh.join("\n    ")}`);
        console.log(`  ok   ${t.name}`);
      } catch (e) {
        failed++;
        console.log(`  FAIL ${t.name}\n       ${String(e.message).split("\n").join("\n       ")}`);
      }
    }
  } catch (e) {
    failed++;
    console.log(`  FAIL <boot>\n       ${e.message}`);
    if (pageErrors.length) console.log(`       ${pageErrors.join("\n       ")}`);
  } finally {
    await browser.close();
    server.close();
  }

  console.log(`\n${ran - failed}/${ran} passed`);
  process.exit(failed ? 1 : 0);
}

main();
