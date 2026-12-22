local root = assert(arg[1])
local env = setmetatable({
  CURT_MONEY = 1,
  CURT_ALLIANCE_POINTS = 2,
  CURT_TELVAR_STONES = 3,
  CURT_WRIT_VOUCHERS = 4,
  CURT_CROWN_GEMS = 6,
  CURT_CROWNS = 7,
  CURT_TRADE_BARS = 9,
  CURT_UNDAUNTED_KEYS = 10,
  CURT_ENDEAVOR_SEALS = 11,
  CURT_ARCHIVAL_FORTUNES = 12,
}, {
  __index = function(_, key)
    if key:match("^SI_FURC_NOTE_") then
      return 900002
    end
    if key:match("^CURT_") then
      error("unsupported currency constant: " .. key)
    end
    return _G[key]
  end,
})
local function copy(value)
  if type(value) ~= "table" then
    return value
  end
  local result = {}
  for key, item in pairs(value) do
    result[key] = copy(item)
  end
  return result
end
env._G = env
env.ZO_DeepTableCopy = copy
env.LibFurnitureCatalogue =
  { Internal = { Constants = { NpcIds = {}, ItemSources = { DROP = 14 }, SOURCE_PRIORITY = {} } } }
local expected = {
  GOLD = 1,
  AP = 2,
  TEL_VAR = 3,
  WRIT_VOUCHERS = 4,
  CROWNS = 7,
  CROWN_GEMS = 6,
  TRADE_BARS = 9,
  UNDAUNTED_KEYS = 10,
  SEALS = 11,
  ARCHIVAL_FORTUNES = 12,
}
local symbols, currencyIds, items = {}, {}, {}
local recordFields = { "type", "version", "cost", "last_seen", "rarity", "container", "blueprint" }
local noteColumn = #recordFields + 1
local drop, crownStore = 1, 2
local version, noBlueprint = 2, 0
local noteId, price = 1, 25
for name in pairs(expected) do
  local id = #symbols + 1
  symbols[id] = name
  currencyIds[name] = id
  local record = { drop, version, { { id, price } } }
  if name == "CROWNS" then
    record[noteColumn] = noteId
  end
  items[id] = { 2 ^ (drop - 1), version, noBlueprint, record }
end
env.SI_FURC_NOTE_TEST_EXISTING = 900001

local internal = env.LibFurnitureCatalogue.Internal
internal.GeneratedConstants = {
  rowFields = { "sources", "version", "blueprint" },
  recordFields = recordFields,
  sourceFieldOffset = #recordFields,
  sourceFields = { "note" },
  sourceVocabularies = {},
  symbols = {
    source_types = { [drop] = "drop", [crownStore] = "crown_store" },
    currencies = symbols,
    note_strings = { [noteId] = "SI_FURC_NOTE_TEST_EXISTING" },
  },
}
internal.GeneratedDatabase = { items = items, rumours = {}, blueprints = {} }
local src = internal.Constants.ItemSources
src.CROWN, src.BAZAAR = 9, 10
local chunk = assert(loadfile(root .. "/LibFurnitureCatalogue/Generated.lua"))
setfenv(chunk, env)
chunk()
for id, name in ipairs(symbols) do
  local record = env.LibFurnitureCatalogue.Internal.Generated.Records(id)[1]
  assert(record.cost.currency == expected[name] and record.cost.amount == price, name)
  if name == "CROWNS" then
    assert(record.source.note == env.SI_FURC_NOTE_TEST_EXISTING)
  end
end

-- A drop can carry alternatives. Zone and NPC ordinals resolve through different vocabularies.
local zone, item, craft = 1436, 145595, 6
env.SI_TEST_NPC, env.SI_TEST_EVENT = 900003, 900004
internal.GeneratedConstants.metadata = {
  locations = { { zone = zone } },
  vendors = { { si = "SI_TEST_NPC" } },
  events = { { si = "SI_TEST_EVENT" } },
}
local testId = #symbols + 1
local offer = { drop, version, {} }
offer[noteColumn] = { { zone = 1 }, { npc = 1 }, { item = item }, { event = 1 }, { craft = craft } }
items[testId] = { 2 ^ (drop - 1), version, noBlueprint, offer }
local parts = env.LibFurnitureCatalogue.Internal.Generated.Records(testId)[1].source.note
local where, who, what, event, skill = unpack(parts)
assert(where.zone == zone and who.npc == env.SI_TEST_NPC and what.item == item)
assert(event == env.SI_TEST_EVENT and skill.craft == craft)

-- Crown Store and Bazaar offers must retain distinct source types regardless of price order
local multiId = testId + 1
local crowns, bars = { currencyIds.CROWNS, price }, { currencyIds.TRADE_BARS, price }
for _, costs in ipairs({ { crowns, bars }, { bars, crowns } }) do
  local record = { crownStore, version, costs }
  record[noteColumn] = { item = item }
  items[multiId] = { 2 ^ (crownStore - 1), version, noBlueprint, record }
  local offers = internal.Generated.Records(multiId)
  assert(#offers == 2 and offers[1].source.note ~= offers[2].source.note)
  for _, result in ipairs(offers) do
    local expectedType = result.cost.currency == env.CURT_TRADE_BARS and src.BAZAAR or src.CROWN
    assert(result.source.type == expectedType)
  end
end

-- The published API promises packs is always a list
for _, file in ipairs({ "data/GeneratedConstants.lua", "data/GeneratedDatabase.lua", "Generated.lua" }) do
  local load = assert(loadfile(root .. "/LibFurnitureCatalogue/" .. file))
  setfenv(load, env)
  load()
end
local itemId, otherItemId, packId = 225351, 225352, 225361
local records = env.LibFurnitureCatalogue.Internal.Generated.Records
local function checkPack(id)
  local packs = records(id)[1].source.packs
  assert(type(packs) == "table" and #packs == 1 and packs[1] == packId, "expected one pack for " .. id)
end
checkPack(itemId)
checkPack(otherItemId)

local layout = internal.GeneratedConstants
local firstRecord = #layout.rowFields + 1
local record = internal.GeneratedDatabase.items[itemId][firstRecord]
local columns = {}
for i, field in ipairs(layout.sourceFields) do
  columns[field] = layout.sourceFieldOffset + i
end
local packs = record[columns.packs]
record[columns.packs] = type(packs) == "table" and packs[1] or { packs }
checkPack(itemId)
record[columns.packs] = packs

-- Plain text must neither trigger undefined-global hooks nor pick up an unrelated global.
local previous = record[columns.note]
env.Clothing = 42
local fallback = getmetatable(env).__index
getmetatable(env).__index = function(t, key)
  assert(key ~= "Wood" and key ~= "SI_MISSING", key)
  return fallback(t, key)
end
for _, value in ipairs({ "Wood", "Clothing", "SI_MISSING" }) do
  record[columns.note] = value
  assert(records(itemId)[1].source.note == value)
end
getmetatable(env).__index = fallback
record[columns.note] = previous
