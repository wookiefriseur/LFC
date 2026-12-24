-- Minimal ESO environment for loading lib files outside ESO
-- Unknown SI_* globals become ids and the name lookups return marker strings, so a file that only wants "some id" and "some name" loads unchanged
-- Shared by the static validators

local function makeSandbox(root)
  local nextStringId, stringIds = 1000000, {}
  local env = { FurC = {}, LibFurnitureCatalogue = { Internal = {} } }
  setmetatable(env, {
    __index = function(_, key)
      local v = rawget(_G, key)
      if v ~= nil then
        return v
      end
      -- the client's own constants a data file may name: a string id, a currency, a game constant
      if key:match("^SI_") or key:match("^CURT_") or key:match("^FURC_") then
        if not stringIds[key] then
          nextStringId = nextStringId + 1
          stringIds[key] = nextStringId
        end
        return stringIds[key]
      end
      return nil
    end,
  })
  env._G = env
  env.GetString = function(id)
    return "string:" .. tostring(id)
  end
  env.GetZoneNameById = function(id)
    return "zone:" .. tostring(id)
  end
  env.GetCrownCrateName = function(id)
    -- id 0 is "no crate": the game answers "" for it, so an unnamed crate cannot look named here either
    if id == 0 then
      return ""
    end
    return "crate:" .. tostring(id)
  end
  env.GetSkillLineNameById = function(id)
    return "skillLine:" .. tostring(id)
  end
  env.zo_strformat = function(_, value)
    return tostring(value)
  end
  if root then
    local chunk = assert(loadfile(root .. "/data/GeneratedConstants.lua"))
    setfenv(chunk, env)
    chunk()
    -- Client defines string ids as plain globals, so rawget has to find ones the vocabulary names
    for _, group in pairs(env.LibFurnitureCatalogue.Internal.GeneratedConstants.metadata) do
      for _, meta in pairs(group) do
        if type(meta) == "table" and meta.si then
          rawset(env, meta.si, env[meta.si])
        end
      end
    end
  end
  return env
end

return makeSandbox
