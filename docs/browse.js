import { containerContents, containerParents, containerIndex, containerLabel } from "./containers.js";
import {
  versionLabel, labelOf, entryOf, isNoteSymbol, noteLabel, placementsText,
  effectivePlacementsText, sortBySourcePriority, isUnknownId,
} from "./data.js";
import {
  buildTaxonomy, recordsForLeaves, enumerateLeaves,
} from "./taxonomy.js";
import {
  labelFor, tipFor, sourceTypeLabel, valueLabel, subtypeVocab,
  NOT_IN_GAME_DATA, ID_NOT_RECORDED, t, tn, translateTree,
} from "./lexicon.js";
import { SOURCE_ENUM_FIELD } from "./validate.js";
import { SITE_ONLY_FIELDS, canMoveToFolio } from "./form.js";
import { leafOf, listsWith, onListsChange, openAddToList, starButton } from "./lists.js";
import { knowledgeMarker, onKnowledgeChange } from "./knowledge.js";
import { tradingLinkGroups, isTradeable, costNode } from "./external-links.js";
import { language } from "./prefs.js";
// Re-exported: this module was the helpers' original home.
export { originOf, sortBySourcePriority } from "./data.js";

// A card's least height plus its bottom margin; the guess for a card not drawn yet. Cards grow with their content, so drawn ones are measured.
const CARD_H = 98;
const CARD_OVERSCAN = 6;

const SOURCE_FIELD_ENUM = SOURCE_ENUM_FIELD;

// A card names up to this many of the lists an item is on (one on a narrow screen), then just counts them.
const MAX_LIST_PILLS = 5;
const PILL_CHARS = 10;
const wideCards = matchMedia("(min-width: 761px)");
function pillText(name) {
  const chars = [...name];
  return chars.length > PILL_CHARS ? `${chars.slice(0, PILL_CHARS).join("")}…` : name;
}

// Identifying fields first; unlisted fields follow in record order.
const FIELD_ORDER = [
  "vendor", "locations", "note", "event", "container",
  "book_container", "crate", "packs", "bundle", "tome", "companion", "houses", "quest",
  "achievement", "skill_line", "skill_rank", "npc_class",
  "npc_group", "subtype", "rarity", "leads",
];

function plainLabel(text) {
  const s = String(text ?? "");
  const i = s.indexOf("^");
  return i === -1 ? s : s.slice(0, i);
}

// Set by browseMask; null until the names reference data is in.
let gameName = () => null;
const NAMED_ID_KINDS = { achievement: "achievements", quest: "quests" };

function namedId(kind, id, fallback) {
  const name = gameName(kind, id);
  return name ? `${name} (${id})` : fallback;
}

function valueText(key, value, type, enums) {
  if (isUnknownId(enums, key, value)) return t(ID_NOT_RECORDED);
  if (NAMED_ID_KINDS[key] && Number.isInteger(value)) return namedId(NAMED_ID_KINDS[key], value, String(value));
  if (key === "subtype" && typeof value === "string") {
    return valueLabel(subtypeVocab(type), value);
  }
  if (key === "rarity" && typeof value === "string") {
    return valueLabel("rarities", value);
  }
  if (key === "locations" && Array.isArray(value)) {
    return placementsText(enums, value);
  }
  const vocab = SOURCE_FIELD_ENUM[key];
  // A symbol list (packs) reads as its labels
  if (vocab && Array.isArray(value)) return value.map((v) => valueText(key, v, type, enums)).join(", ");
  if (vocab && typeof value === "string") {
    const entry = entryOf(enums, vocab, value);
    const label = plainLabel(labelOf(enums, vocab, value)) || value;
    return entry && entry.undefined_in_library ? label + t(NOT_IN_GAME_DATA) : label;
  }
  // Empty means "comes furnished with a house nobody has named yet", not "no house"
  if (key === "houses" && Array.isArray(value)) {
    return value.length
      ? value.map((id) => namedId("houses", id, t("browse.collectible", { id }))).join(", ")
      : t("browse.house_unknown");
  }
  if (Array.isArray(value)) return value.join(", ");
  return String(value);
}

export function browseMask(deps) {
  const {
    state, $, elem, nameOf, itemLinkAnchor, itemIconImg, validateRecord,
    sourceDetail, messageFor, recordsForItem,
  } = deps;

  if (typeof deps.gameName === "function") gameName = deps.gameName;

  // A crafted record is keyed by the blueprint; where the reference overlay knows the pair, the furnishing is shown and the recipe is the footnote.
  const craftedItem = (id) =>
    (typeof deps.craftedItem === "function" ? deps.craftedItem(id) : null);

  const view = {
    value: "",
    leaves: [],
    search: "",
    category: "", // "c:<id>" a category, "s:<id>" a subcategory
    style: "",
    skill: "",
    list: [],
    selectedKey: null,
    tax: null,
  };

  let pendingFilter = deps.initialFilter || null;

  // Quick Edit's modal sits over this mask, so a save never passes through onShow(); redraw on its save event.
  document.addEventListener("furcat:quick-edit-saved", () => {
    if ($("#browse-grid")) onShow();
  });
  onListsChange(() => { if ($("#browse-grid")) renderGrid(); });
  onKnowledgeChange(() => {
    if (!$("#browse-grid")) return;
    renderGrid();
    if (view._detailItem) renderDetail();
  });

  function taxonomy() {
    view.tax = buildTaxonomy(state.enums || {}, state.records || []);
    return view.tax;
  }

  function leafLabel(leaf) {
    const i = String(leaf).indexOf(":");
    if (i === -1) return sourceTypeLabel(leaf);
    const type = leaf.slice(0, i);
    return `${sourceTypeLabel(type)} - ${valueLabel(subtypeVocab(type), leaf.slice(i + 1))}`;
  }

  function leavesForType(type) {
    return enumerateLeaves(state.enums || {})
      .filter((l) => l === type || l.startsWith(`${type}:`));
  }

  // The game's own grouping of a furnishing (category, subcategory, style), from the reference metadata.
  // Only groups that hold a catalogued item are offered; the game's id space also covers mounts, pets and assistants.
  const referenceData = deps.referenceData;
  let gameGroups = null; // { categories: Map<cat, Set<sub>>, styles: Set<theme>, skills: Set<skill> }, once the metadata has loaded
  let crafts = new Map(); // furnishing id -> crafting skill id
  const groupName = (kind, id) => referenceData.namesOf(language())?.names[kind].get(id)
    || referenceData.namesOf(referenceData.namesLocale)?.names[kind].get(id) || `#${id}`;

  async function loadGameGroups() {
    if (!referenceData?.loadMeta) return;
    const ids = [...new Set(state.records.map((r) => r.id ?? r.blueprint).filter(Number.isInteger))];
    [crafts] = await Promise.all([referenceData.loadCrafts(), referenceData.loadMeta(ids),
      referenceData.loadTranslation(referenceData.namesLocale), referenceData.loadTranslation(language())]);
    const categories = new Map(), styles = new Set();
    for (const id of ids) {
      const m = referenceData.meta(id);
      if (!m?.cat) continue;
      if (!categories.has(m.cat)) categories.set(m.cat, new Set());
      if (m.sub) categories.get(m.cat).add(m.sub);
      if (m.theme) styles.add(m.theme); // 0 is the game's "All Themes"
    }
    // a crafted record is keyed by its blueprint; the skill belongs to the furnishing it makes
    const skills = new Set(ids.map(skillOf).filter(Boolean));
    gameGroups = { categories, styles, skills };
    fillGameGroups();
  }

  const skillOf = (id) => crafts.get(id) ?? crafts.get(craftedItem(id));

  function fillGameGroups() {
    const cat = $("#browse-category"), style = $("#browse-style"), skill = $("#browse-skill");
    if (!cat || !gameGroups) return;
    const byName = (kind) => (a, b) => groupName(kind, a).localeCompare(groupName(kind, b));
    const option = (value, label) => elem("option", { value }, label);
    // A category is its own "all of it" choice. An <optgroup> label cannot be chosen, so the heading is an option,
    // set off in bold, and its subcategories are indented below it. The values carry the ids, never a position.
    cat.replaceChildren(option("", t("browse.any_category")), ...[...gameGroups.categories.keys()].sort(byName("categories")).flatMap((c) => [
      elem("option", { value: `c:${c}`, class: "browse-category-head" }, groupName("categories", c)),
      ...[...gameGroups.categories.get(c)].sort(byName("categories"))
        .map((s) => option(`s:${s}`, `\u00a0└\u00a0${groupName("categories", s)}`)),
    ]));
    style.replaceChildren(option("", t("browse.any_style")),
      ...[...gameGroups.styles].sort(byName("themes")).map((s) => option(String(s), groupName("themes", s))));
    skill.replaceChildren(option("", t("browse.any_skill")),
      ...[...gameGroups.skills].sort(byName("skills")).map((s) => option(String(s), groupName("skills", s))));
    skill.hidden = gameGroups.skills.size === 0; // no dump has brought the skills yet
    cat.value = view.category;
    style.value = view.style;
    skill.value = view.skill;
    cat.disabled = style.disabled = false;
  }

  function inGameGroup(id) {
    if (view.skill && skillOf(id) !== Number(view.skill)) return false;
    if (!view.category && !view.style) return true;
    const m = referenceData.meta(id);
    if (!m) return false;
    if (view.style && m.theme !== Number(view.style)) return false;
    if (!view.category) return true;
    const [level, value] = view.category.split(":");
    return (level === "c" ? m.cat : m.sub) === Number(value);
  }

  // One grid card per item id; an id shows under a group if any of its records matches.
  function filteredRecords() {
    if (!view.leaves.length) return state.records;
    return recordsForLeaves(state.records, view.leaves);
  }

  function buildItemList() {
    const ids = new Set();
    for (const r of filteredRecords()) if (Number.isInteger(r.id ?? r.blueprint)) ids.add(r.id ?? r.blueprint);
    for (const r of filteredRecords()) if (r.source?.part_of) ids.add(r.source.part_of);
    const byId = new Map();
    for (const r of state.records) {
      const id = r.id ?? r.blueprint;
      if (!ids.has(id)) continue;
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push(r);
    }
    const q = view.search;
    const out = [];
    const index = containerIndex(state.records);
    for (const [id, recs] of byId) {
      const contents = index.contents(id);
      // Shown inside its listed container, unless the item also has a record of its own.
      if (recs.every((r) => index.parentIds([r]).some((pid) => byId.has(pid)))) continue;
      if (q) {
        const nm = nameOf(id).toLowerCase();
        if (!nm.includes(q) && !String(id).includes(q) && !recs.some(r => r.blueprint != null && String(r.blueprint).includes(q)) && !contents.some(r => nameOf(r.id ?? r.blueprint).toLowerCase().includes(q) || String(r.id ?? r.blueprint).includes(q) || String(r.blueprint || "").includes(q))) continue;
      }
      if (!inGameGroup(id)) continue;
      out.push({ id, records: recs, contents });
    }
    out.sort((a, b) => a.id - b.id);
    view.list = out;
  }

  // A leaf with zero records is legitimate (leaves are declared, not harvested), so it reads as "nothing here yet".
  function emptyState() {
    const wrap = elem("div", { class: "browse-empty" });
    wrap.append(elem("img", {
      class: "browse-empty-art", src: "./assets/coffer.png", alt: "",
      width: "200", height: "150", loading: "lazy",
    }));
    const q = view.search.trim();
    if (q) {
      wrap.append(elem("p", { class: "browse-empty-lead" },
        t("browse.empty_search")));
      wrap.append(elem("p", { class: "muted" },
        t("browse.empty_search.hint", { name: q })));
    } else {
      wrap.append(elem("p", { class: "browse-empty-lead" }, t("browse.empty")));
      wrap.append(elem("p", { class: "muted" },
        t("browse.empty.hint")));
    }
    return wrap;
  }

  function sourceSummary(item) {
    const labels = [];
    for (const r of item.records) {
      const l = r.source?.type ? sourceTypeLabel(r.source.type) : t("browse.unknown_source");
      if (!labels.includes(l)) labels.push(l);
    }
    if (labels.length <= 3) return labels.join(", ");
    return `${labels.slice(0, 3).join(", ")} +${labels.length - 3}`;
  }

  function render(container) {
    container.innerHTML = `
      <section class="browse-mask">
        <aside class="browse-sidebar">
          <details id="browse-filters" class="browse-filters">
            <summary data-t="browse.source_filter"></summary>
            <ul id="browse-facet-list" class="browse-facet-list"></ul>
          </details>
        </aside>

        <div class="browse-main">
          <div class="browse-toolbar">
            <span class="search-box">
              <input id="browse-search" type="search" data-t-placeholder="browse.search">
              <button id="browse-search-clear" type="button" class="search-clear"
                      data-t-aria-label="browse.search_clear" hidden>×</button>
            </span>
            <select id="browse-category" data-t-aria-label="browse.category" data-t-title="browse.category.tip" disabled><option value="" data-t="browse.any_category"></option></select>
            <select id="browse-style" data-t-aria-label="browse.style" data-t-title="browse.style.tip" disabled><option value="" data-t="browse.any_style"></option></select>
            <select id="browse-skill" data-t-aria-label="browse.skill" data-t-title="browse.skill.tip" hidden><option value="" data-t="browse.any_skill"></option></select>
            <span id="browse-count" class="muted"
                  data-t-title="browse.count.tip"></span>
          </div>
          <div id="browse-scroller" class="browse-scroller">
            <div id="browse-grid" class="browse-grid"></div>
          </div>
        </div>

        <aside id="browse-detail" class="browse-detail" hidden></aside>
      </section>`;
    translateTree(container);

    const narrow = window.matchMedia("(max-width: 760px)");
    const filters = $("#browse-filters");
    filters.open = !narrow.matches;
    filters.querySelector("summary").tabIndex = narrow.matches ? 0 : -1;
    narrow.addEventListener("change", () => {
      filters.open = !narrow.matches;
      filters.querySelector("summary").tabIndex = narrow.matches ? 0 : -1;
      renderGrid();
    });
    filters.addEventListener("toggle", () => renderGrid());
    filters.querySelector("summary").addEventListener("click", (e) => { if (!narrow.matches) e.preventDefault(); });

    let searchTimer = null;
    $("#browse-search").addEventListener("input", (e) => {
      const v = e.target.value.toLowerCase();
      $("#browse-search-clear").hidden = !v;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        view.search = v;
        buildItemList();
        $("#browse-scroller").scrollTop = 0;
        renderGrid();
      }, 150);
    });

    $("#browse-search-clear").addEventListener("click", () => {
      const box = $("#browse-search");
      box.value = "";
      box.dispatchEvent(new Event("input"));
      box.focus();
    });

    for (const [selector, key] of [["#browse-category", "category"], ["#browse-style", "style"], ["#browse-skill", "skill"]]) {
      $(selector).addEventListener("change", (e) => {
        view[key] = e.target.value;
        buildItemList();
        $("#browse-scroller").scrollTop = 0;
        renderGrid();
      });
    }
    loadGameGroups();

    let raf = null;
    $("#browse-scroller").addEventListener("scroll", () => {
      if (raf) return;
      raf = requestAnimationFrame(() => { raf = null; renderGrid(); });
    });

    if (deps.onRefDataShard) {
      deps.onRefDataShard(() => {
        if (!$("#browse-grid")) return;
        renderGrid();
        if (view.selectedKey) renderDetail();
      });
    }

    taxonomy();
    if (pendingFilter) {
      const f = pendingFilter;
      pendingFilter = null;
      applyFilter(f);
      return;
    }
    renderTree();
    buildItemList();
    renderGrid();
  }

  function refresh() {
    renderTree();
    buildItemList();
    const sc = $("#browse-scroller");
    if (sc) sc.scrollTop = 0;
    renderGrid();
  }

  function applyFilter(filter) {
    if (!filter) return;
    if (filter.leaf || filter.leaves) {
      view.leaves = filter.leaves ? [...filter.leaves] : [filter.leaf];
      view.value = filter.leaf ? `leaf:${filter.leaf}` : `leaves:${view.leaves.join(",")}`;
    } else if (filter.type) {
      view.leaves = leavesForType(filter.type);
      view.value = `leaves:${view.leaves.join(",")}`;
    }
    if (filter.query != null) {
      view.search = String(filter.query).toLowerCase();
      const box = $("#browse-search");
      if (box) {
        box.value = filter.query;
        $("#browse-search-clear").hidden = !box.value;
      }
      // A header search addresses the whole catalogue, not the last selected group.
      if (!filter.leaf && !filter.leaves && !filter.type) {
        view.leaves = [];
        view.value = "";
      }
    }
    taxonomy();
    refresh();
  }

  function renderTree() {
    const ul = $("#browse-facet-list");
    if (!ul) return;
    ul.innerHTML = "";

    // A filter can name a single leaf while the sidebar offers groups, so the narrowest entry holding that leaf lights up.
    const focusLeaf = String(view.value).startsWith("leaf:")
      ? String(view.value).slice("leaf:".length) : null;
    let activeKey = view.value;
    if (focusLeaf) {
      for (const g of view.tax?.groups || []) {
        if ((g.leaves || []).includes(focusLeaf)) activeKey = `grp:${g.id}`;
        for (const sg of g.subgroups || []) {
          if (sg.leaves.includes(focusLeaf)) activeKey = `sub:${g.id}/${sg.id}`;
        }
      }
    }

    const mkItem = (key, label, count, extraClass = "") => {
      const li = elem("li", { class: "browse-facet-item" });
      const btn = elem("button", {
        class: "browse-facet-link" + (extraClass ? ` ${extraClass}` : "") +
          (activeKey === key ? " is-active" : ""),
      });
      btn.append(elem("span", { class: "bf-label" }, label));
      btn.append(elem("span", { class: "bf-count" }, String(count)));
      li.append(btn);
      ul.append(li);
      return btn;
    };

    const select = (key, leaves) => {
      view.value = key;
      view.leaves = leaves;
      refresh();
    };

    mkItem("", t("browse.all_items"), state.records.length)
      .addEventListener("click", () => select("", []));

    const tax = view.tax || taxonomy();
    const countOf = (leaves) => leaves.reduce((n, l) => n + (tax.counts[l] || 0), 0);

    for (const g of tax.groups) {
      const own = [...g.leaves, ...(g.subgroups || []).flatMap((sg) => sg.leaves)];
      mkItem(`grp:${g.id}`, g.label, countOf(own))
        .addEventListener("click", () => select(`grp:${g.id}`, own));
      for (const sg of g.subgroups || []) {
        mkItem(`sub:${g.id}/${sg.id}`, sg.label, countOf(sg.leaves), "is-sub")
          .addEventListener("click", () => select(`sub:${g.id}/${sg.id}`, sg.leaves));
      }
    }

    // Every leaf is placed by construction, so "Other" only appears for a leaf the derivation missed.
    if (!tax.catchAll.length) return;
    const other = mkItem("grp:other", t("browse.group_other"), countOf(tax.catchAll));
    other.title = t("browse.group_other.tip");
    other.addEventListener("click", () => select("grp:other", tax.catchAll));
    for (const leaf of tax.catchAll) {
      mkItem(`leaf:${leaf}`, leafLabel(leaf), tax.counts[leaf] || 0, "is-sub")
        .addEventListener("click", () => select(`leaf:${leaf}`, [leaf]));
    }
  }

  // One icon node per item, reused across renders: a fresh <img> paints blank until decoded, even from cache, so rebuilding the cards made icons flicker. Placeholders are not kept - they swap themselves out when a shard lands.
  const iconNodes = new Map();
  function cardIcon(id) {
    const kept = iconNodes.get(id);
    // A failed load (complete, no pixels) already replaced itself with a placeholder; build a new one.
    const failed = kept && kept.complete && kept.naturalWidth === 0;
    if (kept && !failed && !kept.isConnected) return kept;
    const node = itemIconImg(id, nameOf(id) || t("common.item_fallback", { id }));
    if (node.tagName === "IMG") iconNodes.set(id, node);
    return node;
  }

  // Measured card heights by item id, valid for one grid width
  const cardHeights = new Map();
  let heightsWidth = 0, guess = CARD_H, guessed = false;

  function renderGrid() {
    const grid = $("#browse-grid");
    const scroller = $("#browse-scroller");
    // A hidden grid has no width to lay out in; onShow draws it when it comes back.
    if (!grid || !scroller || !grid.clientWidth) return;
    const total = view.list.length;
    if (grid.clientWidth !== heightsWidth) { cardHeights.clear(); heightsWidth = grid.clientWidth; guess = CARD_H; guessed = false; }
    const heightOf = (i) => cardHeights.get(view.list[i].id) ?? guess;

    const scrollTop = scroller.scrollTop;
    const viewH = scroller.clientHeight || 600;
    // Scrolled to the end, the grid is drawn from its last card back, since the guessed heights below would leave it short of the end.
    const atEnd = scrollTop > 0 && scrollTop + viewH >= scroller.scrollHeight - 1;
    let first = 0, top = 0, last = total, rest = 0, anchor = null;
    if (atEnd) {
      first = total;
      for (let h = 0; first > 0 && h < viewH;) h += heightOf(--first);
      first = Math.max(0, first - CARD_OVERSCAN);
      for (let i = 0; i < first; i++) top += heightOf(i);
    } else {
      while (first < total - 1 && top + heightOf(first) <= scrollTop) top += heightOf(first++);
      // The first card in view keeps its place once the cards above it are measured.
      anchor = first;
      for (let n = 0; n < CARD_OVERSCAN && first > 0; n++) top -= heightOf(--first);
      let bottom = top;
      for (last = first; last < total && bottom < scrollTop + viewH;) bottom += heightOf(last++);
      last = Math.min(total, last + CARD_OVERSCAN);
      for (let i = last; i < total; i++) rest += heightOf(i);
    }

    grid.innerHTML = "";
    if (total === 0) {
      grid.append(emptyState());
      $("#browse-count").textContent = tn(0, "common.count_items");
      return;
    }
    if (first > 0) grid.append(spacer(top));

    for (let i = first; i < last; i++) {
      const item = view.list[i];
      const card = elem("div", {
        class: "browse-card" + (item.records.some(r => r.container) ? " browse-container" : "") + (item.records.some((r) => r._key === view.selectedKey) ? " is-selected" : ""),
      });

      const iconWrap = elem("div", { class: "browse-card-icon" });
      iconWrap.append(cardIcon(item.id));
      card.append(iconWrap);

      const body = elem("div", { class: "browse-card-body" });
      const mark = knowledgeMarker(item.id);
      body.append(elem("div", { class: "browse-card-name" }, mark ? [mark, " "] : [], nameOf(item.id) || t("common.no_name")));
      const meta = elem("div", { class: "browse-card-meta muted" });
      const blueprint = item.records.find(r => r.blueprint)?.blueprint;
      meta.append(elem("span", {
        class: "browse-card-id",
      }, `#${item.id}`));
      if (blueprint) {
        meta.append(elem("span", {
          class: "browse-card-recipe",
          title: t("browse.recipe.tip"),
        }, item.records.some(r => r.id) ? t("browse.from_recipe_id", { id: blueprint }) : t("browse.unpaired_blueprint")));
      }
      // An item whose only record is a rumour has no confirmed source and must not look as settled as a verified row.
      const unconfirmed = item.records.every((r) => r.source?.type === "rumour");
      meta.append(elem("span", {
        class: unconfirmed ? "browse-card-src browse-card-unverified" : "browse-card-src",
        ...(unconfirmed ? {
          title: t("browse.unconfirmed.tip"),
        } : {}),
      }, sourceSummary(item)));
      if (item.records.length > 1) {
        meta.append(elem("span", {
          class: "browse-card-n",
          title: t("browse.source_count.tip"),
        }, tn(item.records.length, "browse.source_count")));
      }
      const container = item.records.find(r => r.container);
      if (container) {
        const contents = containerContents(state.records, item.id);
        body.prepend(elem("strong", { class: "container-label" }, t("browse.container_contents", { container: containerLabel(container), n: contents.length })));
        const names = contents.map(r => nameOf(r.id ?? r.blueprint) || `#${r.id ?? r.blueprint}`);
        card.title = `${t("browse.container_contains", { container: containerLabel(container) })}\n${names.join("\n")}`;
        body.append(elem("div", { class: "container-preview" }, names.slice(0, 2).join("; ") + (names.length > 2 ? `; ${t("browse.more", { n: names.length - 2 })}` : "")));
      }
      const onLists = listsWith(item.id);
      if (onLists.length) {
        const pills = elem("span", {
          class: "lists-pills",
          title: `${onLists.length === 1 ? t("browse.on_list") : t("browse.on_lists")} ${onLists.map((l) => l.name).join(", ")}`,
        });
        if (onLists.length > (wideCards.matches ? MAX_LIST_PILLS : 1)) {
          pills.append(elem("span", { class: "lists-pill" }, tn(onLists.length, "common.count_lists")));
        } else {
          for (const l of onLists) pills.append(elem("span", { class: "lists-pill" }, pillText(leafOf(l))));
        }
        meta.append(pills);
      }
      body.append(meta);
      card.append(body);
      const toList = elem("button", { type: "button", class: "btn-mini browse-card-list", title: t("browse.add_to_list.tip") }, t("browse.add_to_list"));
      toList.addEventListener("click", (e) => {
        e.stopPropagation();
        openAddToList(item.id, nameOf(item.id));
      });
      card.append(starButton(item.id), toList);

      card.addEventListener("click", () => {
        view.selectedKey = item.records[0]._key;
        view._detailItem = item;
        renderDetail();
        for (const c of grid.querySelectorAll(".browse-card.is-selected")) c.classList.remove("is-selected");
        card.classList.add("is-selected");
      });
      grid.append(card);
    }

    if (last < total) grid.append(spacer(rest));
    measureCards(grid, scroller, first, anchor, heightOf);

    $("#browse-count").textContent =
      tn(total, "common.count_items", { n: total.toLocaleString() }) +
      ` - ${t("browse.showing", { first: first + 1, last })}`;
  }

  function itemButton(id) {
    const button = elem("button", { class: "btn-mini container-item", type: "button", "data-item-id": id }, nameOf(id) || `#${id}`);
    button.addEventListener("click", () => {
      const records = state.records.filter(r => (r.id ?? r.blueprint) === id);
      if (!records.length) return;
      view.selectedKey = records[0]._key;
      view._detailItem = { id, records };
      renderDetail();
      renderGrid();
    });
    return button;
  }

  // `assumed` is the height each card was laid out with in this render. Scroll is only corrected for cards above the first one in view whose height turned out different, so a render that measures nothing new writes nothing, and the next one finds the same layout: a fixed point.
  function measureCards(grid, scroller, first, anchor, assumed) {
    const cards = [...grid.querySelectorAll(".browse-card")];
    if (!cards.length) return;
    const gap = parseFloat(getComputedStyle(cards[0]).marginBottom) || 0;
    const tops = cards.map((c) => c.getBoundingClientRect().top);
    let shift = 0;
    cards.forEach((card, n) => {
      const i = first + n;
      // The distance to the next card, so fractional heights and margins add up exactly as laid out.
      const h = n + 1 < cards.length ? tops[n + 1] - tops[n] : card.getBoundingClientRect().height + gap;
      if (anchor != null && i < anchor) shift += h - assumed(i);
      cardHeights.set(view.list[i].id, h);
    });
    if (!guessed) {
      // Drawn away from the top (a width change), the cards above move with the new guess.
      const next = [...cardHeights.values()].reduce((a, b) => a + b, 0) / cardHeights.size;
      for (let i = 0; i < first; i++) if (!cardHeights.has(view.list[i].id)) shift += next - guess;
      guess = next;
      guessed = true;
    }
    if (anchor == null) {
      const end = scroller.scrollHeight - scroller.clientHeight;
      if (scroller.scrollTop < end - 1) scroller.scrollTop = end;
    } else if (Math.abs(shift) >= 0.5) {
      scroller.scrollTop += shift;
    }
  }

  function spacer(heightPx) {
    const d = document.createElement("div");
    d.className = "browse-spacer";
    d.style.height = `${heightPx}px`;
    return d;
  }

  function renderDetail() {
    const host = $("#browse-detail");
    if (!host) return;
    const item = view._detailItem;
    if (!item) { host.hidden = true; return; }
    host.hidden = false;
    host.innerHTML = "";

    const head = elem("div", { class: "browse-detail-head" });
    const closeBtn = elem("button", { class: "btn-mini browse-detail-close" }, "×");
    closeBtn.addEventListener("click", () => {
      view.selectedKey = null;
      view._detailItem = null;
      host.hidden = true;
      renderGrid();
    });
    head.append(closeBtn);
    const titleWrap = elem("div", {});
    titleWrap.append(itemIconImg(item.id, nameOf(item.id) || t("common.item_fallback", { id: item.id })));
    const title = elem("div", { class: "browse-detail-title" });
    const mark = knowledgeMarker(item.id);
    title.append(elem("h3", {}, mark ? [mark, " "] : [], nameOf(item.id) || t("common.no_name")));
    const blueprint = item.records.find(r => r.blueprint)?.blueprint;
    const crafted = blueprint && item.records.some(r => r.id);
    // Under the name: the UESP ids (the blueprint's in brackets), then a line of price links, one group per chosen site.
    const uesp = elem("span", { class: "uesp-ids" }, elem("span", { class: "trade-site", title: "UESP" }, "UESP"), " ",
      itemLinkAnchor(item.id, String(item.id)));
    if (crafted) {
      const bp = itemLinkAnchor(blueprint, String(blueprint));
      bp.title = t("browse.from_recipe_id", { id: blueprint });
      uesp.append(" (", bp, ")");
    }
    const links = elem("div", { class: "browse-detail-links" }, uesp,
      tradingLinkGroups({ item: isTradeable(item.records) ? item.id : null, blueprint: crafted ? blueprint : null }));
    title.append(links);
    titleWrap.append(title);
    head.append(titleWrap);
    host.append(head);

    // The modal header's "record N of M" and Crown Store's "also:" note must agree on this order.
    const ordered = typeof recordsForItem === "function"
      ? recordsForItem(item.id)
      : sortBySourcePriority(item.records, state.enums);
    if (ordered.some((r) => r.source?.type === "ignored")) {
      host.append(elem("p", {}, t("finding.ignored_item")));
    }
    const n = ordered.length;
    host.append(elem("div", {
      class: "muted browse-detail-sub",
      title: t("browse.source_count.tip"),
    }, tn(n, "browse.source_count")));

    const container = item.records.find(r => r.container);
    if (container) {
      host.append(elem("h3", { class: "container-label" }, containerLabel(container)));
      host.append(elem("p", { class: "muted" }, t("browse.collection_price")));
      const list = elem("ul", { class: "container-contents" });
      for (const child of containerContents(state.records, item.id)) {
        const li = elem("li", {});
        li.append(itemButton(child.id ?? child.blueprint));
        if (child.blueprint) li.append(` ${t("browse.recipe_mark")}`);
        list.append(li);
      }
      host.append(elem("h4", {}, t("browse.contents")), list);
    }
    for (const parent of containerParents(state.records, item.records)) {
      host.append(elem("p", { class: "container-parent" }, t("browse.part_of"), " ", itemButton(parent.id)));
    }
    ordered.forEach((r) => host.append(sourceBlock(r)));

    if (deps.pairRecord && !container) {
      const pair = elem("button", { class: "btn-mini browse-pair" }, t("browse.pair"));
      pair.addEventListener("click", () => deps.pairRecord(item.records[0]._key));
      host.append(pair);
    }

    const add = elem("button", { class: "btn-mini browse-add-way" },
      t("browse.add_source"));
    add.addEventListener("click", () => {
      if (typeof deps.addRecordForItem === "function") deps.addRecordForItem(item.id);
    });
    host.append(add);
  }

  function sourceBlock(r) {
    const type = r.source?.type || "";
    const block = elem("div", { class: "browse-source-rec" });

    const recHead = elem("div", { class: "browse-source-head" });
    recHead.append(elem("h4", {
      class: "browse-source-type",
      ...(type === "rumour" ? {
        title: t("browse.rumour.tip"),
      } : {}),
    }, type ? sourceTypeLabel(type) : t("browse.no_source")));
    if (state.buffer.isDeleted(r._key)) {
      block.classList.add("browse-source-deleted");
      recHead.append(elem("span", { class: "browse-source-dirty" }, t("browse.to_be_deleted")));
    } else if (state.buffer.entries.has(r._key)) {
      recHead.append(elem("span", { class: "browse-source-dirty" }, t("browse.edited")));
    }
    block.append(recHead);

    // Records of one item can share a type and differ only in `location`, so the type label alone never identifies a record.
    const loc = sourceDetail(r.source);
    if (loc && loc.text) {
      block.append(elem("div", {
        class: "browse-source-locator muted", title: loc.title,
      }, loc.text));
    }

    block.append(fieldList(r, type));

    // A data note is for contributor notes, if something is non-standard or peculiar
    const siteOnly = SITE_ONLY_FIELDS.filter((f) => hasValue(r[f]));
    if (siteOnly.length) {
      const box = elem("div", { class: "browse-siteonly" });
      box.append(elem("div", { class: "browse-siteonly-legend" },
        t("browse.site_only")));
      const dl = elem("dl", { class: "browse-source-fields" });
      for (const f of siteOnly) {
        appendRow(dl, labelFor(f), tipFor(f), textNode(fieldText(r[f])));
      }
      box.append(dl);
      block.append(box);
    }

    appendFindings(block, r);

    const actions = elem("div", { class: "browse-rec-actions" });
    const fix = elem("button", { class: "btn-mini btn-primary browse-fix-this" },
      t("browse.quick_edit"));
    fix.addEventListener("click", () => {
      if (typeof deps.openQuickEdit === "function") deps.openQuickEdit(r._key);
    });
    actions.append(fix);
    const batch = elem("button", { class: "btn-mini browse-batch-edit" },
      t("tab.advanced"));
    batch.addEventListener("click", () => {
      if (typeof deps.switchToBatchEdit === "function") deps.switchToBatchEdit(r._key);
    });
    actions.append(batch);
    if (typeof deps.moveToFolio === "function" && canMoveToFolio(r) && !state.buffer.isDeleted(r._key)) {
      const folio = elem("button", { class: "btn-mini browse-folio" }, t("browse.move_to_folio"));
      folio.addEventListener("click", () => deps.moveToFolio(r._key));
      actions.append(folio);
    }
    block.append(actions);
    return block;
  }

  function fieldList(r, type) {
    const dl = elem("dl", { class: "browse-source-fields" });
    const src = r.source || {};
    const keys = Object.keys(src).filter((k) => k !== "type");
    keys.sort((a, b) => {
      const ia = FIELD_ORDER.indexOf(a), ib = FIELD_ORDER.indexOf(b);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
    for (const k of keys) {
      const path = `source.${k}`;
      appendRow(dl, labelFor(path, type), tipFor(path, type),
        valueOf(k, src[k], type, state.enums));
    }

    // Absence is the marker for an inherited vendor placement, so the row only exists when the lookup finds something.
    const inheritedText = src.locations ? "" : effectivePlacementsText(state.enums, src);
    if (inheritedText) {
      appendRow(dl, labelFor("source.locations", type),
        tipFor("source.locations", type), textNode(inheritedText));
    }

    const cost = Array.isArray(r.cost) ? r.cost : [];
    if (cost.length) {
      appendRow(dl, labelFor("cost"), tipFor("cost"), costNode(cost));
    } else {
      appendRow(dl, labelFor("cost.empty"), tipFor("cost.empty"), textNode("-"));
    }

    const av = r.availability || {};
    if (av.version) {
      appendRow(dl, labelFor("availability.version"), tipFor("availability.version"),
        elem("span", { title: av.version }, plainLabel(versionLabel(state.enums, av.version))));
    }
    if (av.last_seen) {
      appendRow(dl, labelFor("availability.last_seen"), tipFor("availability.last_seen"),
        textNode(av.last_seen));
    }
    if (r.rarity) {
      appendRow(dl, labelFor("rarity"), tipFor("rarity"),
        textNode(valueLabel("rarities", r.rarity)));
    }
    return dl;
  }

  function appendRow(dl, label, tip, valueNode) {
    const dt = elem("dt", {}, label);
    if (tip) dt.title = tip;
    dl.append(dt);
    dl.append(elem("dd", {}, valueNode));
  }

  function appendFindings(block, r) {
    // Passed with _key/_category attached, so the composite-dup check excludes the record from itself and the wrong-file rule can run.
    const { errors } = validateRecord(r, state.enums, state.records);
    if (!errors.length) return;
    let known = false;
    for (const f of errors) {
      // A value the library itself does not define is not the contributor's doing: one grey line instead of amber ones.
      if (isKnownBadValue(r, f.field)) { known = true; continue; }
      block.append(elem("p", {
        class: "warn browse-source-invalid",
        title: `${f.field}: ${f.message}`,
      }, messageFor(f)));
    }
    if (known) {
      block.append(elem("p", { class: "muted browse-source-known" },
        t("browse.known_problem")));
    }
  }

  // Derived from enums.json `undefined_in_library`, so no mask carries a list of known-broken values.
  function isKnownBadValue(record, field) {
    const key = String(field || "").replace(/^source\./, "");
    const vocab = SOURCE_FIELD_ENUM[key];
    if (!vocab) return false;
    const entry = entryOf(state.enums, vocab, record.source?.[key]);
    return Boolean(entry && entry.undefined_in_library);
  }

  function textNode(text) {
    return document.createTextNode(String(text));
  }

  function hasValue(v) {
    if (v == null || v === "") return false;
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === "object") return Object.keys(v).length > 0;
    return true;
  }

  function fieldText(v) {
    if (Array.isArray(v)) return v.join(", ");
    if (v && typeof v === "object") {
      return Object.entries(v).map(([k, x]) => `${k}: ${x}`).join(" · ");
    }
    return String(v);
  }

  function valueOf(key, value, type, enums) {
    if (key === "note") return noteNode(value);
    const vocab = SOURCE_FIELD_ENUM[key];
    if (vocab && typeof value === "string") {
      return symbolNode(vocab, value, valueText(key, value, type, enums), enums);
    }
    return textNode(valueText(key, value, type, enums));
  }

  function symbolNode(vocab, symbol, label, enums) {
    const entry = entryOf(enums, vocab, symbol);
    const bits = [symbol];
    for (const k of ["zone", "item", "si", "crate", "skill_line", "def", "ordinal", "season"]) {
      if (entry && entry[k] != null) bits.push(`${k} ${entry[k]}`);
    }
    if (!entry) bits.push(`not in enums.${vocab}`);
    const bad = !entry || entry.undefined_in_library;
    return elem("span", {
      class: "browse-symbol" + (bad ? " warn" : ""),
      title: bits.join(" · "),
    }, label);
  }

  function noteNode(value) {
    const sym = isNoteSymbol(state.enums, value);
    return elem("span", {
      class: sym ? "note-symbol" : "note-freetext",
      title: typeof value === "string" ? value : noteLabel(state.enums, value),
    }, plainLabel(noteLabel(state.enums, value)));
  }

  // Records may have changed in another mask (an add or a modal save).
  function onShow() {
    if (!$("#browse-grid")) return;
    loadGameGroups(); // the labels follow the language
    taxonomy();
    if (pendingFilter) {
      const f = pendingFilter;
      pendingFilter = null;
      applyFilter(f);
    } else {
      renderTree();
      buildItemList();
      renderGrid();
    }
    if (view._detailItem) {
      const id = view._detailItem.id;
      view._detailItem = { id, records: state.records.filter((r) => r.id === id) };
      renderDetail();
    }
  }

  // Safe before the mask has rendered: the filter is held and applied then.
  function focus(filter) {
    if (!$("#browse-facet-list")) { pendingFilter = filter; return; }
    applyFilter(filter);
  }

  return { id: "browse", icon: "book-open", render, onShow, focus };
}
