import "./responsive-tables.js";

// Every mask shares one dirty buffer (state.buffer) and one Review & Submit flow (quick-edit modal is a reduced view of the same write path)

import { bindThemeSelect, bindLanguageSelect, bindTradeSettings, language } from "./prefs.js";
import {
  loadAll, newKey, categoriesFrom, NameStore, isPlaceholderName,
  versionsDesc, versionLabel, latestVersion,
  labelOf, entryOf, noteLabel, crateLabel, recordsForItem, placementsText,
  isUnknownId, setNoteNames, setZoneNameLookup, setStrings, mirror,
} from "./data.js";
import { saveNoteDefinition, renderForm, partitionFields, SITE_ONLY_FIELDS, MIXED } from "./form.js";
import {
  DirtyBuffer, buildIssueBody, buildIssueParts, buildIssueURL, suggestTitle, PART_ORDER_NOTE, serialiseDiff,
  MAX_ISSUE_URL_LENGTH, ISSUE_REPO,
} from "./diff.js";
import {
  validateRecord, validateBuffer, findDuplicateRecord, messageFor, rumourClash, withoutDeleted,
  SOURCE_ENUM_FIELD,
} from "./validate.js";
import {
  labelFor, sourceTypeLabel, orderedSourceTypes, valueLabel, subtypeVocab, NOT_IN_GAME_DATA,
  ID_NOT_RECORDED, loadInterfaceTranslation, setInterfaceTranslation, t, tn, translateTree, alsoInEnglish,
} from "./lexicon.js";
import {
  parseLuxuryPaste, computeLuxuryPlan, luxuryIndex, mostRecentFriday, snapToFriday,
  LUX_ACTION_LABEL, LUX_ACTION_TEXT,
  LUX_ACTION, priceEffect, successPanelText,
} from "./luxury.js";
import {
  itemLinkAnchor, itemIconImg, setIconPathLookup, setIconPendingLookup, refreshLoadingIcons, costNode, setItemNameLookup,
} from "./external-links.js";
import { registerMask, mountMasks, switchMask, activeMaskId, relabelMasks } from "./masks.js";
import { zanilPortrait } from "./zanil.js";
import { crownCrateMask } from "./crown-crate.js";
import { browseMask } from "./browse.js";
import { crownStoreMask } from "./crown-store.js";
import { listsMask } from "./lists.js";
import { setCraftableLookup } from "./knowledge.js";
import { maintenanceMask } from "./maintenance.js";
import { readDiff, planDiff, applySteps, applyItemDetails } from "./diff-import.js";
import { clearIconCache } from "./icon-cache.js";
import { renderAbout } from "./about.js";
import { buildTaxonomy } from "./taxonomy.js";
import { parseDiscovery, parseMissingIds, discoveryKnown, discoveryAsRecipe, offerPlan, offerTypes, offerTypeSets, recordFromOffer, itemDetailsChanges } from "./discovery.js";
import { isIgnoredItem } from "./ignored-items.js";
import { PRESETS, presetById, applyPreset } from "./presets.js";
import { ReferenceData } from "./reference-data.js";
import { namesMask } from "./names.js";

const state = {
  enums: null,
  manifest: null,
  categories: [],
  names: null,
  records: [],
  index: new Map(),     // _key -> record, ids are not unique
  filtered: [],
  selectedKey: null,
  editing: null,        // working copy of the selected record, mutated in place by the form
  // Ticked rows are what a batch edit acts on, the selected row is what the side form edits, and both are wanted at once.
  ticked: new Set(),    // _keys
  multiDraft: null,     // the batch panel's record-shaped draft
  multiBase: null,      // that draft as it opened; only paths moved off it are written
  multiMixed: null,     // the paths the ticked records disagree on
  buffer: new DirtyBuffer(),
  search: "",
  sourceType: "",
  version: "",
  changedOnly: false,
  selectedOnly: false,  // "Selected only": the ticked rows
  tickAnchor: null,     // _key a Shift-click ranges from
  luxPlan: null,
  luxMode: "paste",     // "paste" | "manual"
  luxManualRows: [],    // [{id, name, price, query}]
  cratePlan: null,
  crateShowIcons: false,
};

// Optional reference-data overlay (icon map + item list), loaded lazily after first paint; the app works fully without it.
const referenceData = new ReferenceData();

// Kept so the header search box and Maintenance's leaf chips can drive it through browse.focus().
let browse = null;

// quick-edit.js and changelist.js are imported dynamically: a static import of a missing file takes the whole module graph down, and every other screen works without them.
const optionalModules = new Map();   // path -> Promise<module|null>
function importOptional(path) {
  if (!optionalModules.has(path)) {
    optionalModules.set(path, import(path).catch((e) => {
      console.warn(`optional module ${path} not loaded: ${e.message}`);
      return null;
    }));
  }
  return optionalModules.get(path);
}

let quickEditInstance = null;   // a factory-style module's single instance
async function openQuickEdit(recordKey) {
  if (state.buffer.isDeleted(recordKey)) { switchToBatchEdit(recordKey); return; }
  const mod = await importOptional("./quick-edit.js");
  if (!mod) return;
  if (typeof mod.openQuickEdit === "function") {
    mod.openQuickEdit(recordKey, maskDeps());
    return;
  }
  if (typeof mod.quickEditModal === "function") {
    if (!quickEditInstance) quickEditInstance = mod.quickEditModal(maskDeps());
    quickEditInstance.open(recordKey);
  }
}

const mobileRows = matchMedia("(max-width: 900px)");
let ROW_H = mobileRows.matches ? 304 : 36;
mobileRows.addEventListener("change", () => {
  const scroller = document.querySelector("#scroller");
  const index = scroller ? Math.floor(scroller.scrollTop / ROW_H) : 0;
  ROW_H = mobileRows.matches ? 304 : 36;
  if (scroller) scroller.scrollTop = index * ROW_H;
  renderTable();
});
const OVERSCAN = 8;     // extra rows above/below the viewport

const $ = (sel) => document.querySelector(sel);

// Game names in text for the maintainers are English too
alsoInEnglish(() => {
  const names = state.names, translated = names?.translated, chosen = referenceData.language;
  if (names) names.translated = null;
  referenceData.language = "en";
  return () => {
    if (names) names.translated = translated;
    referenceData.language = chosen;
  };
});

async function init() {
  translateTree(document.body);   // English until the chosen language has loaded
  bindThemeSelect($("#theme-select"));
  try {
    const { enums, records, names, errors, manifest } = await loadAll();
    state.enums = enums;
    state.manifest = manifest;
    state.categories = categoriesFrom(manifest);
    state.names = new NameStore(names);
    setNoteNames(state.names, id => referenceData.gameName("skills", id));
    state.records = records;
    // Trade links need to know whether a name exists in the chosen language, which NameStore.get hides behind its English fallback.
    setItemNameLookup((id) => ({ local: state.names.translated?.get(Number(id)) || "", english: state.names.english(id) }));
    state.names.pendingName = (id) => state.buffer?.entries.get(`name:${referenceData.namesLocale}:items:${id}`)?.name;
    // The Names tab reads and edits the English item names like any other table
    referenceData.setItemNames(new Map(Object.entries(names)
      .filter(([id, name]) => name && name !== `Item ${id}`).map(([id, name]) => [Number(id), name])));
    state.index = new Map(records.map((r) => [r._key, r]));
    if (errors && errors.length) {
      console.warn(`${errors.length} JSONL parse error(s):`, errors);
    }
    applyFilters();
    bindSubmit();

    // Read on every call, so a record changed while the page is open counts at once.
    setCraftableLookup((id) => state.records.some((r) => Number.isInteger(r.blueprint) && (r.id ?? r.blueprint) === id));
    // Registration order is tab order.
    registerMask(listsMask(maskDeps()));
    browse = browseMask(maskDeps());
    registerMask(browse);
    registerMask({ id: "luxury", render: renderLuxuryPanel });
    registerMask({
      id: "crown-store",
      subtabs: [
        crownStoreMask(maskDeps()),   // default subtab
        crownCrateMask(maskDeps()),
      ],
    });
    registerMask({ id: "advanced",
                   render: renderAdvancedPanel, onShow: () => renderTable() });
    registerMask(maintenanceMask(maskDeps()));
    registerMask(namesMask(maskDeps()));
    // Not in KNOWN_TABS, so it is never remembered as the landing tab.
    registerMask({ id: "about", render: renderAbout });
    mountMasks({
      tabBar:    $("#tab-bar"),
      panelHost: $("#panel-host"),
      defaultId: lastTab(),
    });
    bindTabMemory();
    renderFooter();
    bindHomeLink();
    showSiteUpdated();
    state.buffer.onChange = () => {
      findingsCache = null;
      schedulePendingSave();
    };
    addEventListener("pagehide", savePending);
    await restorePending();
    installTestHook();
    bindLanguageSelect($("#language-select"), applyLanguage);
    bindTradeSettings($("#settings"), $("#settings-open"), () => { renderDetail(); switchMask(activeMaskId(), true); });
    applyLanguage(language());
    // A name pasted out of the game can carry no-break spaces; every search box takes them as plain spaces.
    document.addEventListener("input", (e) => {
      const box = e.target;
      if (box instanceof HTMLInputElement && box.value.includes("\u00a0")) box.value = box.value.replace(/\u00a0/g, " ");
    }, true);

    // Warm the optional modules so the first "Fix this" / "Send it" does not wait on a network round trip.
    importOptional("./quick-edit.js");
    importOptional("./changelist.js");

    // Wire the icon lookups first so they are live the moment shards land, then fetch the overlay lazily after first paint.
    setIconPathLookup((id) => referenceData.iconPath(id));
    setIconPendingLookup((id) => referenceData.iconPending(id));
    referenceData.onShardLoaded(refreshLoadingIcons);
    referenceData.setPendingNameSource((kind, id) =>
      state.buffer.entries.get(`name:${referenceData.namesLocale}:${kind}:${id}`)?.name);
    setZoneNameLookup((zone) => referenceData.gameName("zones", zone));
    // A page that opens on Batch edit draws its table before the zone names are in, and nothing else asks for them: fetch them once the manifest is there and draw once more when they land.
    let zoneNamesDrawn = false;
    referenceData.onShardLoaded(() => {
      // No table yet: its first draw asks for the names itself.
      if (zoneNamesDrawn || !$("#table-body")) return;
      if (!referenceData.names) { referenceData.loadNames(); return; }
      // Rebuilding the rows under a pressed button would swallow its click; the click redraws the table itself.
      if ($("#table-body:active")) return;
      zoneNamesDrawn = true;
      renderTable();
    });
    const startRefData = () => { referenceData.init(); };
    if (typeof requestIdleCallback === "function") {
      requestIdleCallback(startRefData, { timeout: 3000 });
    } else {
      setTimeout(startRefData, 1200);
    }
  } catch (e) {
    $("#status").textContent = t("site.load_failed", { error: e.message });
    console.error(e);
  }
}


// A stored id that no longer exists falls back to the landing tab rather than throwing out of mountMasks.
const LAST_TAB_KEY = "furcat-last-tab";
const DEFAULT_TAB = "lists";
const KNOWN_TABS = ["lists", "browse", "luxury", "crown-store", "maintenance", "names", "advanced"];

function lastTab() {
  try {
    const id = localStorage.getItem(LAST_TAB_KEY);
    return KNOWN_TABS.includes(id) ? id : DEFAULT_TAB;
  } catch (_) {
    return DEFAULT_TAB;   // private mode / file:// with storage disabled
  }
}

// Batch edit's "Add a detail" expander stays as the contributor last left it.
const DETAIL_OPEN_KEY = "furcat-add-detail-open";
function detailExpanderOpen() {
  try { return localStorage.getItem(DETAIL_OPEN_KEY) === "1"; } catch (_) { return false; }
}
function rememberDetailExpander(open) {
  try { localStorage.setItem(DETAIL_OPEN_KEY, open ? "1" : "0"); } catch (_) { /* forgets */ }
}

function rememberTab(id) {
  if (!KNOWN_TABS.includes(id)) return;
  try {
    localStorage.setItem(LAST_TAB_KEY, id);
  } catch (_) { /* storage unavailable: the app just forgets */ }
}

// Latest commit date. Unauthenticated GitHub API calls are limited to 60 per hour per IP, so a browser asks at most once per cooldown, failed attempts included.
const UPDATED_KEY = "lfc.siteUpdated";
const UPDATED_COOLDOWN_MS = 2 * 60 * 1000;
async function showSiteUpdated() {
  const el = $("#site-updated");
  let latest = null;
  try { latest = JSON.parse(localStorage.getItem(UPDATED_KEY)); } catch (_) { /* storage unavailable */ }
  if (!(Date.now() - latest?.checkedAt < UPDATED_COOLDOWN_MS)) {
    let fresh = null;
    try {
      const res = await fetch(`https://api.github.com/repos/${ISSUE_REPO}/commits?path=docs&per_page=1`);
      const commit = res.ok ? (await res.json())[0] : null;
      fresh = commit?.commit?.committer?.date
        ? { date: commit.commit.committer.date, sha: commit.sha, url: commit.html_url }
        : null;
    } catch (_) { /* offline */ }
    // A failed attempt keeps the last known commit
    latest = { ...latest, ...fresh, checkedAt: Date.now() };
    try { localStorage.setItem(UPDATED_KEY, JSON.stringify(latest)); } catch (_) { /* fetched again next time */ }
  }
  if (!latest.date) return;
  const date = new Date(latest.date);
  if (Number.isNaN(date.getTime())) return;
  el.dateTime = date.toISOString();
  el.textContent = t("site.updated", { date: date.toISOString().slice(0, 16).replace("T", " ") });
  el.hidden = false;
  const link = $("#site-commit");
  if (typeof latest.sha === "string" && /^https:\/\/github\.com\//.test(latest.url || "")) {
    link.href = latest.url;
    link.textContent = latest.sha.slice(0, 7);
    link.hidden = false;
  }
}

// The title reloads the site on its landing tab; unsaved edits survive the reload like any other
function bindHomeLink() {
  $("#home-link").addEventListener("click", () => {
    try { localStorage.removeItem(LAST_TAB_KEY); } catch (_) { /* storage unavailable: nothing is remembered anyway */ }
  });
}

// masks.js has no switch callback, so the write hangs off a click on the bar and this module's own switchTo* helpers.
function bindTabMemory() {
  $("#tab-bar").addEventListener("click", () => rememberTab(activeMaskId()));
}

// Test hook for facts not reliably readable off the DOM. The only place the app writes to `window`; nothing in the UI depends on it.
function installTestHook() {
  window.__proto = {
    ready: true,
    get schemaVersion() { return state.enums?.schema_version; },
    get sourceTypes() { return state.enums?.source_types || []; },
    get contracts() { return state.enums?.source_type_contracts || {}; },
    get enums() { return state.enums; },
    get manifest() { return state.manifest; },
    get recordCount() { return state.records.length; },
    records: () => state.records,
    validate: (record) => validateRecord(record, state.enums, state.records),
    // Tests share one browser: this drops the kept copy and stops keeping one until the next page load, so a test's own reload starts clean.
    forgetPending: () => {
      pendingOff = true;
      clearTimeout(pendingTimer);
      localStorage.removeItem(PENDING_KEY);
      localStorage.removeItem(PENDING_UNRESTORED_KEY);
    },
    taxonomy: () => {
      const t = buildTaxonomy(state.enums || {}, state.records);
      return {
        leaves: t.leaves,
        catchAll: t.catchAll,
        unknown: t.unknown,
        groups: t.groups.map((g) => ({
          id: g.id,
          leaves: [...g.leaves, ...g.subgroups.flatMap((sg) => sg.leaves)],
        })),
      };
    },
    // The form edits in place, so a test reads the result here rather than from the table DOM.
    editing: () => state.editing || null,
    // So a test can ask whether an icon map actually resolves rather than inferring it from the DOM.
    refData: () => ({
      state: referenceData.state,
      iconPath: (id) => referenceData.iconPath(id),
      meta: (id) => referenceData.meta(id),
      resultOf: (id) => referenceData.resultOf(id),
    }),
    sampleRecord: (type) =>
      state.records.find((r) => r.source && r.source.type === type) || null,
    // partitionFields reads both keys of the {errors, warnings} pair, so a flat array silently drops rule V3.
    partition: (recordKey) => {
      const rec = state.index.get(recordKey);
      if (!rec) return null;
      const findings = validateRecord(rec, state.enums, state.records);
      return partitionFields(rec, state.enums?.source_type_contracts || {}, findings);
    },
    openQuickEdit: (recordKey) => openQuickEdit(recordKey),
  };
}

// Mask 1: Luxury weekly update

// itemIds are unique within luxury.jsonl, so a flat id map is safe here, unlike the global index, which keys on _key because ids collide across categories.
function buildLuxuryIndex() {
  return luxuryIndex(state.records, state.buffer);
}

function renderLuxuryPanel(container) {
  container.innerHTML = `
    <section class="luxury-mask">
      <div class="zanil-host" id="zanil-host" aria-hidden="true"></div>
      <h2 class="lux-title" data-t="kind.luxury"></h2>

      <ol class="lux-steps">
        <li class="lux-step">
          <div class="lux-step-head"><span class="lux-step-num">1</span>
            <h3 data-t="luxury.when"></h3></div>
          <div class="luxury-controls">
            <label class="lc-field">
              <span data-t="luxury.date"></span>
              <input id="lux-date" type="date">
              <small class="muted" data-t="luxury.date.hint"></small>
            </label>
            <label class="lc-field lc-checkbox lux-adv-toggle">
              <input id="lux-advanced" type="checkbox">
              <span data-t="luxury.advanced"></span>
            </label>
          </div>
          <div id="lux-advanced-fields" class="luxury-controls lux-advanced" hidden>
            <label class="lc-field">
              <span data-t="luxury.version"></span>
              <select id="lux-version"></select>
              <small class="muted" data-t="luxury.version.hint"></small>
            </label>
            <label class="lc-field lc-checkbox">
              <input id="lux-update-prices" type="checkbox">
              <span data-t-title="luxury.update_prices.tip" data-t="luxury.update_prices"></span>
              <small class="muted" data-t="luxury.update_prices.hint"></small>
            </label>
          </div>
        </li>

        <li class="lux-step">
          <div class="lux-step-head"><span class="lux-step-num">2</span>
            <h3 data-t="luxury.what"></h3></div>
          <div class="lux-mode-switch" role="tablist">
            <button id="lux-mode-paste" class="lux-mode is-active" role="tab" aria-selected="true" data-t="luxury.mode.paste"></button>
            <button id="lux-mode-manual" class="lux-mode" role="tab" aria-selected="false" data-t="luxury.mode.manual"></button>
          </div>

          <div id="lux-paste-panel">
            <label class="lux-paste-label" for="lux-paste" data-t="luxury.paste.label"></label>
            <textarea id="lux-paste" rows="8" placeholder="{&quot;format&quot;:&quot;furniture-discovery-v1&quot;, ... ,&quot;offer&quot;:{&quot;currency&quot;:&quot;GOLD&quot;,&quot;amount&quot;:50000}}&#10;126560, 50000, Dwarven Fountain"></textarea>
            <details class="lux-format-help">
            <summary data-t="luxury.help"></summary>
            <ol class="lux-help-list muted">
              <li>
                <p data-t="luxury.help.dump"><code data-hole="command">/furcdev</code><em data-hole="button">Add all from trader</em></p>
                <pre><code>{"format":"furniture-discovery-v1", ... ,"offer":{"currency":"GOLD","amount":50000}}</code></pre>
              </li>
              <li>
                <p data-t="luxury.help.typed"></p>
                <pre><code>126560, 50000, Dwarven Fountain
118243, 25000
126561</code></pre>
              </li>
            </ol>
            </details>
          </div>

          <div id="lux-manual-panel" hidden>
            <div id="lux-manual-rows" class="lux-manual-rows"></div>
            <button id="lux-manual-add" class="btn-mini" data-t="luxury.manual.add"></button>
          </div>

          <div class="lux-actions">
            <button id="lux-parse" class="btn-primary" data-t="luxury.preview.run"></button>
            <button id="lux-clear" data-t="luxury.clear"></button>
            <span id="lux-status" class="muted"></span>
          </div>
        </li>

        <li class="lux-step">
          <div class="lux-step-head"><span class="lux-step-num">3</span>
            <h3 data-t="luxury.check"></h3></div>
          <p id="lux-step3-hint" class="muted" data-t="luxury.preview.hint"></p>
          <div id="lux-preview-wrap" class="lux-preview-wrap" hidden>
            <div class="lux-preview-head">
              <h3 data-t="luxury.preview"></h3>
            </div>
            <table class="lux-preview">
              <thead>
                <tr><th class="lux-col-icon"></th><th class="lux-col-id" data-t="luxury.column.id"></th>
                  <th class="lux-col-name" data-t="luxury.column.name"></th><th data-t="luxury.column.price"></th><th data-t="luxury.column.action"></th>
                  <th data-t="luxury.column.notes"></th></tr>
              </thead>
              <tbody id="lux-preview-body"></tbody>
            </table>
            <div class="lux-commit-row">
              <button id="lux-commit" class="btn-primary" data-t="luxury.commit"></button>
              <span id="lux-commit-status" class="muted"></span>
            </div>
          </div>
        </li>
      </ol>

      <div id="lux-success" class="lux-success" hidden>
        <div class="lux-success-msg"><span class="lux-success-tick">✓</span>
          <span id="lux-success-text"></span></div>
        <div class="lux-success-actions">
          <button id="lux-success-review" class="btn-primary" data-t="common.send_now"></button>
          <button id="lux-success-more" data-t="common.keep_adding"></button>
        </div>
      </div>
    </section>`;
  translateTree(container);

  $("#zanil-host").append(zanilPortrait());

  $("#lux-date").value = mostRecentFriday();
  // The sale is one weekend whatever the contributor's timezone or calendar says, so a Saturday, Sunday or Monday is that weekend's Friday.
  $("#lux-date").addEventListener("change", (e) => {
    const snapped = snapToFriday(e.target.value);
    if (snapped && snapped !== e.target.value) e.target.value = snapped;
  });
  $("#lux-advanced").addEventListener("change", (e) => {
    $("#lux-advanced-fields").hidden = !e.target.checked;
  });
  fillVersionSelect("#lux-version");

  $("#lux-mode-paste").addEventListener("click", () => setLuxMode("paste"));
  $("#lux-mode-manual").addEventListener("click", () => setLuxMode("manual"));

  if (state.luxManualRows.length === 0) state.luxManualRows.push(blankLuxRow());
  renderLuxManualRows();
  $("#lux-manual-add").addEventListener("click", () => {
    state.luxManualRows.push(blankLuxRow());
    renderLuxManualRows();
    focusLastLuxRow();
  });

  $("#lux-parse").addEventListener("click", () => runLuxuryPreview());
  $("#lux-clear").addEventListener("click", () => clearLuxuryInputs());
  $("#lux-commit").addEventListener("click", () => commitLuxuryPlan());
  $("#lux-success-review").addEventListener("click", () => openSubmitModal());
  $("#lux-success-more").addEventListener("click", () => {
    $("#lux-success").hidden = true;
    clearLuxuryInputs();
    if (state.luxMode === "manual") focusLastLuxRow();
  });
}

function setLuxMode(mode) {
  state.luxMode = mode;
  $("#lux-mode-paste").classList.toggle("is-active", mode === "paste");
  $("#lux-mode-paste").setAttribute("aria-selected", String(mode === "paste"));
  $("#lux-mode-manual").classList.toggle("is-active", mode === "manual");
  $("#lux-mode-manual").setAttribute("aria-selected", String(mode === "manual"));
  $("#lux-paste-panel").hidden = mode !== "paste";
  $("#lux-manual-panel").hidden = mode !== "manual";
  if (mode === "manual") focusLastLuxRow();
}

function clearLuxuryInputs() {
  $("#lux-paste").value = "";
  state.luxManualRows = [blankLuxRow()];
  renderLuxManualRows();
  $("#lux-preview-wrap").hidden = true;
  $("#lux-step3-hint").hidden = false;
  $("#lux-status").textContent = "";
  state.luxPlan = null;
}

// Manual-assistant row editor

function blankLuxRow() {
  return { id: null, name: "", price: null, query: "" };
}

// Real names only: placeholders are unfindable by name anyway.
let luxSearchIndex = null;
function buildLuxSearchIndex() {
  if (luxSearchIndex) return luxSearchIndex;
  luxSearchIndex = [];
  const base = state.names ? state.names.base : {};
  for (const [idStr, name] of Object.entries(base)) {
    const id = parseInt(idStr, 10);
    if (!Number.isInteger(id)) continue;
    if (isPlaceholderName(name, id)) continue;
    luxSearchIndex.push({ id, name, lower: name.toLowerCase() });
  }
  return luxSearchIndex;
}

// Accepts a name fragment, a bare itemId or a pasted ESO item link; name matches rank prefix-first.
function luxSuggestionsFor(query) {
  const q = String(query || "").trim();
  if (q.length < 2) return [];
  const link = q.match(/\|H\d*:item:(\d+):/i);
  if (link) return [{ id: parseInt(link[1], 10), name: nameOf(parseInt(link[1], 10)) || t("common.unnamed_item") }];
  if (/^\d+$/.test(q)) {
    const idNum = parseInt(q, 10);
    const out = [];
    for (const e of buildLuxSearchIndex()) {
      if (String(e.id).startsWith(q)) out.push(e);
      if (out.length >= 8) break;
    }
    // A bare id the names file doesn't know is still selectable (new item).
    if (!out.some((e) => e.id === idNum)) {
      out.unshift({ id: idNum, name: nameOf(idNum) || t("common.unnamed_item") });
    }
    return out.slice(0, 8);
  }
  const lower = q.toLowerCase();
  const starts = [];
  const contains = [];
  for (const e of buildLuxSearchIndex()) {
    if (e.lower.startsWith(lower)) starts.push(e);
    else if (e.lower.includes(lower)) contains.push(e);
    if (starts.length >= 8) break;
  }
  return [...starts, ...contains].slice(0, 8);
}

function focusLastLuxRow() {
  const rows = document.querySelectorAll("#lux-manual-rows .lux-mrow");
  const lastRow = rows[rows.length - 1];
  if (!lastRow) return;
  const input = lastRow.querySelector(".lux-mrow-search, .lux-mrow-price");
  if (input) input.focus();
}

function renderLuxManualRows() {
  const host = $("#lux-manual-rows");
  if (!host) return;
  host.innerHTML = "";
  const luxIndex = buildLuxuryIndex();

  state.luxManualRows.forEach((row, i) => {
    const rowEl = elem("div", { class: "lux-mrow" });

    if (!Number.isInteger(row.id)) {
      const search = elem("input", {
        type: "search", class: "lux-mrow-search",
        placeholder: t("luxury.manual.search"),
      });
      search.value = row.query;
      const dropdown = elem("div", { class: "lux-suggest", hidden: "" });
      let active = -1;
      let current = [];

      const select = (s) => {
        row.id = s.id;
        row.name = s.name;
        row.query = "";
        renderLuxManualRows();
        const el = host.querySelectorAll(".lux-mrow")[i]?.querySelector(".lux-mrow-price");
        if (el) el.focus();
      };
      const refresh = () => {
        current = luxSuggestionsFor(row.query);
        active = -1;
        dropdown.innerHTML = "";
        dropdown.hidden = current.length === 0;
        current.forEach((s, si) => {
          const known = luxIndex.get(s.id);
          const opt = elem("button", { type: "button", class: "lux-suggest-opt" });
          opt.append(elem("span", { class: "lux-suggest-name" }, s.name || t("common.unnamed_item")));
          opt.append(elem("span", { class: "lux-suggest-id muted" }, `#${s.id}`));
          if (known) {
            const amt = known.record.cost?.[0]?.amount;
            opt.append(elem("span", { class: "lux-suggest-known" },
              amt != null ? t("luxury.manual.known_price", { price: amt.toLocaleString() }) : t("luxury.manual.known")));
          }
          opt.addEventListener("click", () => select(s));
          opt.dataset.idx = si;
          dropdown.append(opt);
        });
      };
      const highlight = () => {
        dropdown.querySelectorAll(".lux-suggest-opt").forEach((o, oi) =>
          o.classList.toggle("is-active", oi === active));
      };
      search.addEventListener("input", (e) => {
        row.query = e.target.value;
        refresh();
      });
      search.addEventListener("keydown", (e) => {
        if (e.key === "ArrowDown") {
          e.preventDefault(); active = Math.min(active + 1, current.length - 1); highlight();
        } else if (e.key === "ArrowUp") {
          e.preventDefault(); active = Math.max(active - 1, 0); highlight();
        } else if (e.key === "Enter") {
          e.preventDefault();
          if (current.length) select(current[active >= 0 ? active : 0]);
        } else if (e.key === "Escape") {
          dropdown.hidden = true;
        }
      });
      rowEl.append(search, dropdown);
      if (row.query) refresh();
    } else {
      const known = luxIndex.get(row.id);
      const chip = elem("span", { class: "lux-mrow-chip" });
      chip.append(itemIconImg(row.id, row.name || t("common.item_fallback", { id: row.id })));
      chip.append(elem("span", { class: "lux-mrow-chip-name" },
        row.name || nameOf(row.id) || t("common.unnamed_item")));
      chip.append(elem("span", { class: "muted" }, `#${row.id}`));
      rowEl.append(chip);

      const price = elem("input", {
        type: "number", class: "lux-mrow-price", min: 0, step: 1,
        placeholder: known ? t("luxury.manual.price_keep") : t("luxury.manual.price"),
      });
      if (row.price != null) price.value = row.price;
      price.addEventListener("input", (e) => {
        const v = parseInt(e.target.value, 10);
        row.price = Number.isFinite(v) ? v : null;
      });
      price.addEventListener("keydown", (e) => {
        if (e.key !== "Enter") return;
        e.preventDefault();
        // Enter on the last row's price starts the next item.
        if (i === state.luxManualRows.length - 1) {
          state.luxManualRows.push(blankLuxRow());
          renderLuxManualRows();
          focusLastLuxRow();
        }
      });
      rowEl.append(price);

      const hintTxt = known
        ? (known.record.cost?.[0]?.amount != null
            ? t("luxury.manual.resale", { price: known.record.cost[0].amount.toLocaleString() })
            : t("luxury.manual.resale_no_price"))
        : t("luxury.manual.new");
      rowEl.append(elem("span", { class: `lux-mrow-hint muted${known ? "" : " lux-mrow-new"}` }, hintTxt));
    }

    const rm = elem("button", { type: "button", class: "btn-mini lux-mrow-rm", title: t("luxury.manual.remove") }, "×");
    rm.addEventListener("click", () => {
      state.luxManualRows.splice(i, 1);
      if (state.luxManualRows.length === 0) state.luxManualRows.push(blankLuxRow());
      renderLuxManualRows();
    });
    rowEl.append(rm);
    host.append(rowEl);
  });
}

function runLuxuryPreview() {
  const date = $("#lux-date").value;
  const version = $("#lux-version").value;
  const keepPrices = !$("#lux-update-prices").checked;

  if (!date) {
    $("#lux-status").textContent = t("luxury.status.no_date");
    return;
  }
  let rows;
  if (state.luxMode === "manual") {
    // Manual rows take the paste parser's row shape, so one plan/preview/commit pipeline serves both modes.
    rows = state.luxManualRows
      .filter((r) => Number.isInteger(r.id))
      .map((r, i) => ({
        lineNo: i + 1, raw: `${r.id}${r.price != null ? `, ${r.price}` : ""}`,
        id: r.id, price: r.price, comment: r.name || "", error: null,
      }));
  } else {
    rows = parseLuxuryPaste($("#lux-paste").value);
  }
  if (rows.length === 0) {
    $("#lux-status").textContent = state.luxMode === "manual"
      ? t("luxury.status.no_items")
      : t("luxury.status.nothing");
    $("#lux-preview-wrap").hidden = true;
    $("#lux-step3-hint").hidden = false;
    state.luxPlan = null;
    return;
  }
  // A dump line carries the item name: a display-only fallback for ids the names file does not cover, never written into record data.
  for (const r of rows) {
    if (Number.isInteger(r.id) && r.comment) {
      state.names.addOverride(r.id, r.comment);
    }
  }
  const plan = computeLuxuryPlan(rows, {
    date, version, keepPrices, luxuryById: buildLuxuryIndex(),
  });
  state.luxPlan = plan;
  renderLuxuryPreview();
}

const LUX_BADGE_CLASS = {
  [LUX_ACTION.NEW]: "b-new",
  [LUX_ACTION.RESALE_DATE]: "b-resale",
  [LUX_ACTION.RESALE_PRICE]: "b-price",
  [LUX_ACTION.PRICE_ADDED]: "b-added",
  [LUX_ACTION.CURRENT]: "b-resale",
  [LUX_ACTION.WARN]: "b-warn",
};

function renderLuxuryPreview() {
  const plan = state.luxPlan || [];
  const body = $("#lux-preview-body");
  body.innerHTML = "";

  for (const p of plan) {
    const tr = document.createElement("tr");
    if (p.action === LUX_ACTION.WARN) tr.className = "lux-warn";

    // The icon resolves only once the reference overlay carries a path for the id; until then the cell stays empty.
    const iconTd = elem("td", { class: "lux-col-icon" });
    if (Number.isInteger(p.id)) {
      iconTd.append(itemIconImg(p.id, nameOf(p.id) || t("common.item_fallback", { id: p.id })));
    }
    tr.append(iconTd);

    const idTd = elem("td", { class: "lux-col-id" });
    if (Number.isInteger(p.id)) idTd.append(itemLinkAnchor(p.id, p.id));
    else idTd.textContent = "?";
    tr.append(idTd);

    const nameTd = elem("td", { class: "lux-name lux-col-name" });
    if (Number.isInteger(p.id)) {
      const nm = nameOf(p.id) || t("common.no_name");
      nameTd.append(itemLinkAnchor(p.id, nm));
    } else {
      nameTd.textContent = "-";
    }
    tr.append(nameTd);

    // What the commit will do, not what was pasted: a contributor who ticks "Update prices" on an event-sale week must see the rewrites before committing them.
    tr.append(elem("td", { class: "lux-price-effect" }, priceEffect(p)));

    const actTd = elem("td");
    const badgeCls = LUX_BADGE_CLASS[p.action] || "b-warn";
    const badgeText = LUX_ACTION_LABEL[p.action] ? t(LUX_ACTION_LABEL[p.action]) : p.action;
    actTd.append(elem("span", { class: `lux-badge ${badgeCls}` }, badgeText));
    tr.append(actTd);

    // Clipped to one line on an ordinary row, so the full text goes in the title.
    const notes = p.messages.join(" · ");
    tr.append(elem("td", notes ? { class: "lux-notes", title: notes } : { class: "lux-notes" }, notes));

    body.append(tr);
  }

  const counts = {};
  let committable = 0;
  let invalid = 0;
  for (const p of plan) {
    counts[p.action] = (counts[p.action] || 0) + 1;
    if (p.action !== LUX_ACTION.WARN && p.record) {
      committable++;
      const { errors } = validateRecord(p.record, state.enums);
      if (errors.length) invalid++;
    }
  }
  const summary = Object.entries(counts)
    .map(([a, n]) => `${n} ${LUX_ACTION_TEXT[a] ? t(LUX_ACTION_TEXT[a]) : a}`).join(" · ");
  let statusTxt = t("luxury.status.lines", { n: plan.length, summary });
  if (invalid) statusTxt += ` ${t("luxury.status.invalid", { n: invalid })}`;
  $("#lux-status").textContent = statusTxt;

  $("#lux-commit").disabled = committable === 0;
  $("#lux-commit-status").textContent =
    committable === 0
      ? t("luxury.commit.nothing")
      : invalid ? t("luxury.commit.ready_invalid", { n: committable, invalid })
        : t("luxury.commit.ready", { n: committable });
  $("#lux-preview-wrap").hidden = false;
  $("#lux-step3-hint").hidden = true;
}

function commitLuxuryPlan() {
  const plan = state.luxPlan || [];
  let added = 0;
  let updated = 0;
  let skipped = 0;
  let blocked = 0;
  let current = 0;

  for (const p of plan) {
    if (p.action === LUX_ACTION.CURRENT) { current++; continue; }
    if (p.action === LUX_ACTION.WARN || !p.record) { skipped++; continue; }
    const { errors } = validateRecord(p.record, state.enums);
    if (errors.length) { skipped++; continue; }

    if (p.before && p._key) {
      state.buffer.update(p._key, p.before, p.record, "luxury");
      // Mirror into the in-memory record so the batch-edit table reflects it.
      const live = state.index.get(p._key);
      if (live) Object.assign(live, p.record);
      updated++;
    } else {
      // Luxury ids stay unique, so reaching the add path means the id is new; this exact-duplicate block is a re-press safety net.
      const { exact } = findDuplicateRecord(
        p.record.id, "luxury", p.record.source, state.records);
      if (exact) {
        blocked++;
        p.action = LUX_ACTION.WARN;
        p.messages.push(
          t("luxury.note.duplicate", { id: p.record.id }),
        );
        continue;
      }
      const key = newKey("luxury");
      const rec = { ...p.record, _category: "luxury", _key: key };
      state.buffer.add(key, p.record, "luxury");
      state.records.push(rec);
      state.index.set(key, rec);
      added++;
    }
  }

  let msg = t("luxury.commit.done", { added, updated });
  if (current) msg += `, ${t("luxury.commit.current", { n: current })}`;
  if (skipped) msg += `, ${t("luxury.commit.skipped", { n: skipped })}`;
  if (blocked) msg += `, ${t("luxury.commit.blocked", { n: blocked })}`;
  $("#lux-commit-status").textContent = msg + ".";
  if (blocked) renderLuxuryPreview();
  applyFilters();
  renderFooter();

  if (added + updated > 0) {
    $("#lux-success-text").textContent = successPanelText({
      added, updated, skipped, blocked, pending: state.buffer.size(),
    });
    $("#lux-success").hidden = false;
    $("#lux-success").scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }
}

// Mask 2: Batch edit (virtualised table + schema-driven form)
function renderAdvancedPanel(container) {
  container.innerHTML = `
    <details id="batch-filters" class="batch-filters" open>
      <summary data-t="batch.filters"></summary>
      <div class="adv-controls">
      <button id="btn-add" class="btn-primary" data-t="batch.add"></button>
      <button id="btn-add-dump" class="btn-dump" aria-expanded="false" aria-controls="adv-import"
        data-t-title="batch.import.tip" data-t="batch.import"></button>
      <span class="search-box">
        <input id="search" type="search" data-t-placeholder="browse.search">
        <button id="search-clear" type="button" class="search-clear"
                data-t-aria-label="browse.search_clear" hidden>×</button>
      </span>
      <select id="filter-type" title="source.type"></select>
      <select id="filter-version" title="availability.version"></select>
      <label class="adv-changed-toggle" data-t-title="batch.selected_only.tip">
        <input id="filter-selected" type="checkbox" role="switch">
        <span data-t="batch.selected_only"></span>
      </label>
      <label class="adv-changed-toggle" data-t-title="batch.changed_only.tip">
        <input id="filter-changed" type="checkbox" role="switch">
        <span data-t="batch.changed_only"></span>
        <span id="changed-count" class="adv-changed-count"></span>
      </label>
      </div>
    </details>
    <div class="batch-view-nav">
      <button id="batch-show-results" type="button" data-t="batch.back"></button>
      <button id="batch-show-editor" type="button" disabled></button>
    </div>

    <section class="adv-import" id="adv-import" hidden data-t-aria-label="batch.import.label">
      <div class="adv-import-body">
        <p class="muted" data-t="batch.import.help"></p>
        <p class="muted" data-t="batch.import.help_diff"></p>
        <p class="muted" data-t="batch.import.help_missing"></p>
        <textarea id="adv-import-paste" rows="7" data-t-placeholder="batch.import.placeholder"></textarea>
        <div class="adv-import-actions">
          <button id="adv-import-run" class="btn-primary" data-t="batch.import.run"></button>
          <button id="adv-import-clear" data-t="luxury.clear"></button>
          <span id="adv-import-status" class="muted"></span>
        </div>
        <ul id="adv-import-report" class="adv-import-report"></ul>
      </div>
    </section>

    <div class="adv-split">
      <section class="table-pane">
        <div id="row-count" class="muted" data-t="batch.loading"></div>
        <div id="scroller" class="scroller">
          <table>
            <thead>
              <tr><th class="cell-tick"><input id="tick-all" type="checkbox"
                      data-t-title="batch.tick_all"></th>
                  <th title="id" data-t="field.id"></th><th data-t="batch.column.name"></th>
                  <th title="source.type" data-t="field.source.type"></th>
                  <th title="source.*" data-t="batch.column.details"></th>
                  <th title="cost" data-t="field.cost"></th>
                  <th title="availability.version" data-t="field.availability.version"></th></tr>
            </thead>
            <tbody id="table-body"></tbody>
          </table>
        </div>
      </section>
      <aside id="detail" class="detail-pane">
        <p class="muted" data-t="batch.select_row"></p>
      </aside>
    </div>`;
  translateTree(container);

  const narrow = matchMedia("(max-width: 1000px)");
  const filters = $("#batch-filters");
  filters.open = !narrow.matches;
  narrow.addEventListener("change", () => { filters.open = !narrow.matches; });
  filters.addEventListener("toggle", () => renderTable());
  $("#batch-show-results").addEventListener("click", () => showBatchView(false));
  $("#batch-show-editor").addEventListener("click", () => showBatchView(true));
  populateFilters();
  bindHeader();
  bindScroller();
  bindTickAll();
  bindBatchImport();
  renderTable();
  renderDetail();
  // The panel renders lazily on first switch, by which time edits from other masks may already be buffered.
  renderChangedCount();
}


function showBatchView(editing) {
  $("#panel-advanced").classList.toggle("is-editing", editing);
  if (matchMedia("(max-width: 1000px)").matches) {
    if (editing) $("#batch-filters").open = false;
    $("#panel-advanced").scrollTop = 0;
    if (editing) {
      const heading = $("#detail h2");
      if (heading) { heading.tabIndex = -1; heading.focus(); }
    } else {
      // bring back the row that was open
      const idx = state.filtered.findIndex((r) => r._key === state.selectedKey);
      const scroller = $("#scroller");
      if (idx >= 0 && scroller) scroller.scrollTop = Math.max(0, idx * ROW_H - ROW_H / 2);
      renderTable();
      const resume = $("#batch-show-editor");
      (resume.disabled ? $("#batch-filters > summary") : resume).focus();
    }
  }
}


function populateFilters() {
  fillSelect("#filter-type", ["", ...orderedSourceTypes(state.enums.source_types)],
    (type) => (type ? sourceTypeLabel(type) : t("batch.any_source")));
  fillVersionSelect("#filter-version", { includeAny: true });
}

function fillSelect(sel, values, label) {
  const el = $(sel);
  el.innerHTML = "";
  for (const v of values) {
    const o = document.createElement("option");
    o.value = v;
    o.textContent = label(v);
    el.append(o);
  }
}

function fillSelectPairs(sel, pairs) {
  const el = $(sel);
  el.innerHTML = "";
  for (const p of pairs) {
    const o = document.createElement("option");
    o.value = p.value;
    o.textContent = p.label;
    el.append(o);
  }
}

// The option value is the bare symbol stored in a record; without `opts.includeAny` the newest version is pre-selected.
function fillVersionSelect(sel, opts = {}) {
  const el = $(sel);
  el.innerHTML = "";
  if (opts.includeAny) {
    const o = document.createElement("option");
    o.value = "";
    o.textContent = t("batch.any_version");
    el.append(o);
  }
  for (const v of versionsDesc(state.enums)) {
    const o = document.createElement("option");
    o.value = v.symbol;
    o.textContent = versionLabel(state.enums, v.symbol);
    el.append(o);
  }
  if (opts.value != null) el.value = opts.value;
  else if (!opts.includeAny) el.value = latestVersion(state.enums);
}

function refilter() {
  applyFilters();
  const scroller = $("#scroller");
  if (scroller) scroller.scrollTop = 0;
  renderTable();
}

function bindHeader() {
  let searchTimer = null;
  $("#search").addEventListener("input", (e) => {
    const v = e.target.value.toLowerCase();
    $("#search-clear").hidden = !v;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.search = v;
      refilter();
    }, 150);
  });
  $("#search-clear").addEventListener("click", () => {
    const box = $("#search");
    box.value = "";
    box.dispatchEvent(new Event("input"));
    box.focus();
  });
  $("#filter-type").addEventListener("change", (e) => {
    state.sourceType = e.target.value;
    refilter();
  });
  $("#filter-version").addEventListener("change", (e) => {
    state.version = e.target.value;
    refilter();
  });
  $("#filter-changed").addEventListener("change", (e) => {
    state.changedOnly = e.target.checked;
    refilter();
  });
  $("#filter-selected").addEventListener("change", (e) => {
    state.selectedOnly = e.target.checked;
    refilter();
  });
  $("#btn-add").addEventListener("click", () => addNewRecord());
}

function addNewRecord(opts = {}) {
  const last = opts.sourceType ? null : state.lastAdded;
  const blank = {
    ...(Number.isInteger(opts.id) ? { id: opts.id } : {}),
    source: last ? deepClone(last.source) : { type: opts.sourceType || state.enums.source_types[0] },
    cost: last ? deepClone(last.cost) : [],
    availability: { version: last ? last.version : latestVersion(state.enums) },
    _isNew: true,
    ...(last ? { _fromLast: true } : {}),
    ...(last?.preset ? { _preset: last.preset } : {}),
  };
  blank._category = deriveCategory(blank, state.categories[0]);
  blank._key = newKey(blank._category);
  state.selectedKey = null;
  state.editing = blank;
  renderDetail();
  showBatchView(true);
}

// "Start from": fills the fixed parts of a common source and leaves the rest to pick. Picking again replaces source and price
function presetPicker() {
  const sel = elem("select", { id: "adv-preset" },
    elem("option", { value: "" }, t("batch.preset.none")),
    ...PRESETS.map((p) => elem("option", { value: p.id }, t(p.label))));
  sel.value = state.editing._preset || "";
  sel.addEventListener("change", () => {
    const preset = presetById(sel.value);
    if (preset) {
      state.editing = applyPreset(state.editing, preset, latestVersion(state.enums));
    } else {
      state.editing = { ...state.editing, source: { type: state.editing.source.type }, cost: [] };
      delete state.editing._preset;
    }
    delete state.editing._fromLast;
    state.editing._category = deriveCategory(state.editing, state.editing._category);
    state.editing._key = newKey(state.editing._category);
    renderDetail();
  });
  const wrap = elem("div", { class: "form-row preset-row" },
    elem("label", { for: "adv-preset" }, t("batch.preset")), sel);
  if (state.editing._fromLast) {
    wrap.append(elem("p", { class: "muted" },
      t("batch.preset.from_last")));
  }
  return wrap;
}

function applyFilters() {
  const q = state.search;
  state.filtered = state.records.filter((r) => {
    // An item-details change belongs to the item, so every record of that item counts as changed.
    if (state.changedOnly && !state.buffer.entries.has(r._key) && !state.buffer.entries.has(`item:${r.id}`)) return false;
    if (state.selectedOnly && !state.ticked.has(r._key)) return false;
    if (state.sourceType && r.source?.type !== state.sourceType) return false;
    if (state.version && r.availability?.version !== state.version) return false;
    if (q) {
      const name = nameOf(r.id ?? r.blueprint).toLowerCase();
      if (!name.includes(q) && ![r.id, r.blueprint].some(id => id != null && String(id).includes(q))) return false;
    }
    return true;
  });
}

// validate.js's vocabulary table, so what the table renders as a resolved name is what the validator checks against.
const SOURCE_VOCAB = SOURCE_ENUM_FIELD;

// Unknown key, symbol or vocabulary falls through to the raw value: enums.json is the source of truth and this table may lag it.
function sourceValueText(key, value, sourceType) {
  if (isUnknownId(state.enums, key, value)) return t(ID_NOT_RECORDED);
  if (key === "locations" && Array.isArray(value)) {
    return placementsText(state.enums, value);
  }
  if (Array.isArray(value)) {
    return value.map((v) => sourceValueText(key, v, sourceType)).join(", ");
  }
  const raw = String(value);
  if (key === "note") return noteLabel(state.enums, value);
  if (key === "subtype") return valueLabel(subtypeVocab(sourceType), raw);
  const vocab = SOURCE_VOCAB[key];
  if (!vocab) return raw;
  const entry = entryOf(state.enums, vocab, raw);
  const label = vocab === "crates" ? crateLabel(state.enums, raw)
                                   : labelOf(state.enums, vocab, raw);
  // A value the library does not define (crates.IRONY) says so wherever it is shown: a known problem in the source data, not a typo.
  return entry && entry.undefined_in_library ? label + t(NOT_IN_GAME_DATA) : label;
}

// One id routinely owns several records of the same type, so without this column the table shows identical-looking rows that are not duplicates. Values go in the cell, lexicon labels in the title.
function sourceDetail(source) {
  if (!source) return { text: "", title: "", parts: [] };
  const type = source.type;
  const vals = [];
  const full = [];
  for (const [k, v] of Object.entries(source)) {
    if (k === "type") continue;
    const shown = sourceValueText(k, v, type);
    vals.push(shown);
    full.push(`${labelFor(`source.${k}`, type)}: ${shown}`);
  }
  return { text: vals.join(" · "), title: full.join("\n"), parts: vals };
}

function renderTable() {
  const tbody = $("#table-body");
  const scroller = $("#scroller");
  if (!tbody || !scroller) return;   // advanced panel not yet rendered
  const total = state.filtered.length;

  const scrollTop = scroller.scrollTop;
  const viewH = scroller.clientHeight || 600;
  let first = Math.floor(scrollTop / ROW_H) - OVERSCAN;
  if (first < 0) first = 0;
  let visible = Math.ceil(viewH / ROW_H) + OVERSCAN * 2;
  let last = Math.min(total, first + visible);

  tbody.innerHTML = "";

  if (first > 0) tbody.append(spacerRow(first * ROW_H));

  for (let i = first; i < last; i++) {
    const r = state.filtered[i];
    const tr = document.createElement("tr");
    if (r._key === state.selectedKey) tr.className = "selected";
    if (state.ticked.has(r._key)) tr.classList.add("ticked");
    // Solid dirty marker when the edit reaches the game database, hollow when it only changed site-only text.
    const entry = state.buffer.entries.get(r._key);
    if (entry) {
      tr.classList.add("dirty");
      if (entry.op === "delete") tr.classList.add("deleted");
      if (isSiteOnlyEdit(entry)) tr.classList.add("dirty-site-only");
      // Red until fixed: this change blocks sending.
      const problems = bufferFindings().perEntry.get(r._key)?.errors || [];
      if (problems.length) {
        tr.classList.add("dirty-error");
        tr.title = t("batch.row.blocked", { problems: problems.map(messageFor).join(" ") });
      }
    }

    // A tick never selects the row: ticking twenty rows would otherwise walk the side form through twenty records.
    const tickTd = elem("td", { class: "cell-tick" });
    const tick = elem("input", { type: "checkbox" });
    tick.checked = state.ticked.has(r._key);
    tick.setAttribute("aria-label", t("batch.row.tick", { id: r.id }));
    tick.addEventListener("click", (ev) => ev.stopPropagation());
    tick.addEventListener("change", () => {
      state.tickAnchor = r._key;
      if (tick.checked) state.ticked.add(r._key);
      else state.ticked.delete(r._key);
      tr.classList.toggle("ticked", tick.checked);
      onTickChange();
    });
    tickTd.append(tick);
    tr.append(tickTd);

    // Plain text: a link here made Ctrl/Shift-clicking rows open tabs.
    tr.append(elem("td", {}, String(r.id ?? r.blueprint ?? "")));
    const name = nameOf(r.id ?? r.blueprint) || "(no name)";
    tr.append(elem("td", { class: "cell-clamp", title: name }, elem("div", { class: "clamp2" }, name)));

    const detail = sourceDetail(r.source);
    const note = typeof r.notes === "string" ? r.notes.trim() : "";
    const detailTitle = note ? `${detail.title}\n${t("batch.row.note", { note })}` : detail.title;
    const typeText = r.source?.type ? sourceTypeLabel(r.source.type) : "";
    const typeTitle = typeText ? `${typeText} (${r.source.type})` : "";
    const rest = document.createElement("template");
    rest.innerHTML =
      // Clamped to two lines because the row height is fixed for the virtualisation; the whole text is in the title.
      `<td class="cell-clamp" title="${escapeHTML(typeTitle)}"><div class="clamp2">` +
        `${escapeHTML(typeText)}</div></td>` +
      `<td class="cell-clamp cell-source-detail" title="${escapeHTML(detailTitle)}"><div class="clamp2">` +
        (note ? `<span class="note-glyph" title="${escapeHTML(t("batch.row.note.tip"))}">✎</span> ` : "") +
        `${escapeHTML(detail.text)}</div></td>` +
      `<td class="cell-clamp" title="${escapeHTML(formatCost(r.cost))}"><div class="clamp2 cell-cost">` +
        `${escapeHTML(formatCost(r.cost))}</div></td>` +
      `<td title="${escapeHTML(versionLabel(state.enums, r.availability?.version || ""))}">` +
        `${escapeHTML(r.availability?.version || "")}</td>`;
    if (r.cost?.length) rest.content.querySelector(".cell-cost").replaceChildren(costNode(r.cost));
    tr.append(rest.content);

    // Shift would otherwise extend a text selection across the rows.
    tr.addEventListener("mousedown", (ev) => { if (ev.shiftKey) ev.preventDefault(); });
    // Ctrl/Cmd-click ticks one row, Shift-click ticks the range from the last row clicked; a plain click selects the row for editing.
    tr.addEventListener("click", (ev) => {
      if (ev.target.closest("a")) return;
      if (ev.shiftKey && state.tickAnchor != null) {
        const keys = state.filtered.map((x) => x._key);
        const a = keys.indexOf(state.tickAnchor);
        const b = keys.indexOf(r._key);
        if (a !== -1 && b !== -1) {
          for (let k = Math.min(a, b); k <= Math.max(a, b); k++) {
            state.ticked.add(keys[k]);
          }
          renderTable();
          onTickChange({ rerender: false });
          return;
        }
      }
      state.tickAnchor = r._key;
      if (ev.ctrlKey || ev.metaKey) {
        if (state.ticked.has(r._key)) state.ticked.delete(r._key);
        else state.ticked.add(r._key);
        renderTable();
        onTickChange({ rerender: false });
        return;
      }
      const sameDraft = state.selectedKey === r._key && state.editing && state.ticked.size === 0;
      if (!sameDraft) {
        state.selectedKey = r._key;
        state.editing = deepClone(r);
      }
      renderTable();
      if (!sameDraft) renderDetail();
      showBatchView(true);
    });
    tbody.append(tr);
  }

  if (last < total) tbody.append(spacerRow((total - last) * ROW_H));

  renderTickAll();
  $("#row-count").textContent =
    tn(total, "batch.count", { n: total.toLocaleString() }) +
    (state.changedOnly ? ` ${t("batch.count.changed_only")}` : "") +
    (total > 0 ? ` - ${t("browse.showing", { first: first + 1, last })}` : "");
}

// The table is virtualised, so the header tick reads the filtered set, not the rendered rows.
function renderTickAll() {
  const all = $("#tick-all");
  if (!all) return;
  const rows = state.filtered;
  const n = rows.reduce((acc, r) => acc + (state.ticked.has(r._key) ? 1 : 0), 0);
  all.checked = rows.length > 0 && n === rows.length;
  all.indeterminate = n > 0 && n < rows.length;
}

function bindTickAll() {
  const all = $("#tick-all");
  if (!all) return;
  all.addEventListener("change", () => {
    for (const r of state.filtered) {
      if (all.checked) state.ticked.add(r._key);
      else state.ticked.delete(r._key);
    }
    renderTable();
    onTickChange({ rerender: false });
  });
}

// Re-rendering the side form on every tick would rebuild the form the contributor is filling in.
function onTickChange({ rerender = true } = {}) {
  // "Selected only" shows the ticked set, so a tick changes the table.
  if (state.selectedOnly) { applyFilters(); renderTable(); }
  const showing = !!$("#multi-edit");
  const wanted = state.ticked.size >= BATCH_MIN;
  // The batch panel shows what the ticked set shares; renderMultiEdit carries over what the contributor already set.
  if (rerender || showing || wanted || state.ticked.size === 1) renderDetail();
}

function refreshTickCount() {
  const n = state.ticked.size;
  const count = $("#multi-count");
  if (count) count.textContent = tn(n, "batch.multi.ticked");
  const apply = $("#multi-apply");
  if (apply) apply.textContent = t("batch.multi.apply", { n });
}

function spacerRow(heightPx) {
  const tr = document.createElement("tr");
  tr.className = "spacer";
  const td = document.createElement("td");
  td.colSpan = 7;
  td.style.height = `${heightPx}px`;
  td.style.padding = "0";
  td.style.border = "none";
  tr.append(td);
  return tr;
}

function bindScroller() {
  let raf = null;
  $("#scroller").addEventListener("scroll", () => {
    // Coalesce scroll events to one render per frame.
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = null;
      renderTable();
    });
  });
}

function renderDetail() {
  const host = $("#detail");
  if (!host) return;
  const resume = $("#batch-show-editor");
  resume.disabled = !state.editing && state.ticked.size === 0;
  resume.textContent = state.ticked.size >= BATCH_MIN ? t("batch.multi.edit", { n: state.ticked.size }) : t("batch.continue");
  if (resume.disabled) $("#panel-advanced").classList.remove("is-editing");
  host.innerHTML = "";
  // Ticked rows take the pane; a single tick is not a batch and gets the ordinary editor.
  if (state.ticked.size >= BATCH_MIN) {
    renderMultiEdit(host);
    return;
  }
  state.multiDraft = state.multiBase = state.multiMixed = null;
  if (state.ticked.size === 1) {
    const [key] = state.ticked;
    if (key !== state.selectedKey && state.index.has(key)) {
      state.selectedKey = key;
      state.editing = deepClone(state.index.get(key));
      renderTable();
    }
  }
  if (!state.editing) {
    host.append(em(t("batch.select_row")));
    return;
  }
  if (!state.editing._isNew && state.buffer.isDeleted(state.editing._key)) {
    renderDeletedDetail(host);
    return;
  }
  const title = state.editing._isNew
    ? t("batch.edit.new")
    : t("batch.edit.title", { id: state.editing.id ?? state.editing.blueprint, name: nameOf(state.editing.id ?? state.editing.blueprint) });
  host.append(elem("h2", {}, title));
  if (state.editing._isNew && !state.editing._pairFrom) host.append(presetPicker());
  if (!state.editing._isNew) {
    const links = elem("p", { class: "detail-links muted" });
    const { id, blueprint } = state.editing;
    if (id != null) links.append(itemLinkAnchor(id, t("batch.edit.uesp", { id })));
    if (blueprint != null) {
      if (id != null) links.append(" - ");
      links.append(itemLinkAnchor(blueprint, t("batch.edit.uesp_recipe", { id: blueprint })));
    }
    host.append(links);
  }
  if (state.editing._pairFrom) {
    host.append(elem("p", { class: "muted" }, t("batch.pair.hint")));
    const original = state.index.get(state.editing._pairFrom);
    const wanted = state.names.english(original.id ?? original.blueprint).toLowerCase().replace(/^(diagram|blueprint|pattern|praxis|formula|design|sketch):\s*/, "");
    const candidates = [...new Set(state.records.filter(r => original.id ? (r.blueprint && !r.id) : r.id)
      .filter(r => {
        const name = state.names.english(r.id ?? r.blueprint).toLowerCase().replace(/^(diagram|blueprint|pattern|praxis|formula|design|sketch):\s*/, "");
        return wanted && name && (name === wanted || (wanted.length >= 5 && (name.includes(wanted) || wanted.includes(name))));
      }).map(r => original.id ? r.blueprint : r.id))].slice(0, 8);
    if (candidates.length) {
      host.append(elem("p", { class: "muted" }, t("batch.pair.matches")));
      for (const id of candidates) {
        const button = elem("button", { class: "btn-mini", type: "button" }, `${nameOf(id)} #${id}`);
        button.addEventListener("click", () => {
          state.editing[original.id ? "blueprint" : "id"] = id;
          renderDetail();
        });
        host.append(button);
      }
    }
  }

  if (state.editing._moveFrom) renderFolioPicker(host);

  // The form mutates state.editing in place. A source.type change moves the record to another file, and live findings are refreshed in place: rebuilding the form mid-keystroke takes the focus with it.
  let formEl = null;
  let discardBtn = null;
  // Against the stored record, not the draft as rendered: a re-render keeps a dirty draft.
  const stored = state.selectedKey ? JSON.stringify(clean(state.index.get(state.selectedKey))) : null;
  const unchanged = () => JSON.stringify(clean(state.editing)) === stored;
  const onChange = () => {
    if (discardBtn) discardBtn.disabled = unchanged();
    state.editing._category = deriveCategory(state.editing, state.editing._category);
    formEl?.refreshFindings?.(editingFindings());
  };
  // The id is editable only on a new record: an update line for a changed id is addressed to the new id and silently edits another item's record. `idPrefix` keeps DOM ids from colliding with a quick-edit modal open over it.
  formEl = renderForm(state.editing, state.enums, onChange, {
    records: withoutDeleted(state.records, state.buffer),
    allowIdEdit: !!state.editing._isNew,
    // Puts the raw schema path in each label's title.
    partition: "open",
    // A new record has nothing to disclose progressively, so the expander would hold the whole form - unless a preset already picked the fields that matter.
    expanderOpen: (!!state.editing._isNew && !state.editing._preset) || detailExpanderOpen(),
    hideContainerKind: !!state.editing._preset,
    onExpanderToggle: state.editing._isNew ? null : rememberDetailExpander,
    idPrefix: "adv",
    findings: editingFindings(),
    onPair: state.editing._isNew ? null : () => pairRecord(state.editing._key),
    onFolio: state.editing._isNew ? null : () => moveToFolio(state.editing._key),
  });
  host.append(formEl);

  // Where a blocked save says what to do about it; no dialogs.
  host.append(elem("div", { class: "detail-message", id: "detail-message" }));

  const saveBtn = elem("button", { class: "btn-primary" }, t("batch.save"));
  saveBtn.addEventListener("click", () => commitEdit());
  discardBtn = elem("button", {}, t("batch.discard"));
  discardBtn.disabled = unchanged();
  discardBtn.addEventListener("click", () => {
    state.editing = state.selectedKey
      ? deepClone(state.index.get(state.selectedKey))
      : null;
    renderDetail();
  });
  let deleteBtn = null;
  if (!state.editing._isNew) {
    deleteBtn = elem("button", { class: "btn-danger" }, t("batch.delete"));
    deleteBtn.addEventListener("click", () => confirmDelete());
  }
  const row = elem("div", { class: "form-actions" }, saveBtn, discardBtn);
  if (deleteBtn) row.append(deleteBtn);
  host.append(row);
}

// Batch edit: the ticked records' agreed values fill the draft and disagreements show MIXED; applying writes only the paths moved off that draft, so an untouched control changes nothing on any record.
const BATCH_MIN = 2;

function getPath(rec, path) {
  const [a, b] = path.split(".");
  return b === undefined ? rec[a] : rec[a]?.[b];
}

function setPath(rec, path, value) {
  const [a, b] = path.split(".");
  const holder = b === undefined ? rec : (rec[a] ??= {});
  const key = b === undefined ? a : b;
  if (value === undefined) delete holder[key];
  else holder[key] = deepClone(value);
}

function batchPaths(...recs) {
  const keys = new Set();
  for (const r of recs) for (const k of Object.keys(r?.source || {})) keys.add(k);
  keys.delete("type");
  return ["source.type", ...[...keys].map((k) => `source.${k}`), "cost", "availability.version",
    "availability.last_seen", "notes"];
}

function batchBaseline(records) {
  const draft = { id: null, source: {}, cost: [], availability: {} };
  const mixed = new Set();
  for (const path of batchPaths(...records)) {
    const values = records.map((r) => getPath(r, path));
    const same = values.every((v) => JSON.stringify(v) === JSON.stringify(values[0]));
    if (same) setPath(draft, path, values[0]);
    else {
      mixed.add(path);
      // A price has no one-value mixed symbol: it starts empty, and an empty amount is not a change.
      setPath(draft, path, path === "cost" ? [] : MIXED);
    }
  }
  return { draft, mixed };
}

function batchTouched(draft, base) {
  return batchPaths(draft, base).filter((p) =>
    JSON.stringify(getPath(draft, p)) !== JSON.stringify(getPath(base, p)));
}

function renderMultiEdit(host) {
  const records = [...state.ticked].map((k) => state.index.get(k)).filter(Boolean);
  const { draft, mixed } = batchBaseline(records);
  // A tick changed while the panel is open: start from what the new set shares and keep what the contributor already changed.
  if (state.multiDraft && state.multiBase) {
    for (const p of batchTouched(state.multiDraft, state.multiBase)) {
      setPath(draft, p, getPath(state.multiDraft, p));
    }
  }
  state.multiBase = batchBaseline(records).draft;
  state.multiDraft = draft;
  state.multiMixed = mixed;

  host.append(elem("h2", {}, t("batch.multi.title")));
  const count = elem("p", { class: "muted", id: "multi-count" });
  host.append(count);
  host.append(em(t("batch.multi.hint")));

  host.append(renderForm(draft, state.enums, () => {}, {
    partition: "open",
    batch: true,
    mixed,
    idPrefix: "multi",
    expanderOpen: detailExpanderOpen(),
    onExpanderToggle: rememberDetailExpander,
  }));

  host.append(elem("div", { class: "detail-message", id: "multi-message" }));

  const apply = elem("button", { class: "btn-primary", id: "multi-apply" });
  apply.addEventListener("click", () => applyMultiEdit());
  const clear = elem("button", {}, t("batch.multi.untick"));
  clear.addEventListener("click", () => {
    state.ticked.clear();
    renderTable();
    renderDetail();
  });
  host.append(elem("div", { class: "form-actions", id: "multi-edit" }, apply, clear));
  refreshTickCount();
}

// Per record, the same rules as commitEdit(): the validator gates it, an exact (id, source) twin blocks it, and the diff line is addressed to the file the row is in.
function applyMultiEdit() {
  const draft = state.multiDraft;
  const touched = batchTouched(draft, state.multiBase)
    .filter((p) => getPath(draft, p) !== MIXED);
  let applied = 0, unchanged = 0, duplicate = 0;
  const invalid = [];
  for (const key of [...state.ticked]) {
    const live = state.index.get(key);
    if (!live || state.buffer.isDeleted(key)) continue;
    const before = clean(live);
    const after = deepClone(before);
    for (const p of touched) setPath(after, p, getPath(draft, p));
    if (touched.includes("source.type") && after.source.type === "ignored") {
      after.source = { type: "ignored" };
      after.cost = [];
    }
    if (JSON.stringify(before) === JSON.stringify(after)) {
      unchanged++;
      continue;
    }
    const { errors } = validateRecord(after, state.enums);
    if (errors.length) {
      invalid.push(messageFor(errors[0]));
      continue;
    }
    const { exact } = findDuplicateRecord(
      after.id, deriveCategory(after), after.source, state.records, key, after.blueprint);
    if (exact) { duplicate++; continue; }
    state.buffer.update(key, before, after, live._category);
    for (const k of Object.keys(before)) if (!(k in after)) delete live[k];
    Object.assign(live, after);
    live._category = deriveCategory(after, live._category);
    applied++;
  }

  const parts = [];
  if (applied) parts.push(t("batch.multi.saved", { changes: changeCountText(applied) }));
  if (unchanged) parts.push(t("batch.multi.unchanged", { n: unchanged }));
  if (duplicate) parts.push(t("batch.multi.duplicate", { n: duplicate }));
  if (invalid.length) parts.push(t("batch.multi.invalid", { n: invalid.length, problem: invalid[0] }));
  if (applied) renderDetail();
  const host = $("#multi-message");
  if (host) {
    host.innerHTML = "";
    host.className = "detail-message " +
      (applied ? "dm-ok" : (invalid.length || duplicate ? "dm-warn" : "dm-error"));
    host.append(elem("p", {}, parts.length ? parts.join(". ") + "." : t("batch.multi.nothing")));
  }
  if (applied) {
    applyFilters();
    renderTable();
    renderFooter();
  }
}

function formMessage(text, level = "error") {
  const host = $("#detail-message");
  if (!host) return;
  host.innerHTML = "";
  host.className = `detail-message dm-${level}`;
  if (text) host.append(elem("p", {}, text));
}

// A deleted row is not editable: an edit would have to either cancel the delete or be lost with it.
function renderDeletedDetail(host) {
  const rec = state.editing;
  host.append(elem("h2", {}, t("batch.deleted.title", { id: rec.id ?? rec.blueprint, name: nameOf(rec.id ?? rec.blueprint) })));
  host.append(elem("p", {}, t("batch.deleted.hint", { record: recordLocator(rec) })));
  const undo = elem("button", {}, t("batch.deleted.undo"));
  undo.addEventListener("click", () => {
    state.buffer.entries.delete(rec._key);
    state.buffer.changed();
    renderAfterBufferChange();
  });
  host.append(elem("div", { class: "form-actions" }, undo));
}

function renderAfterBufferChange() {
  applyFilters();
  renderTable();
  renderDetail();
  renderFooter();
}

// The delete line carries an id and a filename and no payload, so the question quotes the record: "which one?" cannot be answered afterwards.
function confirmDelete() {
  const live = state.index.get(state.selectedKey);
  if (!live) return;
  // The live record carries any pending edit, so the question describes the buffer's `before` (the file's version, which the delete line states); the row's key and category still come from the live record.
  const orig = state.buffer.entries.get(state.selectedKey)?.before || live;
  const host = $("#detail-message");
  if (!host) return;
  host.innerHTML = "";
  host.className = "detail-message dm-warn";
  host.append(elem("p", {}, t("batch.delete.ask", {
    record: recordLocator(orig), name: nameOf(orig.id) || t("common.no_name"), id: orig.id, price: formatCost(orig.cost) })));
  const yes = elem("button", { class: "btn-danger" }, t("lists.delete.yes"));
  const no = elem("button", {}, t("lists.keep"));
  yes.addEventListener("click", () => {
    const kept = deleteRecord(live);
    state.editing = kept ? deepClone(live) : null;
    if (!kept) state.selectedKey = null;
    renderAfterBufferChange();
  });
  no.addEventListener("click", () => formMessage(""));
  host.append(elem("div", { class: "form-actions" }, yes, no));
}

// Returns false when the row was only ever a pending add, which leaves nothing to strike through.
function deleteRecord(live) {
  const pending = state.buffer.entries.get(live._key);
  const orig = clean(pending?.before || live);
  state.buffer.delete(live._key, orig, live._category);
  if (pending?.op === "add") {
    state.records.splice(state.records.indexOf(live), 1);
    state.index.delete(live._key);
    return false;
  }
  // The struck-through row shows what the delete line removes: the file's version, not a discarded edit.
  mirror(live, orig);
  return true;
}

// What a paired record replaces: the row it was started from, and any unconfirmed record for either of its ids, since a rumour answers for both.
function pairReplaced(pair, fromKey) {
  const ids = [pair.id, pair.blueprint].filter(Number.isInteger);
  return liveRecords().filter((r) => r._key === fromKey
    || (pair.source?.type !== "rumour" && r.source?.type === "rumour"
      && (ids.includes(r.id) || ids.includes(r.blueprint))));
}

// The one way this app names which record of an item is meant; the quick-edit header, the change list and the delete confirmation all read it.
// A value the type label already names is dropped: there is one luxury vendor.
function recordLocator(record) {
  const type = record?.source?.type;
  const label = type ? sourceTypeLabel(type) : t("batch.no_source");
  const parts = sourceDetail(record?.source).parts
    .filter((v) => v && !label.includes(v));
  return parts.length ? `${label} - ${parts.join(" · ")}` : label;
}

// Findings are stated at the field they are about. validateRecord omits the same-id-different-source warning (the normal multi-source case), so it is added here, addressed to `id`.
// Rows with a pending delete are still listed but are no longer another record of the item.
function liveRecords() {
  return withoutDeleted(state.records, state.buffer);
}

// A paired record is checked against the records that remain once it has replaced its predecessors.
function recordsBesides(e) {
  const from = e?._pairFrom ?? e?._moveFrom;
  if (!from) return liveRecords();
  const replaced = new Set(pairReplaced(e, from));
  return liveRecords().filter((r) => !replaced.has(r));
}

function editingFindings() {
  const { errors, warnings } = validateRecord(state.editing, state.enums, recordsBesides(state.editing));
  if (!Number.isInteger(state.editing.id)) return { errors, warnings };
  const { sameId } = findDuplicateRecord(
    state.editing.id, state.editing._category, state.editing.source, recordsBesides(state.editing),
    state.editing._isNew ? null : state.editing._key,
  );
  if (sameId.length) {
    warnings.push({
      level: "warning", field: "id", code: "same_id_other_source",
      message: t("batch.warn.same_id", { id: state.editing.id, n: sameId.length, file: state.editing._category }),
    });
  }
  return { errors, warnings };
}

function commitEdit() {
  const e = state.editing;
  if (e._isNew && e.source?.type !== "ignored" && isIgnoredItem(e, state.records)) {
    formMessage(t("finding.ignored_item"));
    return;
  }
  // The data file is derived from source.type on every save, so a type change here is a file change.
  e._category = deriveCategory(e, e._category || state.categories[0]);
  formMessage("");
  if (!Number.isInteger(e.id) && !Number.isInteger(e.blueprint)) {
    formMessage(t("batch.error.no_id"));
    return;
  }
  const { errors } = validateRecord(e, state.enums, recordsBesides(e));
  if (errors.length) {
    formMessage(
      t("batch.error.invalid", { problems: errors.map((f) => messageFor(f)).join(" ") }),
    );
    return;
  }
  // Block only a byte-identical (id, source) record; the same id with a different source is a legitimate second record.
  const { exact } = findDuplicateRecord(
    e.id, e._category, e.source, recordsBesides(e), e._isNew ? null : e._key, e.blueprint,
  );
  if (exact) {
    formMessage(
      t("batch.error.duplicate", { record: recordLocator(exact) }),
    );
    return;
  }
  if (e._isNew) {
    if (e._pairFrom && (!e.id || !e.blueprint)) {
      formMessage(t("batch.error.pair_ids"));
      return;
    }
    let folio = null;
    if (e._moveFrom) {
      folio = newFolioRecord(e);
      if (typeof folio === "string") {
        formMessage(folio);
        return;
      }
    }
    const noteError = saveNoteDefinition(e, state);
    if (noteError) { formMessage(noteError); return; }
    const clone = deepClone(e);
    delete clone._isNew;
    delete clone._pairFrom;
    delete clone._moveFrom;
    delete clone._newFolio;
    const from = e._pairFrom ?? e._moveFrom;
    const replaced = from ? pairReplaced(clone, from) : [];
    for (const r of replaced) deleteRecord(r);
    // The folio goes in first, so its contents never point at a container the change list does not have.
    if (folio) {
      state.buffer.add(folio._key, clean(folio), folio._category);
      state.records.push(folio);
      state.index.set(folio._key, folio);
    }
    state.buffer.add(clone._key, clean(clone), clone._category);
    state.records.push(clone);
    state.index.set(clone._key, clone);
    state.selectedKey = clone._key;
    state.editing = deepClone(clone);
    // The next "+ Add new" starts from this one's choices. Amounts are not carried: a price belongs to one item.
    if (!from && !folio) {
      state.lastAdded = {
        source: deepClone(clone.source),
        cost: clone.cost.map((c) => ({ currency: c.currency })),
        version: clone.availability.version,
        preset: e._preset,
      };
    }
  } else {
    const before = state.index.get(state.selectedKey);
    const noteError = saveNoteDefinition(e, state);
    if (noteError) { formMessage(noteError); return; }
    const after = deepClone(e);
    // Addressed to the file the row is in; the serializer emits delete + add for a source change.
    state.buffer.update(e._key, clean(before), clean(after), before._category);
    mirror(before, after);
  }
  applyFilters();
  renderTable();
  renderDetail();
  renderFooter();
  formMessage(t("batch.saved", { changes: changeCountText() }), "ok");
}

function changeCountText(n = state.buffer.size()) {
  return tn(n, "common.count_changes");
}

// Batch import

function bindBatchImport() {
  $("#btn-add-dump").addEventListener("click", () => {
    const panel = $("#adv-import");
    panel.hidden = !panel.hidden;
    $("#btn-add-dump").setAttribute("aria-expanded", String(!panel.hidden));
    if (!panel.hidden) $("#adv-import-paste").focus();
  });
  $("#adv-import-run").addEventListener("click", () => runBatchImport());
  // Batch edit renders on first visit, which can be after a restore that did not fit.
  if (unrestoredDiff) {
    $("#adv-import-paste").value = unrestoredDiff;
    $("#adv-import").hidden = false;
  }
  $("#adv-import-clear").addEventListener("click", () => {
    $("#adv-import-paste").value = "";
    $("#adv-import-status").textContent = "";
    showImportReport();
  });
}

function hasUsableSource(rec) {
  return !!(rec && rec.source && typeof rec.source === "object"
            && typeof rec.source.type === "string" && rec.source.type);
}

// A record's file is its own source.type, never a carried `_category`; `fallback` applies only when source.type is absent, which fails validation anyway.
function deriveCategory(rec, fallback) {
  return hasUsableSource(rec) ? rec.source.type : fallback;
}

// A sourceless import of a known id is a real error; of an unknown id, the rumour-fallback case.
function idKnownAnywhere(id) {
  if (!Number.isInteger(id)) return false;
  for (const r of state.records) {
    if (r.id === id) return true;
  }
  return false;
}

// A dump is discovery lines and a record paste is JSONL; both open with `{`.
function looksLikeJSONL(text) {
  for (const ln of String(text).split(/\r?\n/)) {
    const t = ln.trim();
    if (!t) continue;
    return t.startsWith("{");
  }
  return false;
}

// Each problem is shown with its line and item, so the contributor can act on it without opening the console.
function showImportReport(errorLines = [], warnLines = []) {
  $("#adv-import-report").replaceChildren(
    ...errorLines.map((t) => elem("li", { class: "v-error" }, t)),
    ...warnLines.map((t) => elem("li", { class: "v-warning" }, t)));
}

// A trader line for a catalogued item, as `offerPlan` attributes it: the dump's price and gate go into the one record of its currency through the change list, replacing what differs and keeping what the dump does not bring; an offer no record states becomes a new record when its currency names the trader type, else a warning.
function offerToCatalogue(c, warnLines, counts, typeSets) {
  const id = c.record.id;
  const lives = state.records.filter((r) => r.id === id && !state.buffer.isDeleted(r._key));
  if (!lives.length) return;
  const item = lives.map(clean);
  const where = t("import.where", { line: c.lineNo, id });
  const offered = `${c.offer.amount} ${c.offer.currency}`;
  const plan = offerPlan(item, c.offer, typeSets, state.enums.source_type_contracts);
  if (plan.kind === "several") warnLines.push(`${where}: ${t("import.offer.several", { offer: offered, n: plan.count, currency: c.offer.currency })}`);
  if (plan.kind === "unrecorded") warnLines.push(`${where}: ${t("import.offer.unrecorded", { offer: offered })}`);
  if (plan.kind === "add") {
    const type = plan.record.source.type;
    const key = newKey(type);
    state.buffer.add(key, plan.record, type);
    const live = { ...plan.record, _category: type, _key: key };
    state.records.push(live);
    state.index.set(key, live);
    counts.added++;
  }
  if (plan.kind === "apply") {
    const live = lives[item.indexOf(plan.target)];
    const { record, changed, replaced } = plan;
    if (!changed) return;
    state.buffer.update(live._key, clean(live), record, live._category);
    mirror(live, record);
    if (replaced.length) {
      counts.replaced++;
      warnLines.push(`${where}: ${t("import.offer.replaced", { fields: replaced.join(", ") })}`);
    } else {
      counts.filled++;
    }
  }
}

// What an item-details change is measured against: the names file and the metadata row as published.
function publishedItem(id) {
  return { name: state.names?.base[id] ?? null, meta: referenceData.publishedMeta(id) };
}

// A list of ids the game no longer knows, from FurCDev's "Detect deleted": shows what would go and deletes nothing until confirmed.
// A record goes with its furnishing id, and with its blueprint only when it names no furnishing; a record whose furnishing the list does not name is kept.
function reviewMissingIds({ ids, other }, status) {
  if (other || !ids.length) {
    status.textContent = other ? t("import.missing.refused", { n: other }) : t("import.missing.none");
    showImportReport();
    return;
  }
  const listed = new Set(ids);
  const live = liveRecords();
  const named = (id) => nameOf(id) || t("common.no_name");
  const doomed = [];
  const lines = [];
  const warnLines = [];
  const unknown = [];
  for (const id of ids) {
    const own = live.filter((r) => (r.id ?? r.blueprint) === id);
    const makes = live.filter((r) => r.blueprint === id && r.id != null);
    const ignored = own.filter((r) => r.source?.type === "ignored");
    const plain = own.filter((r) => r.source?.type !== "ignored");
    doomed.push(...own);
    if (ignored.length) lines.push(t("import.missing.ignored", { id, name: named(id) }));
    if (plain.length) lines.push(t("import.missing.delete", { id, name: named(id), records: plain.map(recordLocator).join("; ") }));
    for (const r of makes) {
      const values = { id, item: r.id, name: named(r.id), record: recordLocator(r) };
      if (listed.has(r.id)) lines.push(t("import.missing.blueprint_gone", values));
      else warnLines.push(t("import.missing.blueprint_kept", values));
    }
    if (!own.length && !makes.length) {
      if (state.records.some((r) => r.id === id || r.blueprint === id)) lines.push(t("import.missing.pending", { id, name: named(id) }));
      else unknown.push(id);
    }
  }
  if (unknown.length) warnLines.push(t("import.missing.unknown", { ids: unknown.join(", ") }));
  showImportReport([], warnLines);
  $("#adv-import-report").prepend(...lines.map((line) => elem("li", {}, line)));
  if (!doomed.length) {
    status.textContent = t("import.missing.nothing", { ids: ids.length });
    return;
  }
  const yes = elem("button", { class: "btn-danger" }, t("import.missing.confirm", { n: doomed.length }));
  const no = elem("button", {}, t("import.missing.keep"));
  yes.addEventListener("click", () => {
    // The change list may have moved on while the review stood there.
    const still = doomed.filter((r) => state.index.get(r._key) === r && !state.buffer.isDeleted(r._key));
    for (const r of still) {
      const kept = deleteRecord(r);
      if (r._key !== state.selectedKey) continue;
      state.editing = kept ? deepClone(r) : null;
      if (!kept) state.selectedKey = null;
    }
    renderAfterBufferChange();
    status.textContent = t("import.missing.done", { n: still.length });
  });
  no.addEventListener("click", () => {
    status.textContent = t("import.missing.kept");
    showImportReport();
  });
  status.replaceChildren(t("import.missing.status", { ids: ids.length, n: doomed.length }), " ", yes, " ", no);
}

async function runBatchImport() {
  const text = $("#adv-import-paste").value;
  const status = $("#adv-import-status");
  let diff;
  try {
    diff = readDiff(text);
  } catch (err) {
    status.textContent = t("import.diff.refused", { error: err.message });
    return;
  }
  if (diff) {
    importDiff(diff.lines, status, diff.complete);
    return;
  }
  const missing = parseMissingIds(text);
  if (missing) {
    reviewMissingIds(missing, status);
    return;
  }
  const targetCat = "";
  let knownDiscoveries = 0;

  let candidates;
  const parseErrors = [];
  const unfinished = new Set();
  const notFurniture = new Set();
  if (looksLikeJSONL(text)) {
    candidates = [];
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i].trim();
      if (!raw) continue;
      let obj;
      try {
        obj = JSON.parse(raw);
      } catch (err) {
        parseErrors.push({ lineNo: i + 1, message: t("import.error.json", { error: err.message }) });
        continue;
      }
      if (obj?.format !== undefined) {
        try {
          const discovery = parseDiscovery(obj);
          candidates.push({ ...discovery, category: "rumour", sourceName: null, lineNo: i + 1 });
        } catch (err) {
          if (err.code === "UNFINALISED_FURNISHING") unfinished.add(obj.record.id);
          else if (err.code === "NOT_FURNITURE") notFurniture.add(obj.record.id);
          else parseErrors.push({ lineNo: i + 1, message: err.message.startsWith("item ") ? err.message : `item ${obj?.record?.id ?? obj?.meta?.id ?? "?"}: ${err.message}` });
        }
        continue;
      }
      if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
        parseErrors.push({ lineNo: i + 1, message: t("import.error.not_record") });
        continue;
      }
      const cat = deriveCategory(obj, targetCat);
      candidates.push({ record: obj, category: cat, sourceName: null, lineNo: i + 1 });
    }
  } else {
    status.textContent = t("import.status.not_a_dump");
    return;
  }

  if (candidates.length === 0 && parseErrors.length === 0 && unfinished.size === 0 && notFurniture.size === 0) {
    status.textContent = t("import.status.nothing");
    return;
  }

  // A discovery of a catalogued furnishing is a details refresh, compared against its published metadata, so those shards must be in first.
  // An item added in this session is not published yet, so a repeat discovery of it is still a skip.
  const published = (id) => state.records.some((r) => r.id === id && state.buffer.entries.get(r._key)?.op !== "add");
  const refreshable = (c) => c.reference && discoveryKnown(c.record, state.records) && published(c.record.id);
  const refreshIds = candidates.filter(refreshable).map((c) => c.record.id);
  if (refreshIds.length) {
    status.textContent = t("import.status.loading");
    await referenceData.loadMeta(refreshIds);
  }

  let imported = 0;
  let updated = 0;
  let ignored = 0;
  let refreshed = 0;
  let current = 0;
  let rumoured = 0;
  let asRecipe = 0;
  let typed = 0;
  let pricedRumours = 0;
  let foreignNames = 0;
  const offerCount = { filled: 0, replaced: 0, added: 0 };
  const currencyTypes = offerTypes(state.records);
  const typeSets = offerTypeSets(state.records);
  const warnLines = unfinished.size
    ? [t("import.warn.unfinished", { ids: [...unfinished].join(", ") })]
    : [];
  if (notFurniture.size) {
    warnLines.push(t("import.warn.not_furniture", { ids: [...notFurniture].join(", ") }));
  }
  const errorLines = [...parseErrors.map((e) => t("import.error.line", { line: e.lineNo, error: e.message }))];

  for (const c of candidates) {
    let rec = c.record;
    if (rec.source?.type !== "ignored" && isIgnoredItem(rec, state.records)) {
      ignored++;
      continue;
    }
    if (c.offer) offerToCatalogue(c, warnLines, offerCount, typeSets);
    if (c.reference && c.reference.locale !== referenceData.metaLocale && c.reference.meta.name !== (state.names?.base[rec.id] ?? null)) foreignNames++;
    // A discovery line for a catalogued furnishing becomes an item-details change when it says something the published data does not.
    if (refreshable(c)) {
      const queued = state.buffer.entries.get(`item:${rec.id}`)?.reference;
      if (JSON.stringify(queued?.meta) !== JSON.stringify(c.reference.meta)
          && itemDetailsChanges(c.reference, publishedItem(rec.id), referenceData.metaLocale).length) {
        applyItemDetails({ id: rec.id, reference: c.reference, previous: publishedItem(rec.id) }, state, referenceData);
        refreshed++;
      } else {
        current++;
      }
      continue;
    }
    if (c.reference && discoveryKnown(rec, state.records)) {
      knownDiscoveries++;
      continue;
    }
    if (c.reference) {
      const recipe = discoveryAsRecipe(rec, state.records);
      if (recipe !== rec) {
        rec = recipe;
        c.category = "recipe";
        asRecipe++;
      }
    }
    const where = t("import.where", { line: c.lineNo, id: rec.id ?? "?" });
    const fromOffer = c.reference && rec.source?.type === "rumour"
      && recordFromOffer(rec, c.offer, currencyTypes, state.enums.source_type_contracts);
    if (fromOffer) {
      rec = fromOffer;
      c.category = fromOffer.source.type;
      if (c.category === "rumour") pricedRumours++;
      else typed++;
    }

    if (Number.isInteger(rec.id) && c.sourceName) {
      state.names.addOverride(rec.id, c.sourceName);
    }

    // Only a genuinely unknown id falls back to a rumour record; a known id with a missing source is a real input error and fails validation below.
    if (Number.isInteger(rec.id) && !hasUsableSource(rec)
        && !idKnownAnywhere(rec.id)) {
      rec = {
        id: rec.id,
        source: { type: "rumour" },
        cost: [],
        availability: {
          version: rec.availability?.version || "NONE",
        },
      };
      c.category = "rumour";
      c.rumourFallback = true;
      warnLines.push(`${where}: ${t("import.warn.rumour")}`);
    }

    if (!c.category) {
      errorLines.push(`${where}: ${t("import.error.no_category")}`);
      continue;
    }

    const { errors, warnings } = validateRecord(rec, state.enums);
    // A record typed from its price lacks the trader by design: imported, and blocked from sending until the contributor picks it.
    const blocking = fromOffer ? errors.filter((f) => f.code !== "required_field_missing") : errors;
    if (blocking.length) {
      errorLines.push(`${where}: ${blocking.map((f) => messageFor(f)).join(" ")}`);
      continue;
    }
    if (blocking.length !== errors.length) warnLines.push(`${where}: ${t("import.warn.typed", { kind: sourceTypeLabel(rec.source.type), currency: rec.cost[0]?.currency, problems: errors.map((f) => messageFor(f)).join(" ") })}`);
    for (const w of warnings) warnLines.push(`${where}: ${messageFor(w)}`);
    // Imported anyway: the row turns red and the change cannot be sent until it is fixed in the form.
    const clash = rumourClash(rec, state.records);
    if (clash) warnLines.push(`${where}: ${messageFor(clash)}`);

    // An exact (id, source) match re-states that record as an update; a same-id-different-source paste is a new record. Never a hard block here.
    const { exact: existing } = findDuplicateRecord(
      rec.id, c.category, rec.source, state.records, undefined, rec.blueprint);
    let cleanRec = clean(rec);
    if (existing) {
      // A field the pasted line leaves out stays as it is; removing one is done in the form.
      cleanRec = { ...clean(existing), ...cleanRec };
      state.buffer.update(existing._key, clean(existing), cleanRec, c.category);
      Object.assign(existing, cleanRec);
      updated++;
    } else {
      const key = newKey(c.category);
      const live = { ...cleanRec, _category: c.category, _key: key };
      state.buffer.add(key, cleanRec, c.category);
      if (c.reference) {
        state.buffer.references.set(key, c.reference);
        referenceData.addDiscovery(c.reference.meta, rec.blueprint);
        state.names.addOverride(rec.id, c.reference.meta.name);
        if (rec.blueprint) state.names.addOverride(rec.blueprint, c.reference.meta.name);
      }
      state.records.push(live);
      state.index.set(key, live);
      imported++;
      if (c.rumourFallback) rumoured++;
    }
  }

  const parts = [t("import.report.added", { n: imported }), t("import.report.updated", { n: updated })];
  if (ignored) parts.push(t("import.report.ignored", { n: ignored }));
  if (notFurniture.size) parts.push(t("import.report.not_furniture", { n: notFurniture.size }));
  if (knownDiscoveries) parts.push(t("import.report.known", { n: knownDiscoveries }));
  if (refreshed) parts.push(t("import.report.refreshed", { n: refreshed }));
  if (current) parts.push(t("import.report.current", { n: current }));
  if (rumoured) parts.push(t("import.report.rumoured", { n: rumoured, kind: sourceTypeLabel("rumour") }));
  if (typed) parts.push(t("import.report.typed", { n: typed }));
  if (pricedRumours) parts.push(t("import.report.priced_rumours", { n: pricedRumours }));
  if (offerCount.filled) parts.push(t("import.report.offer_filled", { n: offerCount.filled }));
  if (offerCount.replaced) parts.push(t("import.report.offer_replaced", { n: offerCount.replaced }));
  if (offerCount.added) parts.push(t("import.report.offer_added", { n: offerCount.added }));
  if (foreignNames) parts.push(t("import.report.foreign_names", { n: foreignNames }));
  if (asRecipe) parts.push(t("import.report.as_recipe", { n: asRecipe, kind: sourceTypeLabel("recipe") }));
  if (warnLines.length) parts.push(t("import.report.warnings", { n: warnLines.length }));
  if (errorLines.length) parts.push(t("import.report.errors", { n: errorLines.length }));
  status.textContent = parts.join(" · ") + ".";
  showImportReport(errorLines, warnLines);

  if (imported > 0 || updated > 0 || refreshed > 0 || offerCount.filled + offerCount.replaced + offerCount.added > 0) {
    state.changedOnly = true;
    const cb = $("#filter-changed");
    if (cb) cb.checked = true;
    refilter();
    renderFooter();
  }
}

// Name lines are compared against the names of their own language, which load on demand
function loadNameLocales(lines) {
  const locales = new Set(lines.filter(({ line }) => line.op === "name").map(({ line }) => line.locale));
  const texts = new Set(lines.filter(({ line }) => line.op === "text").map(({ line }) => line.locale));
  return Promise.all([...[...locales].map((l) => referenceData.loadTranslation(l)), ...[...texts].map(loadInterfaceTranslation)]);
}

// A pasted contribution diff replays into the change list all or nothing, so its change list is exactly the issue's
async function importDiff(lines, status, complete) {
  if (state.buffer.size()) {
    status.textContent = t("import.diff.pending", { changes: changeCountText() });
    return;
  }
  await loadNameLocales(lines);
  await loadItemMeta(lines);
  const { steps, errors, warnings } = planDiff(lines, {
    records: state.records, enums: state.enums,
    publishedName: (kind, id, locale) => referenceData.publishedName(kind, id, locale),
    publishedItem, metaLocale: referenceData.metaLocale,
  });
  if (errors.length) {
    status.textContent = `${t("import.diff.errors")} ${errors.slice(0, 3).join("; ")}`
      + (errors.length > 3 ? ` ${t("import.diff.more", { n: errors.length - 3 })}` : "");
    console.warn("diff import - errors:", errors);
    return;
  }
  applySteps(steps, state, referenceData);
  status.textContent = t("import.diff.loaded", { changes: changeCountText() })
    + (complete ? "" : ` ${t("import.diff.incomplete")}`)
    + (warnings.length ? ` ${warnings.join("; ")}.` : "");
  state.changedOnly = true;
  const cb = $("#filter-changed");
  if (cb) cb.checked = true;
  refilter();
  renderFooter();
}

function loadItemMeta(lines) {
  const ids = lines.filter(({ line }) => line.op === "item").map(({ line }) => line.id);
  return ids.length ? referenceData.loadMeta(ids) : Promise.resolve();
}

// Unsent changes survive a reload or a closed tab: the buffer is kept as the diff lines an issue would carry, and replayed on the next visit through the same import a pasted issue uses.
const PENDING_KEY = "furcat-pending-v1";
// A saved diff the catalogue no longer accepts is moved here, never dropped.
const PENDING_UNRESTORED_KEY = "furcat-pending-unrestored-v1";
let pendingTimer = null;
let pendingOff = false;
let unrestoredDiff = "";

function schedulePendingSave() {
  clearTimeout(pendingTimer);
  pendingTimer = setTimeout(savePending, 300);
}

function savePending() {
  clearTimeout(pendingTimer);
  if (pendingOff) return;
  const diff = state.buffer.size() ? serialiseDiff(state.buffer) : "";
  const write = () => {
    if (diff) localStorage.setItem(PENDING_KEY, JSON.stringify({ savedAt: new Date().toISOString(), diff }));
    else localStorage.removeItem(PENDING_KEY);
  };
  try {
    write();
  } catch (_) {
    // Out of space: cached icons can be fetched again, unsent work cannot.
    try {
      clearIconCache();
      write();
    } catch (_) {
      $("#pending-restore").textContent = t("send.cannot_keep");
    }
  }
}

async function restorePending() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(PENDING_KEY) || "null");
  } catch (_) {
    return;
  }
  if (!saved?.diff) return;
  const note = $("#pending-restore");
  const when = new Date(saved.savedAt).toLocaleString();
  try {
    const { lines } = readDiff(saved.diff);
    await loadNameLocales(lines);
    await loadItemMeta(lines);
    const { steps, errors } = planDiff(lines, {
      records: state.records, enums: state.enums,
      publishedName: (kind, id, locale) => referenceData.publishedName(kind, id, locale),
      publishedItem, metaLocale: referenceData.metaLocale,
    });
    if (errors.length) throw new Error(errors.slice(0, 3).join("; "));
    applySteps(steps, state, referenceData);
    if (state.buffer.size()) {
      note.textContent = t("send.restored", { changes: changeCountText(), when });
    } else {
      // Every saved change is in the published data by now
      localStorage.removeItem(PENDING_KEY);
      note.textContent = t("send.restored_published", { when });
    }
  } catch (err) {
    try {
      localStorage.setItem(PENDING_UNRESTORED_KEY, localStorage.getItem(PENDING_KEY));
      localStorage.removeItem(PENDING_KEY);
    } catch (_) { /* kept under the old key, tried again next visit */ }
    unrestoredDiff = saved.diff;
    const paste = $("#adv-import-paste");
    if (paste) {
      paste.value = saved.diff;
      $("#adv-import").hidden = false;
    }
    note.textContent = t("send.unrestored", { when, error: err.message });
    console.warn("pending changes not restored:", err);
  }
  applyFilters();
  renderTable();
  renderFooter();
}

// Every buffer change drops the cached findings; the table asks for them on every scroll frame.
let findingsCache = null;
function bufferFindings() {
  findingsCache ??= validateBuffer(state.buffer, state.enums, state.records);
  return findingsCache;
}

// Shared footer + submit modal
function renderFooter() {
  const n = state.buffer.size();
  let txt = n === 0 ? t("send.nothing") : t("send.ready", { changes: changeCountText(n) });
  $("#pending-count").textContent = txt;
  $("#btn-submit").hidden = n === 0;
  $("#btn-submit").disabled = n === 0;
  renderChangedCount();
}

// Counts the loaded rows the filter would leave, not buffer.size(), which also counts entries with no loaded row behind them. Blank at zero.
function renderChangedCount() {
  const el = $("#changed-count");
  if (!el) return;             // advanced panel not yet rendered
  const n = state.records.reduce(
    (acc, r) => acc + (state.buffer.entries.has(r._key) ? 1 : 0), 0);
  el.textContent = n === 0 ? "" : `(${n})`;
}

function bindSubmit() {
  $("#btn-submit").addEventListener("click", () => openSubmitModal());
  $("#modal-close").addEventListener("click", () => closeSubmitModal());
  $("#modal").addEventListener("click", (e) => {
    if (e.target.id === "modal") closeSubmitModal();
  });
  bindDiscard();
}

// Discarding reloads rather than emptying the buffer: every mask mirrors its edits into the loaded records, and the unpersisted buffer is the only copy of what they looked like before.
function bindDiscard() {
  const trigger = $("#modal-discard");
  const ask = $("#modal-discard-ask");
  if (!trigger || !ask) return;
  const hideAsk = () => { ask.hidden = true; trigger.hidden = false; };
  trigger.addEventListener("click", () => {
    $("#modal-discard-question").textContent =
      t("send.discard.ask", { changes: changeCountText() });
    trigger.hidden = true;
    ask.hidden = false;
  });
  $("#modal-discard-no").addEventListener("click", hideAsk);
  $("#modal-edit-changes")?.addEventListener("click", () => {
    closeSubmitModal();
    hideAsk();
    switchMask("advanced");
    rememberTab("advanced");
    setBatchFilters({ changedOnly: true });
    refilter();
  });
  $("#modal-discard-yes").addEventListener("click", () => {
    state.buffer.clear();
    renderFooter();
    closeSubmitModal();
    hideAsk();
    location.reload();
  });
}

function openSubmitModal() {
  if (state.buffer.size() === 0) return;
  const title = suggestTitle(state.buffer);
  // The raw box holds the whole issue body, so the manual path files the same issue as the GitHub link.
  $("#modal-summary").textContent = title;
  const partsHost = $("#modal-parts");
  partsHost.replaceChildren();
  $("#modal-oversize").hidden = true;
  $("#modal-single-actions").hidden = true;
  $("#modal-technical").hidden = false;

  renderChangeListInto($("#modal-changelist"));

  const { errors, perEntry } = bufferFindings();
  const vHost = $("#modal-validation");
  vHost.innerHTML = "";
  // Named per change: a count alone cannot be found again in a long change list.
  const flagged = [];
  for (const entry of state.buffer.list()) {
    const found = perEntry.get(entry.key);
    if (!found || !(found.errors.length || found.warnings.length)) continue;
    const rec = entry.after ?? entry.before;
    const id = rec?.id ?? rec?.blueprint;
    const item = `${nameOf(id) || t("common.no_name")} (${id}), ${sourceTypeLabel(rec?.source?.type)}`;
    flagged.push(elem("li", {}, elem("strong", {}, item), ": ",
      ...found.errors.map((f) => elem("span", { class: "v-error" }, messageFor(f), " ")),
      ...found.warnings.map((f) => elem("span", { class: "v-warning" }, messageFor(f), " "))));
  }
  if (errors) {
    vHost.append(elem("span", { class: "v-error" }, t("send.check.errors")));
  } else if (flagged.length) {
    vHost.append(elem("span", { class: "v-warning" }, t("send.check.warnings")));
  } else {
    vHost.append(elem("span", { class: "v-ok" }, t("send.check.ok")));
  }
  if (flagged.length) vHost.append(elem("ul", { class: "modal-findings" }, ...flagged));

  const blocked = errors > 0;
  let parts;
  try {
    parts = buildIssueParts(state.buffer, state.records, maskDeps());
  } catch (error) {
    vHost.append(elem("p", { class: "v-error", role: "alert" }, error.message));
    $("#modal-diff").value = buildIssueBody(state.buffer, title, state.records, maskDeps());
    $("#modal").classList.add("open");
    return;
  }
  const copyInto = (btn, body, copied = t("send.copied")) => async () => {
    try {
      await navigator.clipboard.writeText(body);
      btn.textContent = copied;
    } catch {
      btn.textContent = t("send.copy_failed");
    }
  };
  if (parts.length > 1) {
    $("#modal-technical").hidden = true;
    $("#modal-diff").value = "";
    partsHost.append(elem("p", {}, t("send.parts", { n: parts.length })),
      elem("p", {}, t("send.parts.maintainers", { note: PART_ORDER_NOTE })));
    parts.forEach((part, i) => {
      const label = t("send.part", { n: i + 1, total: parts.length });
      const copy = elem("button", { type: "button", "aria-live": "polite" }, t("send.part.copy", { n: i + 1 }));
      copy.onclick = copyInto(copy, part.body, t("send.part.copied", { n: i + 1 }));
      const open = elem("a", { class: "btn-primary", target: "_blank", rel: "noopener" }, t("send.part.open", { n: i + 1 }));
      if (blocked) {
        open.classList.add("is-disabled");
        open.setAttribute("aria-disabled", "true");
      }
      else open.href = `https://github.com/${ISSUE_REPO}/issues/new?` +
        new URLSearchParams({ title: part.title, labels: "db-edit" }).toString();
      const raw = elem("textarea", { readonly: "", rows: "12", "aria-label": t("send.part.body", { part: label }) });
      raw.value = part.body;
      partsHost.append(elem("section", {},
        elem("h3", {}, label),
        elem("p", { class: "muted" }, t("send.part.size", { changes: changeCountText(part.buffer.size()), n: part.body.length.toLocaleString("en-US") })),
        elem("div", { class: "modal-actions" }, copy, open),
        elem("p", {}, t("send.part.hint")),
        elem("details", { class: "modal-technical" }, elem("summary", {}, t("send.part.raw", { part: label })), raw)));
    });
    $("#modal").classList.add("open");
    return;
  }
  $("#modal-single-actions").hidden = false;
  const issueBody = parts[0].body;
  $("#modal-diff").value = issueBody;
  const issueURL = buildIssueURL(parts[0].buffer, undefined, state.records, maskDeps());
  const tooManyForALink = issueURL.length > MAX_ISSUE_URL_LENGTH;
  const openBtn = $("#modal-open-issue");
  const copyBtn = $("#modal-copy");
  const oversize = $("#modal-oversize");
  oversize.hidden = true;
  openBtn.textContent = t("send.github");
  if (blocked) {
    openBtn.classList.add("is-disabled");
    openBtn.removeAttribute("href");
    openBtn.setAttribute("aria-disabled", "true");
  } else {
    openBtn.classList.remove("is-disabled");
    openBtn.removeAttribute("aria-disabled");
    // Too long for a URL: the button explains the two-step way instead of opening a truncated issue.
    if (tooManyForALink) openBtn.removeAttribute("href");
    else openBtn.href = issueURL;
  }
  openBtn.onclick = (e) => {
    if (blocked || !tooManyForALink) return;
    e.preventDefault();
    oversize.hidden = false;
    $("#modal-oversize-copy").focus();
  };
  // The blank issue still carries the title and label, which fit in a URL; only the body is pasted.
  $("#modal-oversize-open").href = `https://github.com/${ISSUE_REPO}/issues/new?` +
    new URLSearchParams({ title: suggestTitle(state.buffer), labels: "db-edit" }).toString();

  for (const btn of [copyBtn, $("#modal-oversize-copy")]) {
    btn.textContent = t("send.copy");
    btn.onclick = copyInto(btn, issueBody);
  }
  $("#modal").classList.add("open");
}

// changelist.js loads lazily, so the host is filled asynchronously.
function renderChangeListInto(host) {
  if (!host) return;
  host.innerHTML = "";
  importOptional("./changelist.js").then((mod) => {
    if (!mod || typeof mod.renderChangeList !== "function") return;
    if (!$("#modal").classList.contains("open")) return;   // closed meanwhile
    const out = mod.renderChangeList(state.buffer, maskDeps());
    host.innerHTML = "";
    if (out instanceof Node) host.append(out);
    else if (typeof out === "string") host.innerHTML = out;
  });
}

function closeSubmitModal() {
  $("#modal").classList.remove("open");
}

// What a module-defined mask receives in place of this module's closures. No mask gets a private buffer or record set: every mask feeds the one Review & Submit flow.
function maskDeps() {
  return {
    state,
    get CATEGORIES() { return state.categories; },
    $, elem, escapeHTML, fillSelect, fillSelectPairs,
    nameOf,
    newKey,
    renderForm,
    validateRecord, findDuplicateRecord,
    messageFor,
    itemLinkAnchor, itemIconImg,
    applyFilters, renderFooter,
    openQuickEdit,
    // Find an item's detail list, the modal header's "record N of M" and Crown Store's "also:" note must agree, so they all read this.
    recordsForItem: (id) => recordsForItem(state.records, id, state.enums),
    recordLocator, sourceDetail, formatCost,
    switchToBatchEdit, pairRecord, moveToFolio,
    switchToBrowse,
    // Without it the Crown Store panels' "Send now" is a silent no-op.
    openSubmitModal,
    addRecordForItem,
    onRefDataShard: (fn) => referenceData.onShardLoaded(fn),
    // A crafted record is keyed by the blueprint, whose id names nothing a player recognises, so a mask showing an id asks this first.
    craftedItem: (id) => referenceData.resultOf(id),
    gameName: (kind, id) => referenceData.gameName(kind, id),
    referenceData,
  };
}

function switchToBrowse(filter) {
  switchMask("browse");
  rememberTab("browse");
  if (filter && browse && typeof browse.focus === "function") browse.focus(filter);
}

// Pre-filtered to the record's id, so it lands on the few rows the item owns rather than on thousands.
function switchToBatchEdit(key) {
  const rec = state.index.get(key);
  switchMask("advanced");
  rememberTab("advanced");
  if (!rec) return;
  setBatchFilters({ search: String(rec.id ?? rec.blueprint ?? "") });
  state.selectedKey = key;
  state.editing = deepClone(rec);
  applyFilters();
  renderTable();
  renderDetail();
  showBatchView(true);
  const idx = state.filtered.findIndex((r) => r._key === key);
  const scroller = $("#scroller");
  if (idx >= 0 && scroller) {
    scroller.scrollTop = Math.max(0, idx * ROW_H - 100);
    renderTable();
  }
}

function pairRecord(key) {
  const original = state.index.get(key);
  if (!original) return;
  switchMask("advanced");
  rememberTab("advanced");
  state.ticked.clear();
  state.selectedKey = null;
  state.editing = { ...deepClone(original), _key: newKey(original._category), _isNew: true, _pairFrom: key };
  renderDetail();
  showBatchView(true);
}

// A folio's contents carry no vendor or price of their own: the folio is what is sold. The item keeps the update it arrived in.
function moveToFolio(key) {
  const original = state.index.get(key);
  if (!original) return;
  switchMask("advanced");
  rememberTab("advanced");
  state.ticked.clear();
  state.selectedKey = null;
  state.editing = {
    id: original.id,
    ...(original.blueprint === undefined ? {} : { blueprint: original.blueprint }),
    source: { type: "container", part_of: null },
    cost: [],
    availability: { version: original.availability?.version },
    _category: "container", _key: newKey("container"), _isNew: true, _moveFrom: key,
  };
  renderDetail();
  showBatchView(true);
}

function folioRecords() {
  return liveRecords().filter((r) => r.container === "folio" && Number.isInteger(r.id))
    .sort((a, b) => b.id - a.id);
}

function titleFromSymbol(symbol) {
  return symbol.toLowerCase().split("_").map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
}

function folioLabel(id) {
  return `${nameOf(id) || t("folio.fallback")} (${id})`;
}

// The search narrows the dropdown in place, so typing keeps its focus; picking writes source.part_of
function renderFolioPicker(host) {
  const e = state.editing;
  const original = state.index.get(e._moveFrom);
  host.append(elem("p", { class: "muted" },
    t("folio.hint")));
  const folios = folioRecords();
  // A folio the vocabulary already names, but that has no record yet: picking it adds the record with its id filled in.
  const listed = new Set(liveRecords().map((r) => r.id));
  const named = (state.enums.containers || [])
    .filter((c) => /_FOLIO$/.test(c?.symbol ?? "") && Number.isInteger(c.item) && !listed.has(c.item))
    .map((c) => ({ id: c.item, label: t("folio.unlisted", { name: nameOf(c.item) || titleFromSymbol(c.symbol), id: c.item }) }));
  const search = elem("input", { type: "search", id: "folio-search", autocomplete: "off",
    placeholder: t("folio.search") });
  const select = elem("select", { id: "folio-pick" });
  const NEW = "new";
  const fill = () => {
    const q = search.value.trim().toLowerCase();
    const shown = folios.filter((r) => !q || String(r.id).includes(q) || folioLabel(r.id).toLowerCase().includes(q));
    const namedShown = named.filter((c) => !q || c.label.toLowerCase().includes(q) || String(c.id).includes(q));
    select.replaceChildren(
      elem("option", { value: "" }, shown.length + namedShown.length ? t("folio.pick") : t("folio.no_match")),
      ...shown.map((r) => elem("option", { value: String(r.id) }, folioLabel(r.id))),
      ...namedShown.map((c) => elem("option", { value: `${NEW}:${c.id}` }, c.label)),
      elem("option", { value: NEW }, t("folio.new")));
    const pending = e._newFolio && named.some((c) => c.id === e._newFolio.id) ? `${NEW}:${e._newFolio.id}` : NEW;
    select.value = e._newFolio ? pending : (shown.some((r) => r.id === e.source.part_of) ? String(e.source.part_of) : "");
  };
  fill();
  search.addEventListener("input", fill);

  const fresh = elem("div", { class: "folio-new", id: "folio-new" });
  fresh.hidden = !e._newFolio;
  const versions = versionsDesc(state.enums).map((v) => v.symbol);
  const folioId = elem("input", { type: "number", min: "1", id: "folio-new-id", placeholder: t("folio.new.id.placeholder") });
  const price = elem("input", { type: "number", min: "1", id: "folio-new-price", placeholder: t("folio.new.price.placeholder") });
  const version = elem("select", { id: "folio-new-version" },
    ...versions.map((v) => elem("option", { value: v }, versionLabel(state.enums, v))));
  const sync = () => {
    e._newFolio = { id: Number(folioId.value) || null, amount: Number(price.value) || null, version: version.value };
    e.source.part_of = e._newFolio.id;
  };
  if (e._newFolio) {
    folioId.value = e._newFolio.id ?? "";
    price.value = e._newFolio.amount ?? "";
    version.value = e._newFolio.version;
  } else {
    version.value = latestVersion(state.enums);
  }
  for (const input of [folioId, price, version]) input.addEventListener("input", sync);
  fresh.append(
    elem("p", { class: "muted" }, t("folio.new.hint")),
    elem("label", { class: "lc-field" }, elem("span", {}, t("folio.new.id")), folioId),
    elem("label", { class: "lc-field" }, elem("span", {}, t("folio.new.price")), price),
    elem("label", { class: "lc-field" }, elem("span", {}, t("folio.new.version")), version));

  select.addEventListener("change", () => {
    if (select.value.startsWith(NEW)) {
      fresh.hidden = false;
      folioId.value = select.value.slice(NEW.length + 1);
      sync();
    } else {
      fresh.hidden = true;
      delete e._newFolio;
      e.source.part_of = select.value ? Number(select.value) : null;
    }
    renderDetail();
  });
  host.append(elem("div", { class: "folio-picker" },
    elem("label", { class: "lc-field" }, elem("span", {}, t("folio.move", { name: nameOf(original?.id) || original?.id })), search, select),
    fresh));
}

// Move into a not yet listed folio adds it or says what is missing
function newFolioRecord(e) {
  if (!Number.isInteger(e.source?.part_of)) return t("folio.error.pick");
  if (!e._newFolio) return null;
  const { id, amount, version } = e._newFolio;
  if (!Number.isInteger(id) || id < 1) return t("folio.error.id");
  if (!Number.isInteger(amount) || amount < 1) return t("folio.error.price");
  if (folioRecords().some((r) => r.id === id)) return t("folio.error.listed", { id });
  if (liveRecords().some((r) => r.id === id)) return t("folio.error.other", { id });
  const original = state.index.get(e._moveFrom);
  const locations = original.source.locations ?? folioRecords()[0]?.source.locations;
  const folio = {
    id,
    source: { type: "writ_vendor", vendor: original.source.vendor, ...(locations ? { locations: deepClone(locations) } : {}) },
    cost: [{ currency: "WRIT_VOUCHERS", amount }],
    availability: { version },
    container: "folio",
    _category: "writ_vendor", _key: newKey("writ_vendor"),
  };
  const { errors } = validateRecord(folio, state.enums, liveRecords());
  return errors.length ? t("folio.error.invalid", { problems: errors.map((f) => messageFor(f)).join(" ") }) : folio;
}

function addRecordForItem(id, sourceType) {
  const ignored = state.records.find((r) => r.id === id && r.source?.type === "ignored");
  if (ignored) {
    switchToBatchEdit(ignored._key);
    return;
  }
  switchMask("advanced");
  rememberTab("advanced");
  setBatchFilters({ search: Number.isInteger(id) ? String(id) : "" });
  applyFilters();
  renderTable();
  addNewRecord({ id, sourceType });
}

// State and widgets together: they drifted apart whenever one was updated alone.
function setBatchFilters({ search = "", sourceType = "", version = "", changedOnly = false } = {}) {
  state.search = search.toLowerCase();
  state.sourceType = sourceType;
  state.version = version;
  state.changedOnly = changedOnly;
  state.selectedOnly = false;
  const fsel = $("#filter-selected"); if (fsel) fsel.checked = false;
  const s = $("#search");           if (s) s.value = search;
  const sc = $("#search-clear");    if (sc) sc.hidden = !search;
  const ft = $("#filter-type");     if (ft) ft.value = sourceType;
  const fv = $("#filter-version");  if (fv) fv.value = version;
  const fch = $("#filter-changed"); if (fch) fch.checked = changedOnly;
}

function nameOf(id) {
  return state.names ? state.names.get(id) : "";
}

// The library's strings in every language it ships (labels stay English when missing)
let stringsLoad = null;
function loadStrings() {
  stringsLoad ||= fetch("./data/strings.json", { cache: "no-cache" })
    .then((r) => (r.ok ? r.json() : null)).catch(() => null);
  return stringsLoad;
}

// Item names, vocabulary labels and game names in the selected language (drawn in English first and redrawn when the names land, so there is no delay on load)
async function applyLanguage(locale) {
  const [translation, strings, interfaceText] = await Promise.all([
    locale === referenceData.namesLocale ? null : referenceData.loadTranslation(locale), loadStrings(),
    loadInterfaceTranslation(locale)]);
  if (locale !== language()) return; // user chose another one while it loaded
  const names = translation?.names.items;
  setStrings(strings, locale);
  setInterfaceTranslation(interfaceText);
  relabelMasks(t);
  translateTree(document.body);
  referenceData.language = locale;
  state.names.setTranslation(names && names.size ? names : null, locale);
  document.documentElement.dataset.nameLanguage = locale;
  luxSearchIndex = null;
  applyFilters();
  renderTable();
  renderDetail();
  renderFooter();
  switchMask(activeMaskId(), true);
}

function elem(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") el.className = v;
    else el.setAttribute(k, v);
  }
  for (const k of kids.flat()) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return el;
}

function em(text) {
  return elem("p", { class: "muted" }, text);
}

function escapeHTML(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

// `800` against `8000` is invisible, `800 Crowns` against `8,000 Crowns` is not.
function formatCost(cost) {
  if (!cost || cost.length === 0) return "-";
  return cost.map((c) => {
    const amount = Number.isFinite(c.amount) ? c.amount.toLocaleString() : String(c.amount ?? "");
    return `${amount} ${valueLabel("currencies", c.currency)}`.trim();
  }).join(" / ");
}

// An add or a delete is never site-only, whatever it carries, because the whole record ships.
function isSiteOnlyEdit(entry) {
  if (!entry || entry.op !== "update" || !entry.before || !entry.after) return false;
  const keys = new Set([...Object.keys(entry.before), ...Object.keys(entry.after)]);
  let touched = 0;
  for (const k of keys) {
    if (k.startsWith("_")) continue;
    if (JSON.stringify(entry.before[k]) === JSON.stringify(entry.after[k])) continue;
    if (!SITE_ONLY_FIELDS.includes(k)) return false;
    touched++;
  }
  return touched > 0;
}

// Mirrors diff.js clean, kept local to avoid an extra import.
function clean(record) {
  const o = {};
  for (const [k, v] of Object.entries(record)) {
    if (!k.startsWith("_")) o[k] = v;
  }
  return o;
}

function deepClone(x) {
  return JSON.parse(JSON.stringify(x));
}

init();
