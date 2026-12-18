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
env.LibFurnitureCatalogue = { Internal = { Constants = { NpcIds = {}, ItemSources = { DROP = 14 }, SOURCE_PRIORITY = {} } } }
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
local symbols, items = {}, {}
local count = 0
for name in pairs(expected) do
  count = count + 1
  symbols[count] = name
  items[count] = { 1, 2, 0, { 1, 2, { { count, 25 } } } }
  if name == "CROWNS" then
    items[count][4][8] = 1 -- First source field is the note id
  end
end
env.SI_FURC_NOTE_TEST_EXISTING = 900001

env.LFCGeneratedConstants = {
  rowFields = { "sources", "version", "blueprint" },
  recordFields = { "type", "version", "cost", "last_seen", "rarity", "container", "blueprint" },
  sourceFieldOffset = 7,
  sourceFields = { "note" },
  metadata = { note_strings = { { si = "SI_FURC_NOTE_TEST_EXISTING" } } },
  sourceVocabularies = {},
  symbols = { source_types = { "drop" }, currencies = symbols },
}
env.LFCGeneratedDatabase = { items = items, rumours = {}, blueprints = {} }
local chunk = assert(loadfile(root .. "/LibFurnitureCatalogue/Generated.lua"))
setfenv(chunk, env)
chunk()
for id, name in ipairs(symbols) do
  local record = env.LibFurnitureCatalogue.Internal.Generated.Records(id)[1]
  assert(record.cost.currency == expected[name] and record.cost.amount == 25, name)
  if name == "CROWNS" then
    assert(record.source.note == env.SI_FURC_NOTE_TEST_EXISTING)
  end
end

-- The published API promises packs is always a list
env.LibFurnitureCatalogue.Internal.Constants.ItemSources.CROWN = 9
for _, file in ipairs({ "data/GeneratedConstants.lua", "data/GeneratedDatabase.lua", "Generated.lua" }) do
  local load = assert(loadfile(root .. "/LibFurnitureCatalogue/" .. file))
  setfenv(load, env)
  load()
end
for _, id in ipairs({ 225351, 225352 }) do
  local source = env.LibFurnitureCatalogue.Internal.Generated.Records(id)[1].source
  assert(type(source.packs) == "table", "packs must be a list for " .. id)
  assert(#source.packs == 1 and source.packs[1] == 225361)
end
for i, field in ipairs(env.LFCGeneratedConstants.sourceFields) do
  if field == "packs" then
    local row = env.LFCGeneratedDatabase.items[225351][4]
    local column = env.LFCGeneratedConstants.sourceFieldOffset + i
    row[column] = type(row[column]) == "table" and row[column][1] or { row[column] }
  end
end
local packs = env.LibFurnitureCatalogue.Internal.Generated.Records(225351)[1].source.packs
assert(type(packs) == "table" and #packs == 1 and packs[1] == 225361)

-- Plain text must neither trigger undefined-global hooks nor pick up an unrelated global.
local row = env.LFCGeneratedDatabase.items[225351][4]
for i, field in ipairs(env.LFCGeneratedConstants.sourceFields) do
  if field == "note" then
    local column = env.LFCGeneratedConstants.sourceFieldOffset + i
    local previous = row[column]
    env.Clothing = 42
    local fallback = getmetatable(env).__index
    getmetatable(env).__index = function(t, key)
      assert(key ~= "Wood" and key ~= "SI_MISSING", key)
      return fallback(t, key)
    end
    for _, value in ipairs({ "Wood", "Clothing", "SI_MISSING" }) do
      row[column] = value
      assert(env.LibFurnitureCatalogue.Internal.Generated.Records(225351)[1].source.note == value)
    end
    getmetatable(env).__index = fallback
    row[column] = previous
  end
end
