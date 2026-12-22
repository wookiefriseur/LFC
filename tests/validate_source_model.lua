-- Every source needs a public name and label, and every sortable source needs a priority.

local here = ((arg and arg[0]) or ""):match("^(.*[/\\])") or ""
local makeSandbox = dofile(here .. "eso_sandbox.lua")

local root = (arg and arg[1]) or "../LibFurnitureCatalogue"

-- The read path, in manifest order
local FILES = { "LibFurnitureCatalogue.lua", "Constants.lua" }

local env = makeSandbox(root)
for _, name in ipairs(FILES) do
  local path = root .. "/" .. name
  local chunk, err = loadfile(path)
  assert(chunk, "cannot load " .. path .. ": " .. tostring(err))
  setfenv(chunk, env)
  chunk()
end

local internal = env.LibFurnitureCatalogue.Internal
local sources = internal.Constants.ItemSources
local names = internal.Constants.SourceNames
local priorities = internal.Constants.SOURCE_PRIORITY
local filters = internal.Constants.NotASource
for name, id in pairs(sources) do
  assert(names[id] == name, "missing or duplicate source ID for " .. name)
  assert(internal.Constants.SourceLabels[id], "missing source label for " .. name)
  if id ~= sources.NONE and not filters[id] then
    assert(type(priorities[id]) == "number", "missing priority for " .. name)
  end
end
for id in pairs(priorities) do
  assert(names[id] and not filters[id], "invalid priority for source " .. tostring(id))
end
print("  ok: source names, labels and priorities")
