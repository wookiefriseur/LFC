local directory, destination, fixture, runtimeRoot = unpack(arg, 1, 4)
local internal = {}
local env = { assert = assert, LibFurnitureCatalogue = { Internal = internal } }
for _, name in ipairs({ "GeneratedConstants.lua", "GeneratedDatabase.lua" }) do
  local chunk = assert(loadfile(directory .. "/" .. name))
  setfenv(chunk, env)
  chunk()
end
local constants, database = internal.GeneratedConstants, internal.GeneratedDatabase
assert(constants.format == 2 and database.format == 2)
assert(constants.vocabulary == database.vocabulary)

local arrays = setmetatable({}, { __mode = "k" })
local function array(value)
  value = value or {}
  arrays[value] = true
  return value
end
local function quote(value)
  return '"'
    .. value:gsub('[%z\1-\31\\"]', function(c)
      return string.format("\\u%04x", string.byte(c))
    end)
    .. '"'
end
local function json(value)
  if type(value) == "string" then
    return quote(value)
  elseif type(value) == "boolean" then
    return tostring(value)
  elseif type(value) == "number" then
    return string.format("%.0f", value)
  end
  assert(type(value) == "table", "unexpected JSON value")
  local parts = {}
  if arrays[value] then
    for _, item in ipairs(value) do
      parts[#parts + 1] = json(item)
    end
    return "[" .. table.concat(parts, ",") .. "]"
  end
  local keys = {}
  for key in pairs(value) do
    keys[#keys + 1] = key
  end
  table.sort(keys)
  for _, key in ipairs(keys) do
    parts[#parts + 1] = quote(key) .. ":" .. json(value[key])
  end
  return "{" .. table.concat(parts, ",") .. "}"
end
local symbols, itemSources = dofile(assert(fixture))
local function symbol(vocabulary, value)
  return assert(
    assert(constants.symbols[vocabulary] or symbols[vocabulary], vocabulary)[value],
    "unknown vocabulary id"
  )
end
local fields = {
  "vendor",
  "subtype",
  "locations",
  "achievement",
  "quest",
  "skill_line",
  "skill_rank",
  "note",
  "part_of",
  "event",
  "container",
  "collectible",
  "crate",
  "packs",
  "bundle",
  "npc_class",
  "npc_group",
  "leads",
  "houses",
  "companion",
  "tome",
}
local vocabularies = constants.sourceVocabularies
assert(#constants.sourceFields == #fields)
for index, field in ipairs(fields) do
  assert(constants.sourceFields[index] == field, "source field layout mismatch")
end
-- Check the published layout independently before using its named columns.
local function columns(name, expected)
  local indices = {}
  assert(#constants[name] == #expected, name .. " layout mismatch")
  for index, field in ipairs(expected) do
    assert(constants[name][index] == field, name .. " layout mismatch")
    indices[field] = index
  end
  return indices
end
local ROW = columns("rowFields", { "sources", "version", "blueprint" })
local RECORD = columns("recordFields", { "type", "version", "cost", "last_seen", "rarity", "container", "blueprint" })
local firstRecord = #constants.rowFields + 1
assert(constants.sourceFieldOffset == #constants.recordFields, "source field offset mismatch")
local noteGroups = { zone = "locations", npc = "vendors", event = "events", craft = "crafts" }
local function notePart(part)
  local key, value = next(part)
  return { [key] = key == "item" and value or symbol(noteGroups[key], value) }
end
local function sourceValue(kind, field, value)
  if field == "note" and type(value) == "table" then
    if not value[1] then
      return notePart(value)
    end
    local parts = array()
    for i, part in ipairs(value) do
      parts[i] = notePart(part)
    end
    return parts
  end
  if field == "note" and type(value) == "number" then
    return symbol("note_strings", value)
  end
  local vocabulary = vocabularies[field] or (field == "subtype" and kind .. "_subtypes")
  if vocabulary then
    if type(value) ~= "table" then
      return symbol(vocabulary, value)
    end
    local result = array()
    for _, member in ipairs(value) do
      result[#result + 1] = symbol(vocabulary, member)
    end
    return result
  elseif field == "locations" then
    local result = array()
    for _, placement in ipairs(value) do
      local location, place, note = unpack(placement, 1, 3)
      local entry = { note = note }
      if location then
        entry.location = symbol("locations", location)
      end
      if place then
        entry.place = symbol("places", place)
      end
      result[#result + 1] = entry
    end
    return result
  elseif type(value) == "table" then
    return array(value)
  end
  return value
end
local output = assert(io.open(destination, "w"))
local unknownVersion = assert(constants.ids.versions.NONE)
for id, row in pairs(database.items) do
  local seen, mask, version, blueprint = {}, 0, math.huge, nil
  for index = firstRecord, #row do
    local record = row[index]
    local sourceType = record[RECORD.type]
    local kind = symbol("source_types", sourceType)
    assert(kind ~= "rumour")
    if not seen[sourceType] then
      mask = mask + 2 ^ (sourceType - 1)
      seen[sourceType] = true
    end
    if record[RECORD.version] ~= unknownVersion then
      version = math.min(version, record[RECORD.version])
    end
    if record[RECORD.blueprint] then
      assert(not blueprint or blueprint == record[RECORD.blueprint])
      blueprint = record[RECORD.blueprint]
      assert(database.blueprints[blueprint] == id, "blueprint index mismatch")
    end
    local decoded = {
      id = id,
      blueprint = record[RECORD.blueprint],
      source = { type = kind },
      cost = array(),
      availability = { version = symbol("versions", record[RECORD.version]), last_seen = record[RECORD.last_seen] },
    }
    for _, cost in ipairs(record[RECORD.cost]) do
      local currency, amount = unpack(cost)
      decoded.cost[#decoded.cost + 1] = { currency = symbol("currencies", currency), amount = amount }
    end
    if record[RECORD.rarity] then
      decoded.rarity = symbol("rarities", record[RECORD.rarity])
    end
    if record[RECORD.container] then
      decoded.container = assert(({ "books", "folio" })[record[RECORD.container]])
    end
    for fieldIndex, field in ipairs(fields) do
      local value = record[constants.sourceFieldOffset + fieldIndex]
      if value ~= nil then
        decoded.source[field] = sourceValue(kind, field, value)
      end
    end
    output:write(json(decoded), "\n")
  end
  if version == math.huge then
    version = unknownVersion
  end
  assert(
    row[ROW.sources] == mask and row[ROW.version] == version and row[ROW.blueprint] == (blueprint or 0),
    "item summary mismatch"
  )
end
for id, version in pairs(database.rumours) do
  assert(not database.items[id], "rumour also confirmed")
  local decoded = {
    id = id,
    source = { type = "rumour" },
    cost = array(),
    availability = { version = symbol("versions", version) },
  }
  if database.blueprints[id] ~= nil then
    decoded.blueprint = id
    decoded.id = database.blueprints[id] ~= 0 and database.blueprints[id] or nil
  end
  output:write(json(decoded), "\n")
end
output:close()

if runtimeRoot then
  local sandbox = dofile(runtimeRoot .. "/tests/eso_sandbox.lua")()
  sandbox.LibFurnitureCatalogue.Internal.GeneratedConstants = constants
  local chunk = assert(loadfile(runtimeRoot .. "/LibFurnitureCatalogue/Constants.lua"))
  setfenv(chunk, sandbox)
  chunk()
  local legacy = sandbox.LibFurnitureCatalogue.Internal.Constants
  for name, id in pairs(itemSources) do
    assert(legacy.ItemSources[name] == id, "item source constant differs: " .. name)
  end
  for name, id in pairs(constants.ids.versions) do
    assert(legacy.Versioning[name] == id, "version constant differs: " .. name)
  end
end
