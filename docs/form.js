// The record editor. opts.partition "reduced" is the quick-edit modal: required fields plus an "Add a detail" expander. "open" is Batch edit, which also puts the schema path in every label's title.
// The record is mutated in place and `onChange` fires after every edit; the caller owns the dirty buffer, the validator and the diff.

import {
  versionsDesc, versionLabel, cratesDesc, crateLabel, latestVersion,
  NOTE_GROUPS, noteItemIds, noteLabel, libraryStrings, symbolOf, symbolsOf, entryOf, labelOf, placementsText, effectivePlacements,
} from "./data.js";
import {
  labelFor, tipFor, sourceTypeLabel, orderedSourceTypes, valueLabel, subtypeVocab, NOT_IN_GAME_DATA, t,
} from "./lexicon.js";
import { costNode } from "./external-links.js";
import { queueEnumValue } from "./maintenance.js";
import { messageFor, NOTE_REFERENCE_TYPES, SOURCE_ENUM_FIELD, allowedSourceFields } from "./validate.js";

// Which side of the build a field lands on: "game" reaches the in-game addon DB, "browser" is stripped.
export const FIELD_META = {
  notes: { translationClass: "browser" },
  note: { translationClass: "game" },
};

// The validator's table, imported so a picker always offers the vocabulary the validator checks against. `subtype` is absent: its vocabulary depends on the source type (lexicon.subtypeVocab).
const ENUM_FIELD = SOURCE_ENUM_FIELD;

const INT_FIELDS = new Set(["achievement", "quest", "skill_rank",
  "collectible", "part_of"]);
// Flags: true or absent, never false.
const BOOL_FIELDS = new Set(["leads"]);
const INT_LIST_FIELDS = new Set(["houses"]);

// One date is left, but the group is how the form offers an absent date at all.
const AVAIL_DATES = [
  "availability.last_seen",
];
export const DATES_GROUP = "availability.dates";

const BATCH_PATHS = new Set(["cost", "availability.version", ...AVAIL_DATES]);

export const SITE_ONLY_FIELDS = ["notes"];

// Where the ticked records disagree. No vocabulary contains it, and the caller writes only paths moved off their starting value, so a field left on it is never written.
export const MIXED = "\u0000mixed";
const mixedLabel = () => t("form.mixed");

// Text ids
const NOTE_PLACEHOLDER = {
  guild_gift: "form.note.placeholder.guild_gift",
};

// Visibility rule

function hasSiteValue(record, field) {
  const v = record ? record[field] : null;
  if (v == null) return false;
  if (typeof v === "string") return v.trim() !== "";
  if (typeof v === "object") return Object.keys(v).length > 0;
  return true;
}

// `cost.0.amount` collapses onto `cost`, the row that renders it.
function findingPaths(findings) {
  const out = new Set();
  for (const f of [...(findings?.errors || []), ...(findings?.warnings || [])]) {
    const field = f && f.field;
    if (!field) continue;
    out.add(/^cost\./.test(field) ? "cost" : field);
  }
  return out;
}

/**
 * Which fields this record shows, which it offers to add, and which it can only display. Paths are lexicon paths (`source.vendor`, `cost`, `rarity`), so the caller can label anything it gets back.
 * @returns {{visible:string[], addable:string[], orphans:string[], readonly:string[], noContract:boolean}}
 */
export function partitionFields(record, contracts, findings) {
  const source = (record && record.source) || {};
  const c = contracts ? contracts[source.type] : null;
  const present = Object.keys(source).filter((k) => k !== "type");
  const readonly = SITE_ONLY_FIELDS.filter((f) => hasSiteValue(record, f));

  // No contract: the rule for what is legal is missing, so nothing renders as an input.
  if (!c) {
    return {
      visible: [], addable: [], orphans: [],
      readonly: [...present.map((f) => `source.${f}`), ...readonly],
      noContract: true,
    };
  }

  const required = c.required || [];
  const optional = c.optional || [];
  // Decides only what is shown first and what the expander offers, not what the record may hold. `note` is legal on every type.
  const featured = [];
  for (const f of [...required, ...optional, "note"]) {
    if (!featured.includes(f)) featured.push(f);
  }
  // A key outside every contract has no widget or vocabulary, so it is an orphan; inside, it is an ordinary field whatever this type features.
  const known = allowedSourceFields(contracts);
  const named = findingPaths(findings);

  // Required fields, fields with a value and fields with a finding are never behind the expander.
  const visSource = featured.filter((f) => (
    required.includes(f) || present.includes(f) || named.has(`source.${f}`)
  ));
  for (const f of present) {
    if (known.has(f) && !visSource.includes(f)) visSource.push(f);
  }
  for (const path of named) {
    if (!path.startsWith("source.")) continue;
    const f = path.slice("source.".length);
    if (known.has(f) && !visSource.includes(f)) visSource.push(f);
  }
  const orphans = present
    .filter((f) => !known.has(f))
    .map((f) => `source.${f}`);

  // A pack or bundle price is for the whole pack, not the single furnishing
  const setOffer = source.type === "crown_store" && (source.bundle || source.packs?.length);
  const costHidden = setOffer && !record.cost?.length && !named.has("cost");
  const visible = [...(costHidden ? [] : ["cost"]), "availability.version",
    ...visSource.map((f) => `source.${f}`)];
  const addable = featured
    .filter((f) => !visSource.includes(f))
    .map((f) => `source.${f}`);
  if (costHidden) addable.push("cost");

  // A date the record has stays visible even when cleared to null: the contributor must see what they emptied.
  const av = (record && record.availability) || {};
  const datesVisible = AVAIL_DATES.filter((p) => (
    Object.prototype.hasOwnProperty.call(av, p.slice("availability.".length)) || named.has(p)
  ));
  visible.push(...datesVisible);
  if (datesVisible.length < AVAIL_DATES.length) addable.push(DATES_GROUP);


  if ((record && record.rarity) || named.has("rarity")) visible.push("rarity");
  else addable.push("rarity");

  return { visible, addable, orphans, readonly, noContract: false };
}

// DOM plumbing

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") el.className = v;
    else if (k.startsWith("on") && typeof v === "function") {
      el.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (v !== null && v !== undefined && v !== false) {
      el.setAttribute(k, v === true ? "" : v);
    }
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

// `title` alone reaches neither keyboard nor touch, hence a focusable button with a sibling role="tooltip".
function tipAffordance(ctx, text, labelText, path = "") {
  if (!text) return null;
  const id = ctx.uid(`tip${ctx.seq++}`);
  const btn = h("button", {
    type: "button", class: "tip-btn", "aria-describedby": id,
    "aria-expanded": "false", "aria-label": t("form.explain", { field: labelText }),
  }, "?");
  const bubble = h("span", { class: "tip-bubble", role: "tooltip", id }, text,
    path && h("code", { class: "tip-path" }, path));
  const wrap = h("span", { class: "tip" }, btn, bubble);
  wrap.addEventListener("mouseenter", () => placeTip(btn, bubble));
  btn.addEventListener("focus", () => placeTip(btn, bubble));
  btn.addEventListener("click", () => {
    const open = wrap.classList.toggle("is-open");
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    placeTip(btn, bubble);
  });
  btn.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    wrap.classList.remove("is-open");
    btn.setAttribute("aria-expanded", "false");
  });
  return wrap;
}

// The bubble is fixed-position so no scrolling pane clips it; it shifts left at the right edge and flips above at the bottom.
const TIP_MARGIN = 8;
function placeTip(btn, bubble) {
  if (getComputedStyle(bubble).display === "none") return;
  const b = btn.getBoundingClientRect();
  const { width, height } = bubble.getBoundingClientRect();
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  const left = Math.max(TIP_MARGIN, Math.min(b.left, vw - width - TIP_MARGIN));
  let top = b.bottom + 5;
  if (top + height > vh - TIP_MARGIN) top = Math.max(TIP_MARGIN, b.top - height - 5);
  bubble.style.left = `${left}px`;
  bubble.style.top = `${top}px`;
}

// One tooltip at a time: a label with a bubble carries the schema path in the bubble and no `title`.
function fieldLabel(ctx, path, opts = {}) {
  const type = ctx.record.source?.type;
  const text = opts.text || labelFor(path, type);
  const el = h("label", { class: "form-label" }, text);
  if (opts.forId) el.setAttribute("for", opts.forId);
  if (opts.required) el.append(h("span", { class: "req" }, " *"));
  const showPath = ctx.opts.partition === "open" ? path : "";
  let help = opts.tip ?? tipFor(path, type);
  if (path === "source.note" && type !== "guild_gift") {
    const example = (label, detail) => h("span", { class: "note-example" },
      h("strong", {}, t(label)), h("br"), t("form.note.example"),
      costNode([{ amount: 150, currency: "CROWNS" }]), t(detail));
    help = [help, example("form.note.good", "form.note.sold"),
      example("form.note.bad", "form.note.chests"), t("form.note.explain")];
  }
  const tip = tipAffordance(ctx, help, text, showPath);
  if (tip) {
    el.append(tip);
    el.classList.add("has-tip");
    el.addEventListener("mouseenter", () =>
      placeTip(tip.querySelector(".tip-btn"), tip.querySelector(".tip-bubble")));
  } else if (showPath) {
    el.title = path;
  }
  return el;
}

// A row marks itself invalid from its rendered error lines, so the mark and the message cannot disagree.
function row(labelEl, control, extras = [], block = false) {
  const r = h("div", { class: block ? "form-row form-row-block" : "form-row" },
    labelEl, control, ...extras.filter(Boolean));
  markRow(r);
  return r;
}

// Own error lines only: `querySelector` alone would reach into a nested row and paint the parent.
function markRow(r) {
  const own = [...r.querySelectorAll(".field-error")]
    .some((el) => el.closest(".form-row") === r);
  r.classList.toggle("is-invalid", own);
}

function readonlyValue(text) {
  return h("div", { class: "readonly-value" }, text === "" || text == null ? t("form.none") : text);
}

function clearLink(onClear) {
  const a = h("button", { type: "button", class: "clear-link" }, t("form.clear"));
  a.addEventListener("click", onClear);
  return a;
}

// Vocabulary widgets

function optionText(enums, key, symbol) {
  const label = labelOf(enums, key, symbol);
  const base = label && label !== symbol ? `${label} (${symbol})` : symbol;
  return entryOf(enums, key, symbol)?.undefined_in_library ? base + t(NOT_IN_GAME_DATA) : base;
}

// An entry the library does not define is offered only when the record already carries it.
function optionPairs(enums, key, current) {
  return symbolsOf(enums, key)
    .filter((s) => s === current || !entryOf(enums, key, s)?.undefined_in_library)
    .map((s) => ({ value: s, label: optionText(enums, key, s) }));
}

function flatPairs(enums, key) {
  const list = Array.isArray(enums[key]) ? enums[key] : [];
  return list.map((s) => ({ value: s, label: valueLabel(key, s) }));
}

// Every select carries an empty option, required or not, so a required field can be cleared and the validator can say so. `empty: false` is for currency: an amount with no currency is Gold, so a blank choice would state something the data cannot mean.
function selectFromPairs(name, value, pairs, opts = {}) {
  const sel = h("select", { name, "data-field": name });
  if (value === MIXED) {
    const o = h("option", { value: MIXED }, mixedLabel());
    o.selected = true;
    sel.append(o);
  }
  if (opts.empty !== false) sel.append(h("option", { value: "" }, t("form.none")));
  const v = value === MIXED ? "" : value ?? "";
  if (v !== "" && !pairs.some((p) => p.value === v)) {
    // A stored value the vocabulary lacks is kept and marked: the editor must surface it.
    pairs = [{ value: v, label: t("form.not_in_list", { value: v }) }, ...pairs];
  }
  // A label "Group: name" sorts into an optgroup of that name, after the ungrouped options
  const groups = new Map();
  for (const p of pairs) {
    const o = h("option", { value: p.value }, p.label);
    if (p.value === v) o.selected = true;
    const m = opts.grouped ? /^([^:]+): (.+)$/.exec(p.label) : null;
    if (!m) { sel.append(o); continue; }
    o.textContent = m[2];
    if (!groups.has(m[1])) groups.set(m[1], h("optgroup", { label: m[1] }));
    groups.get(m[1]).append(o);
  }
  for (const g of groups.values()) sel.append(g);
  return sel;
}

function isUndefinedInLibrary(enums, key, value) {
  return Boolean(value && entryOf(enums, key, value)?.undefined_in_library);
}

// Int lists

export function parseIntList(raw) {
  const values = [];
  const invalid = [];
  for (const tok of String(raw).split(/[,;\s]+/)) {
    if (tok === "") continue;
    if (/^-?\d+$/.test(tok)) values.push(parseInt(tok, 10));
    else invalid.push(tok);
  }
  return { values, invalid };
}

export function formatIntList(list) {
  return Array.isArray(list) ? list.join(", ") : (list ?? "");
}

function renderIntList(ctx, field, id) {
  const source = ctx.record.source;
  const wrap = h("div", { class: "int-list" });
  const input = h("input", {
    type: "text", id,
    value: formatIntList(source[field]),
    placeholder: t("form.int_list.placeholder"),
    "data-field": `source.${field}`,
  });
  const warn = h("p", { class: "field-error", hidden: true });
  input.addEventListener("input", (e) => {
    const { values, invalid } = parseIntList(e.target.value);
    if (values.length === 0) delete source[field];
    else source[field] = values;
    warn.textContent = invalid.length ? t("form.int_list.invalid", { values: invalid.join(", ") }) : "";
    warn.hidden = invalid.length === 0;
    wrap.classList.toggle("is-invalid", invalid.length > 0);
    ctx.onChange();
  });
  wrap.append(input, warn, clearLink(() => {
    input.value = "";
    delete source[field];
    warn.hidden = true;
    wrap.classList.remove("is-invalid");
    ctx.onChange();
  }));
  return wrap;
}

// source.locations

// A record with no placement inherits its vendor's; that is shown, never written.

function placementRow(ctx, index, repaint) {
  const list = ctx.record.source.locations;
  const placement = list[index];
  const row_ = h("div", { class: "placement-row" });

  const bind = (field, vocab) => {
    const sel = selectFromPairs(`source.locations.${index}.${field}`,
      placement[field] ?? "", optionPairs(ctx.enums, vocab, placement[field]));
    sel.addEventListener("change", (e) => {
      if (e.target.value === "") delete placement[field];
      else placement[field] = e.target.value;
      repaint();
      ctx.onChange();
    });
    return sel;
  };

  const remove = h("button", { type: "button", class: "clear-link" }, t("form.remove"));
  remove.addEventListener("click", () => {
    list.splice(index, 1);
    if (list.length === 0) delete ctx.record.source.locations;
    repaint();
    ctx.onChange();
  });

  row_.append(h("label", {}, t("form.place.zone"), bind("location", "locations")), h("label", {}, t("form.place.place"), bind("place", "places")), remove);
  row_.title = t("form.place.tip");
  return row_;
}

// Packs are a list (a few items are in two packs). Any edit writes the list form
function renderPackList(ctx, id) {
  const source = ctx.record.source;
  const wrap = h("div", { class: "pack-list", id });
  const packs = () => (source.packs == null ? [] : [].concat(source.packs));
  const write = (list) => {
    if (list.length) source.packs = list;
    else delete source.packs;
    repaint();
    ctx.onChange();
  };

  const repaint = () => {
    wrap.textContent = "";
    const list = packs();
    list.forEach((pack, i) => {
      const sel = selectFromPairs(`source.packs.${i}`, pack, optionPairs(ctx.enums, "packs", pack));
      sel.setAttribute("aria-label", t("form.pack.label", { n: i + 1 }));
      sel.addEventListener("change", (e) => {
        const next = packs();
        if (e.target.value === "") next.splice(i, 1);
        else next[i] = e.target.value;
        write(next);
      });
      const remove = h("button", { type: "button", class: "clear-link" }, t("form.remove"));
      remove.addEventListener("click", () => {
        const next = packs();
        next.splice(i, 1);
        write(next);
      });
      wrap.append(h("div", { class: "pack-row" }, sel, remove));
    });
    const add = selectFromPairs("source.packs.new", "", optionPairs(ctx.enums, "packs", ""));
    add.setAttribute("aria-label", list.length ? t("form.pack.add.label") : t("form.pack.first.label"));
    add.options[0].textContent = list.length ? t("form.pack.add") : t("form.none");
    add.addEventListener("change", (e) => {
      if (e.target.value) write([...packs(), e.target.value]);
    });
    wrap.append(add);
  };
  repaint();
  return wrap;
}

function renderPlacements(ctx, id) {
  const source = ctx.record.source;
  const wrap = h("div", { class: "placement-list", id });

  const repaint = () => {
    wrap.textContent = "";
    const list = Array.isArray(source.locations) ? source.locations : [];
    list.forEach((_, i) => wrap.append(placementRow(ctx, i, repaint)));

    // The one invalid shape this widget can produce, so it is flagged at the row.
    const empty = list.some((p) => p.location == null && p.place == null);
    wrap.classList.toggle("is-invalid", empty);
    if (empty) {
      wrap.append(h("p", { class: "field-error" },
        t("form.place.error")));
    }

    if (!list.length) {
      const { placements, inherited, vendor } = effectivePlacements(ctx.enums, source);
      if (inherited) {
        wrap.append(h("p", { class: "field-hint" },
          t("form.place.inherited", { vendor: labelOf(ctx.enums, "vendors", vendor) || vendor, places: placementsText(ctx.enums, placements) })));
      }
    }

    const add = h("button", { type: "button", class: "clear-link" }, t("form.place.add"));
    add.addEventListener("click", () => {
      if (!Array.isArray(source.locations)) source.locations = [];
      source.locations.push({});
      repaint();
      ctx.onChange();
    });
    wrap.append(add);
  };

  repaint();
  return wrap;
}

// Cost

// The defaults ship in enums.json so the form's prefill and the exporter never disagree.
function defaultCurrency(enums, sourceType) {
  const d = enums.currency_defaults || {};
  return d[sourceType] || d.default || "GOLD";
}

// One amount and one currency; emptying the amount removes the price. The currency shows the type's effective default rather than a blank.
function renderCostSingle(ctx, id) {
  const cost = ctx.record.cost;
  const enums = ctx.enums;
  const wrap = h("div", { class: "cost-row" });
  const amt = h("input", {
    type: "number", step: 1, min: 1, id,
    value: cost[0]?.amount ?? "",
    // An amount left empty is not written.
    placeholder: ctx.opts.mixed?.has("cost") ? mixedLabel() : null,
    "data-field": "cost.0.amount",
    "aria-label": labelFor("cost[].amount"),
  });
  const cur = selectFromPairs("cost.0.currency",
    cost[0]?.currency || defaultCurrency(enums, ctx.record.source?.type),
    flatPairs(enums, "currencies"), { empty: false });
  cur.setAttribute("aria-label", labelFor("cost[].currency"));
  const sync = () => {
    const raw = amt.value.trim();
    if (raw === "") {
      cost.length = 0;
      ctx.onChange();
      return;
    }
    const currency = cur.value || defaultCurrency(enums, ctx.record.source?.type);
    cur.value = currency;
    cost.length = 0;
    cost.push({ currency, amount: parseInt(raw, 10) || 0 });
    ctx.onChange();
  };
  amt.addEventListener("input", sync);
  cur.addEventListener("change", sync);
  wrap.append(amt, cur);
  return wrap;
}

// Batch edit only - the schema allows more than one price.
function renderCostRows(ctx) {
  const cost = ctx.record.cost;
  const enums = ctx.enums;
  const currencies = symbolsOf(enums, "currencies");
  const wrap = h("div", { class: "cost-rows" });
  const rerender = () => {
    wrap.innerHTML = "";
    cost.forEach((c, i) => {
      const cur = selectFromPairs(`cost.${i}.currency`,
        c.currency || defaultCurrency(enums, ctx.record.source?.type),
        flatPairs(enums, "currencies"), { empty: false });
      cur.setAttribute("aria-label", labelFor("cost[].currency"));
      cur.addEventListener("change", (e) => {
        cost[i].currency = e.target.value;
        ctx.onChange();
      });
      const amt = h("input", {
        // A preset or a carried-over record names the currency only; an invented 1 would pass as a real price.
        type: "number", step: 1, min: 1, value: c.amount ?? "",
        "data-field": `cost.${i}.amount`,
        "aria-label": labelFor("cost[].amount"),
      });
      amt.addEventListener("input", (e) => {
        cost[i].amount = parseInt(e.target.value, 10) || 0;
        ctx.onChange();
      });
      const rm = h("button", { type: "button", class: "btn-mini", "aria-label": t("form.cost.remove") }, "x");
      rm.addEventListener("click", () => {
        cost.splice(i, 1);
        ctx.onChange();
        rerender();
      });
      wrap.append(h("div", { class: "cost-row" }, cur, amt, rm));
    });
    // A second price is for a second currency of the same offer or should be an additional record
    const add = h("button", {
      type: "button", class: "btn-mini",
      title: t("form.cost.add.tip"),
    }, t("form.cost.add"));
    add.addEventListener("click", () => {
      const used = new Set(cost.map((c) => c.currency));
      const preferred = defaultCurrency(enums, ctx.record.source?.type);
      cost.push({
        currency: [preferred, ...currencies].find((c) => c && !used.has(c)) || preferred,
        amount: 1,
      });
      ctx.onChange();
      rerender();
    });
    wrap.append(add);
  };
  rerender();
  return wrap;
}

// source.note

const draftNotes = new WeakMap();

// Attach a new definition to the same contribution only when its record is saved.
export function saveNoteDefinition(record, state) {
  const draft = draftNotes.get(record);
  if (!draft) {
    const key = record.source?.note;
    if (typeof key === "string" && key.startsWith("SI_FURC_NOTE_") && !state.enums.note_strings?.some(e => e.symbol === key))
      return t("form.note.missing");
    return "";
  }
  const key = record.source.note;
  if (key !== "SI_FURC_NOTE_" + draft.suffix) return "";
  if (!draft.confirmed) return t("form.note.confirm");
  if (!/^[A-Z][A-Z0-9_]*$/.test(draft.suffix)) return t("form.note.invalid_key");
  const existing = state.enums.note_strings.find(e => e.symbol === key);
  if (existing?.name === draft.text) return "";
  if (existing || libraryStrings().en?.[key]) return t("form.note.collision");
  const meta = { si: key, name: draft.text };
  const result = queueEnumValue(state, "note_strings", key, meta);
  if (!result.ok) return result.error;
  draftNotes.delete(record);
  return "";
}

function noteSuggestions(wrap, txt, choices, choose, emptyHint) {
  // Bound DOM work even when the item picker searches the entire catalogue.
  const resultLimit = 40;
  const heading = h("summary", {}, t("form.note.browse", { n: choices.size }));
  const results = h("div", { class: "note-results" });
  const list = h("details", { hidden: !choices.size }, heading, results);
  function suggestNotes(query = "") {
    const words = query.toLowerCase().trim().split(/\s+/);
    const matches = [...choices].filter(([key, name]) => {
      const label = name.toLowerCase();
      const haystack = label + " " + String(key).toLowerCase();
      return words.every(word => {
        if (haystack.includes(word)) return true;
        // Allow skipped letters, e.g. "lng sld" for "No longer sold".
        let i = 0;
        for (const c of label) if (c === word[i]) i++;
        return i === word.length;
      });
    });
    heading.textContent = t(query ? "form.note.matches" : "form.note.browse", { n: matches.length });
    results.replaceChildren(...matches.slice(0, resultLimit).map(([key, name]) =>
      h("button", { type: "button", onclick: () => {
        txt.value = name;
        choose(key);
        txt.focus();
        list.open = false;
      } }, name)));
    if (matches.length > resultLimit) results.append(t("form.note.more", { n: resultLimit }));
    if (!matches.length) results.append(t(emptyHint));
  }
  if (choices.size <= resultLimit) suggestNotes();
  else list.addEventListener("toggle", () => { if (list.open && !results.childNodes.length) suggestNotes(); });
  txt.addEventListener("focus", () => {
    suggestNotes();
    list.open = true;
  });
  txt.addEventListener("keydown", e => {
    if (e.key === "ArrowDown" && results.firstElementChild) {
      e.preventDefault();
      list.open = true;
      results.firstElementChild.focus();
    }
  });
  wrap.addEventListener("keydown", e => {
    if (e.key === "Escape" && list.open) {
      e.stopPropagation();
      txt.focus();
      list.open = false;
    }
  });
  txt.addEventListener("input", () => {
    suggestNotes(txt.value.trim());
    list.open = true;
  });
  return list;
}

function renderNoteField(ctx, id) {
  const source = ctx.record.source;
  const references = NOTE_REFERENCE_TYPES.has(source.type);
  if (!references && typeof source.note !== "object") return customNote(ctx, id);
  const wrap = h("div", { class: "note-field" });
  const kinds = Object.keys(NOTE_GROUPS);
  const labels = {
    custom: t("form.note.custom"), zone: t("form.note.zone"), npc: t("form.note.npc"),
    item: t("form.note.item"), event: t("form.note.event"), craft: t("form.note.craft"),
  };
  const options = kind => ({ value: kind, label: labels[kind] });
  const parts = Array.isArray(source.note) ? [...source.note]
    : source.note && typeof source.note === "object" ? [source.note] : [];

  function sync() {
    draftNotes.delete(ctx.record);
    if (!parts.length) delete source.note;
    else source.note = parts.length === 1 ? parts[0] : [...parts];
    ctx.onChange();
  }

  function draw() {
    wrap.replaceChildren();
    const available = references ? kinds : [];
    for (const [index, part] of (parts.length ? parts : [null]).entries()) {
      const [kind, current] = part ? Object.entries(part)[0] || [] : ["custom"];
      const fieldId = index ? id + "-" + index : id;
      const types = parts.length > 1 ? available : ["custom", ...available];
      const select = selectFromPairs(fieldId + "-type", kind, types.map(options), { empty: false });
      select.setAttribute("aria-label", t("form.note.type"));
      select.addEventListener("change", () => {
        if (select.value === "custom") parts.length = 0;
        else parts[index] = { [select.value]: "" };
        sync();
        draw();
        wrap.querySelectorAll('[data-field="source.note"]')[index]?.focus();
      });
      if (!part) {
        const custom = customNote(ctx, fieldId);
        custom.querySelector(".note-combo").prepend(select);
        wrap.append(custom);
        continue;
      }
      const keys = kind === "item" ? noteItemIds() : symbolsOf(ctx.enums, NOTE_GROUPS[kind]);
      const choices = new Map(keys.map(key => {
        const name = noteLabel(ctx.enums, { [kind]: key });
        return [key, kind === "item" ? name + " (" + key + ")" : name];
      }));
      const txt = h("input", { id: fieldId, autocomplete: "off", "data-field": "source.note",
        "aria-label": labels[kind], placeholder: t("form.note.search"),
        value: choices.get(current) || noteLabel(ctx.enums, part) });
      const choose = key => {
        parts[index] = { [kind]: key };
        txt.setAttribute("aria-invalid", String(!key));
        sync();
      };
      const box = h("div", { class: "note-field" });
      const list = noteSuggestions(box, txt, choices, choose, "form.note.no_reference");
      txt.addEventListener("input", () => choose(""));
      box.append(h("div", { class: "note-combo" }, select, txt, clearLink(() => {
        parts.splice(index, 1);
        sync();
        draw();
      })), list);
      wrap.append(box);
    }
    if (parts.length && available.length) wrap.append(h("button", {
      "data-action": "add-note",
      type: "button", class: "clear-link", onclick: () => {
        const kind = Object.keys(parts.at(-1))[0];
        parts.push({ [kind]: "" });
        sync();
        draw();
        wrap.querySelectorAll('[data-field="source.note"]')[parts.length - 1].focus();
      },
    }, t("form.note.alternative")));
  }
  draw();
  return wrap;
}

function customNote(ctx, id) {
  const source = ctx.record.source;
  const wrap = h("div", { class: "note-field" });
  const references = NOTE_REFERENCE_TYPES.has(source.type);
  const mixed = source.note === MIXED;
  const choices = new Map((ctx.enums.note_strings || []).map(e => [e.symbol, e.name]));
  const english = libraryStrings().en || {};
  for (const event of ctx.enums.events || []) {
    if (event.si && !references) choices.set(event.si, english[event.si] || event.name);
  }
  const uses = new Map();
  for (const row of ctx.opts.records || []) {
    const key = row.source?.note;
    if (typeof key !== "string" || !key) continue;
    if (!uses.has(key)) uses.set(key, []);
    uses.get(key).push(row.id ?? row.blueprint);
    if (english[key] && (!references || key === source.note || !key.startsWith("SI_FURC_EVENT_"))) {
      choices.set(key, english[key]);
    }
  }
  const pending = draftNotes.get(ctx.record);
  const current = mixed ? "" : source.note || "";
  const txt = h("input", { type: "text", id, autocomplete: "off",
    value: pending?.text ?? choices.get(current) ?? current,
    placeholder: t(NOTE_PLACEHOLDER[source.type] || "form.note.placeholder"),
    "data-field": "source.note" });
  const usedBy = h("details", {});
  const showUses = key => {
    const ids = uses.get(key) || [];
    usedBy.hidden = !ids.length;
    usedBy.replaceChildren(h("summary", {}, t("form.note.uses", { n: ids.length })),
      h("span", {}, [...new Set(ids)].join(", ")));
  };
  showUses(current);
  const suffix = h("input", { type: "text", value: pending?.suffix || "",
    "aria-label": t("form.note.key"), pattern: "[A-Z][A-Z0-9_]*" });
  const confirm = h("input", { type: "checkbox", "aria-required": "true", checked: pending?.confirmed });
  const keyRow = h("div", { hidden: !pending },
    h("label", {}, h("span", { class: "muted" }, "SI_FURC_NOTE_"), suffix),
    h("label", { class: "note-create" }, confirm, t("form.note.create")));
  confirm.addEventListener("change", () => {
    const draft = draftNotes.get(ctx.record);
    if (draft) draft.confirmed = confirm.checked;
    ctx.onChange();
  });
  const update = (suggest, selectedKey) => {
    const text = txt.value.trim();
    const match = selectedKey || [...choices].find(([key, name]) =>
      key === text || name.trim().toLowerCase() === text.toLowerCase())?.[0];
    draftNotes.delete(ctx.record);
    keyRow.hidden = !text || !!match;
    showUses(match);
    if (!text) {
      if (mixed) source.note = MIXED;
      else delete source.note;
    } else if (match) {
      source.note = match;
    } else {
      if (suggest) suffix.value = text.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
      source.note = "SI_FURC_NOTE_" + suffix.value;
      confirm.checked = false;
      draftNotes.set(ctx.record, { text, suffix: suffix.value, confirmed: false });
    }
    ctx.onChange();
  };
  const list = noteSuggestions(wrap, txt, choices, key => update(false, key), "form.note.none");
  txt.addEventListener("input", () => update(true));
  suffix.addEventListener("input", () => update(false));
  wrap.append(h("div", { class: "note-combo" }, txt, clearLink(() => {
    txt.value = "";
    txt.focus();
    update(true);
  })), list, keyRow, usedBy);
  return wrap;
}

// One source field

function sourceControl(ctx, field, id) {
  const source = ctx.record.source;
  const enums = ctx.enums;
  const value = source[field] ?? "";
  const name = `source.${field}`;

  if (field === "note") return { widget: renderNoteField(ctx, id), block: true };

  let widget;
  let block = false;
  if (field === "crate") {
    // Newest season first.
    const pairs = cratesDesc(enums)
      .map((c) => symbolOf(c))
      .filter((sym) => sym === value || !isUndefinedInLibrary(enums, "crates", sym))
      .map((sym) => ({
        value: sym,
        label: crateLabel(enums, sym) +
          (isUndefinedInLibrary(enums, "crates", sym) ? t(NOT_IN_GAME_DATA) : ""),
      }));
    widget = selectFromPairs(name, value, pairs);
  } else if (field === "subtype") {
    widget = selectFromPairs(name, value, flatPairs(enums, subtypeVocab(source.type)), { grouped: true });
  } else if (field === "locations") {
    return { widget: renderPlacements(ctx, id), block: true };
  } else if (field === "packs" && value !== MIXED) {
    return { widget: renderPackList(ctx, id), block: true };
  } else if (ENUM_FIELD[field] && enums[ENUM_FIELD[field]]) {
    widget = selectFromPairs(name, value, optionPairs(enums, ENUM_FIELD[field], value));
  } else if (INT_LIST_FIELDS.has(field)) {
    return { widget: renderIntList(ctx, field, id), block: true };
  } else if (BOOL_FIELDS.has(field)) {
    const box = h("input", { type: "checkbox", id, "data-field": name });
    box.checked = value === true;
    // A batch draft with mixed values stays untouched until the box is clicked.
    box.indeterminate = value === MIXED;
    box.addEventListener("change", (e) => {
      if (e.target.checked) source[field] = true;
      else delete source[field];
      ctx.onChange();
    });
    return { widget: box, block };
  } else {
    const mixed = value === MIXED;
    widget = h("input", {
      type: INT_FIELDS.has(field) ? "number" : "text",
      step: INT_FIELDS.has(field) ? 1 : null,
      value: mixed ? "" : value, id, "data-field": name,
      placeholder: mixed ? mixedLabel() : null,
    });
  }
  if (widget.tagName === "SELECT") widget.id = id;

  if (widget.tagName === "SELECT") {
    widget.addEventListener("change", (e) => {
      if (e.target.value === "") delete source[field];
      else source[field] = e.target.value;
      ctx.onChange();
    });
  } else {
    const wasMixed = value === MIXED;
    widget.addEventListener("input", (e) => {
      const raw = e.target.value;
      // Emptying a mixed field again means leaving it alone, not clearing it on every ticked record.
      if (raw === "") {
        if (wasMixed) source[field] = MIXED;
        else delete source[field];
      } else if (/^-?\d+$/.test(raw)) source[field] = parseInt(raw, 10);
      else source[field] = raw;
      ctx.onChange();
    });
  }
  return { widget, block };
}

// A value the library does not define is read-only in the reduced view: the contributor must not "fix" it by inventing a different crate season.
function sourceRow(ctx, field) {
  const source = ctx.record.source;
  const enums = ctx.enums;
  const path = `source.${field}`;
  const required = (ctx.contract?.required || []).includes(field);
  const id = ctx.uid(path.replace(/\./g, "-"));
  const enumKey = ENUM_FIELD[field];

  if (ctx.opts.partition === "reduced" && enumKey &&
      isUndefinedInLibrary(enums, enumKey, source[field])) {
    const r = row(fieldLabel(ctx, path, { required }),
      readonlyValue(optionText(enums, enumKey, source[field])));
    r.classList.add("is-locked");
    return r;
  }
  if (source[field] === MIXED && (field === "locations" || INT_LIST_FIELDS.has(field))) {
    return row(fieldLabel(ctx, path, { required }), readonlyValue(mixedLabel()));
  }

  const { widget, block } = sourceControl(ctx, field, id);
  return row(fieldLabel(ctx, path, { required, forId: id }), widget,
    findingLines(ctx, path), block);
}

// The raw finding text stays in the title, for a maintainer.
// Each arrives in a host carrying the path, empty host and all, so `refreshFindings` can repaint a field without a rebuild, which would take the focus out of the control being typed into.
function findingLines(ctx, path) {
  return [h("div", { class: "field-findings", "data-findings": path },
    ...messageLines(ctx, path))];
}

function messageLines(ctx, path) {
  const out = [];
  const line = (cls, f) => h("p", { class: cls, title: `${f.field}: ${f.message}` },
    messageFor(f));
  // A bad amount has no row of its own, so the price row takes every `cost.<i>.<field>` finding.
  const mine = (f) => f.field === path || (path === "cost" && /^cost\./.test(f.field || ""));
  for (const f of ctx.findings.errors || []) {
    if (mine(f)) out.push(line("field-error", f));
  }
  for (const f of ctx.findings.warnings || []) {
    if (mine(f)) out.push(line("field-warn", f));
  }
  return out;
}

// Envelope rows

function versionRow(ctx) {
  const id = ctx.uid("availability-version");
  const enums = ctx.enums;
  const sel = selectFromPairs("availability.version", ctx.record.availability.version,
    versionsDesc(enums).map((v) => {
      const sym = symbolOf(v);
      return { value: sym, label: versionLabel(enums, sym) };
    }));
  sel.id = id;
  sel.addEventListener("change", (e) => {
    if (e.target.value === "") delete ctx.record.availability.version;
    else ctx.record.availability.version = e.target.value;
    ctx.onChange();
  });
  return row(fieldLabel(ctx, "availability.version", { required: true, forId: id }), sel,
    findingLines(ctx, "availability.version"));
}

function costRow(ctx) {
  // A batch edits one price: a repeater has no "mixed" state.
  const open = ctx.opts.partition === "open" && !ctx.opts.batch;
  const id = ctx.uid("cost-0-amount");
  // The repeater has no single control to point a label at; its rows carry their own aria-labels.
  const label = fieldLabel(ctx, "cost", { forId: open ? null : id });
  const control = open ? renderCostRows(ctx) : renderCostSingle(ctx, id);
  return row(label, control, findingLines(ctx, "cost"), open);
}

// Emptying a date the record had writes an explicit null; emptying one just typed removes the key, so a clean record stays clean.
function dateInput(ctx, path, onPaint) {
  const key = path.slice("availability.".length);
  const av = ctx.record.availability;
  const id = ctx.uid(path.replace(/\./g, "-"));
  const mixed = av[key] === MIXED;
  const input = h("input", {
    type: "date", id, value: mixed ? "" : av[key] ?? "", "data-field": path,
    title: mixed ? mixedLabel() : null,
  });
  input.addEventListener("input", (e) => {
    const raw = e.target.value;
    if (raw === "") {
      // Emptying a mixed date again leaves every ticked record's own date alone
      if (mixed) av[key] = MIXED;
      else if (ctx.origAvail.has(key)) av[key] = null;
      else delete av[key];
    } else {
      av[key] = raw;
    }
    onPaint();
    ctx.onChange();
  });
  return { id, input };
}

function datesGroup(ctx, paths) {
  const wrap = h("div", { class: "dates-group" });
  for (const path of paths) {
    const { id, input } = dateInput(ctx, path, () => {});
    const hint = ctx.record.availability[path.slice("availability.".length)] === MIXED
      ? h("span", { class: "muted" }, ` ${mixedLabel()}`) : null;
    wrap.append(row(fieldLabel(ctx, path, { forId: id }), hint ? h("span", {}, input, hint) : input, findingLines(ctx, path)));
  }
  return wrap;
}

function rarityRow(ctx) {
  const id = ctx.uid("rarity");
  const sel = selectFromPairs("rarity", ctx.record.rarity ?? "", flatPairs(ctx.enums, "rarities"));
  sel.id = id;
  sel.addEventListener("change", (e) => {
    if (e.target.value) ctx.record.rarity = e.target.value;
    else delete ctx.record.rarity;
    ctx.onChange();
  });
  return row(fieldLabel(ctx, "rarity", { forId: id }), sel, findingLines(ctx, "rarity"));
}

// A source key no contract names. validate.js makes it a blocking error, so without this removable row the record is unsaveable from every surface.
function orphanRow(ctx, path) {
  const field = path.slice("source.".length);
  const value = ctx.record.source[field];
  const label = fieldLabel(ctx, path);
  const rm = h("button", { type: "button", class: "btn-mini btn-remove" }, t("form.orphan.remove"));
  rm.addEventListener("click", () => {
    delete ctx.record.source[field];
    ctx.onChange();
    ctx.rerender();
  });
  const r = row(label, h("div", { class: "orphan-value" },
    readonlyValue(Array.isArray(value) ? value.join(", ") : String(value ?? "")), rm),
  findingLines(ctx, path));
  r.classList.add("orphan-row");
  return r;
}

function batchNoteRow(ctx) {
  const notes = h("textarea", { rows: 2, "data-field": "notes",
    placeholder: ctx.record.notes === MIXED ? mixedLabel() : t("form.batch_note.placeholder") });
  notes.value = ctx.record.notes === MIXED ? "" : ctx.record.notes ?? "";
  notes.addEventListener("input", () => {
    if (notes.value.trim()) ctx.record.notes = notes.value;
    else if (ctx.opts.mixed?.has("notes")) ctx.record.notes = MIXED;
    else delete ctx.record.notes;
    ctx.onChange();
  });
  return row(fieldLabel(ctx, "notes"), notes, [], true);
}

// Site-only fieldset

function siteOnlyFieldset(ctx) {
  const mode = ctx.opts.webviewOnly || "edit";
  const fs = h("fieldset", { class: "form-fieldset form-fieldset-site" },
    h("legend", {}, t("form.site_only")));
  const record = ctx.record;

  if (mode === "readonly") {
    let any = false;
    for (const field of SITE_ONLY_FIELDS) {
      if (!hasSiteValue(record, field)) continue;
      any = true;
      fs.append(row(fieldLabel(ctx, field), readonlyValue(record[field]), [], true));
    }
    if (!any) fs.append(h("p", { class: "muted site-only-empty" }, t("form.site_only.empty")));
    return fs;
  }

  const notesId = ctx.uid("notes");
  const notes = h("textarea", {
    rows: 2, id: notesId,
    placeholder: t("form.optional"),
    "data-field": "notes",
  });
  notes.value = record.notes ?? "";
  notes.addEventListener("input", (e) => {
    const v = e.target.value;
    if (v.trim() === "") delete record.notes;
    else record.notes = v;
    ctx.onChange();
  });
  fs.append(row(fieldLabel(ctx, "notes", { forId: notesId }), notes, [], true));
  return fs;
}

// The form

/**
 * @param {object} [opts]
 * @param {"reduced"|"open"} [opts.partition="open"]
 * @param {boolean} [opts.allowIdEdit=false] true only for a new record
 * @param {boolean} [opts.allowTypeChange=true]
 * @param {"edit"|"readonly"|"hidden"} [opts.webviewOnly="edit"]
 * @param {string} [opts.idPrefix=""] prefixed onto every DOM id, so two forms can be open at once
 * @param {{errors:Array,warnings:Array}} [opts.findings]
 */
// Separately sold master writ recipes move into a folio once one is released; a folio itself never does, and neither does anything that is not crafted.
export function canMoveToFolio(record) {
  return record?.source?.type === "writ_vendor" && !record.container
    && Number.isInteger(record.id) && Number.isInteger(record.blueprint);
}

export function renderForm(record, enums, onChange, opts = {}) {
  record.source ??= { type: enums.source_types[0] };
  record.cost ??= [];
  record.availability ??= { version: latestVersion(enums) };

  const prefix = opts.idPrefix ? `${opts.idPrefix}-` : "";
  const form = h("form", {
    class: `edit-form ${opts.partition === "reduced" ? "is-reduced" : "is-open"}`,
    onSubmit: (e) => e.preventDefault(),
  });

  const ctx = {
    record, enums, opts,
    onChange: typeof onChange === "function" ? onChange : () => {},
    findings: opts.findings || { errors: [], warnings: [] },
    // Emptying a key the record arrived with writes null; emptying one the contributor added removes it.
    origAvail: new Set(Object.keys(record.availability)),
    seq: 0,
    uid: (s) => `${prefix}${s}`,
    contract: null,
    // Kept across a rebuild so changing the source type does not shut the expander under the contributor.
    expanderOpen: opts.expanderOpen === true,
    rerender: () => build(),
  };

  function build() {
    form.innerHTML = "";
    ctx.seq = 0;
    ctx.contract = enums.source_type_contracts?.[record.source.type] || null;
    // ctx.findings, not opts.findings: a rebuild after a repaint must partition on the current findings.
    const part = partitionFields(record, enums.source_type_contracts, ctx.findings);

    const game = h("fieldset", { class: "form-fieldset form-fieldset-game" },
      h("legend", {}, t("form.game")));

    // The reduced partition omits the id and source-type rows: the quick-edit header already states both.
    const reduced = opts.partition === "reduced";
    // Batch edit's several-records panel: only the source, the price and the game update, each MIXED where the ticked records disagree.
    const batch = opts.batch === true;

    for (const field of ["id", "blueprint"]) {
      if (!opts.allowIdEdit && record[field] == null) continue;
      const idId = ctx.uid(field);
      const idInput = h("input", { type: "number", min: "1", step: "1", id: idId, value: record[field] ?? "", "data-field": field });
      if (opts.allowIdEdit) {
        idInput.addEventListener("input", (e) => {
          if (e.target.value === "") delete record[field];
          else record[field] = Number(e.target.value);
          ctx.onChange();
        });
      } else {
        idInput.readOnly = true;
        idInput.classList.add("is-readonly");
      }
      if (!reduced && !batch) {
        game.append(row(h("label", { for: idId }, field === "id" ? t("form.id") : t("form.blueprint")), idInput,
          findingLines(ctx, field)));
      }
    }
    if (!reduced && !batch && opts.allowIdEdit) {
      game.append(h("p", { class: "muted" }, t("form.id.hint")));
    }
    if (!reduced && !batch && typeof opts.onPair === "function"
        && (record.source?.type === "recipe" || record.blueprint != null)) {
      const pair = h("button", { type: "button", class: "btn-mini form-pair" },
        t("browse.pair"));
      pair.addEventListener("click", () => opts.onPair());
      game.append(row(h("span", {}), pair));
    }
    if (!reduced && !batch && typeof opts.onFolio === "function" && canMoveToFolio(record)) {
      const folio = h("button", { type: "button", class: "btn-mini form-folio" }, t("browse.move_to_folio"));
      folio.addEventListener("click", () => opts.onFolio());
      game.append(row(h("span", {}), folio));
    }

    if (opts.allowTypeChange === false) {
      if (!reduced) {
        game.append(row(fieldLabel(ctx, "source.type"),
          readonlyValue(sourceTypeLabel(record.source.type))));
      }
    } else {
      const typeId = ctx.uid("source-type");
      const typeSel = selectFromPairs("source.type", record.source.type,
        orderedSourceTypes(enums.source_types).map((t) => ({ value: t, label: sourceTypeLabel(t) })));
      typeSel.id = typeId;
      typeSel.addEventListener("change", (e) => {
        // Carry the whole source across: a field the new type does not feature renders after the ones it does. `_category` is re-derived by the caller.
        const next = e.target.value;
        const carried = { type: next };
        for (const [k, v] of Object.entries(record.source)) {
          if (k !== "type") carried[k] = v;
        }
        // A subtype belongs to its type's vocabulary; carrying one the new type lacks makes the record invalid.
        if (carried.subtype != null && !symbolsOf(enums, `${next}_subtypes`).includes(carried.subtype)) {
          delete carried.subtype;
        }
        record.source = next === "ignored" ? { type: next } : carried;
        if (next === "ignored") record.cost = [];
        ctx.onChange();
        build();
      });
      game.append(row(fieldLabel(ctx, "source.type", { required: true, forId: typeId }), typeSel,
        findingLines(ctx, "source.type")));
    }

    // A preset already says what the record is, and none of them is a container.
    if (!batch && !reduced && !opts.hideContainerKind) {
      const kind = selectFromPairs("container", record.container || "", [
        { value: "", label: t("form.container.none") }, { value: "books", label: t("form.container.books") }, { value: "folio", label: t("folio.fallback") },
      ]);
      kind.addEventListener("change", () => {
        if (kind.value) record.container = kind.value; else delete record.container;
        ctx.onChange();
      });
      game.append(row(h("label", {}, t("form.container")), kind));
    }

    // No one contract to lay mixed source kinds out by, so only what every kind has is offered.
    if (batch && record.source.type === MIXED) {
      game.append(h("p", { class: "muted" },
        t("form.mixed_kinds")));
      game.append(costRow(ctx), versionRow(ctx), datesGroup(ctx, AVAIL_DATES), batchNoteRow(ctx));
      form.append(game);
      return;
    }

    if (part.noContract) {
      game.append(h("p", { class: "no-contract" },
        t("form.no_contract", { kind: record.source.type })));
      for (const path of part.orphans) game.append(orphanRow(ctx, path));
      form.append(game);
      if ((opts.webviewOnly || "edit") !== "hidden") form.append(siteOnlyFieldset(ctx));
      return;
    }

    // Quick Edit leaves out rarity always, and the last-seen date outside Luxury records.
    const quickHidden = (p) => reduced && (p === "rarity" ||
      ((p === DATES_GROUP || AVAIL_DATES.includes(p)) && record.source.type !== "luxury"));
    const visible = part.visible.filter((p) => !quickHidden(p));

    const visibleDates = AVAIL_DATES.filter((d) => visible.includes(d));
    let datesDone = false;
    for (const path of visible) {
      if (batch && !BATCH_PATHS.has(path) && !path.startsWith("source.")) continue;
      if (path === "cost") game.append(costRow(ctx));
      else if (path === "availability.version") game.append(versionRow(ctx));
      else if (path === "rarity") game.append(rarityRow(ctx));
      else if (AVAIL_DATES.includes(path)) {
        if (datesDone) continue;
        datesDone = true;
        game.append(datesGroup(ctx, visibleDates));
      } else if (path.startsWith("source.")) game.append(sourceRow(ctx, path.slice(7)));
    }

    for (const path of part.orphans) game.append(orphanRow(ctx, path));

    // The expander holds only empty fields, so it is an add control and is labelled as one.
    const addable = batch
      ? part.addable.filter((p) => p.startsWith("source.") || p === DATES_GROUP || p === "cost")
      : part.addable.filter((p) => !quickHidden(p));
    if (addable.length) {
      const body = h("div", { class: "add-detail-body" });
      for (const path of addable) {
        if (path === DATES_GROUP) {
          body.append(datesGroup(ctx, AVAIL_DATES.filter((d) => !part.visible.includes(d))));
        } else if (path === "rarity") {
          body.append(rarityRow(ctx));
        } else if (path === "cost") {
          body.append(costRow(ctx));
        } else if (path.startsWith("source.")) {
          body.append(sourceRow(ctx, path.slice(7)));
        }
      }
      const det = h("details", { class: "add-detail" },
        h("summary", {}, t("form.add_detail", { n: addable.length })), body);
      det.open = ctx.expanderOpen === true;
      det.addEventListener("toggle", () => {
        ctx.expanderOpen = det.open;
        ctx.opts.onExpanderToggle?.(det.open);
      });
      game.append(det);
    }

    if (batch) game.append(batchNoteRow(ctx));
    form.append(game);
    if (!batch && (opts.webviewOnly || "edit") !== "hidden") {
      form.append(siteOnlyFieldset(ctx));
    }
  }

  // Repaints each field's findings and mark in place, keeping focus and caret. Moving a field between the visible rows and the expander needs a rebuild.
  form.refreshFindings = (findings) => {
    ctx.findings = findings || { errors: [], warnings: [] };
    for (const host of form.querySelectorAll("[data-findings]")) {
      host.innerHTML = "";
      for (const line of messageLines(ctx, host.getAttribute("data-findings"))) {
        host.append(line);
      }
      const r = host.closest(".form-row");
      if (r) markRow(r);
    }
  };

  build();
  return form;
}
