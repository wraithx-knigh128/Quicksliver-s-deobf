-- QuickSilver recovery report
-- Result: RECOVERED (confidence high, 0.90). This is a reconstruction, not the original source: names,
--   comments and layout are not recovered.
-- Recognised from its banner only (text the file's owner can write or remove; nothing in the structure was
--   checked): Hercules 2.0.0.
-- Done: simplify (19), rename (17).
-- Not done: evaluate (no decoder-like function calls with constant arguments).
-- NEXUS: 1 variable names were chosen from how the code uses them. They are inferred, not the original
--   names.
-- (end of report)

local tbl = {}
local num = 0

local function fn(param, param1, param2)
  local value = tbl[param]
  local num1 = param1 * param2

  if num + num1 > 40 then
    return false, "too heavy: " .. param
  end

  if value == nil then
    value = { weight = param1, quantity = 0 }
    tbl[param] = value
  end

  value.quantity = value.quantity + param2
  num = num + num1
  return true
end

local function fn1(param, param1)
  local value = tbl[param]

  if value == nil or value.quantity < param1 then
    return false, "not enough " .. param
  end

  value.quantity = value.quantity - param1
  num = num - value.weight * param1

  if value.quantity == 0 then
    tbl[param] = nil
  end

  return true
end

local function main()
  local tbl1 = {}

  for key in pairs(tbl) do
    tbl1[#tbl1 + 1] = key
  end

  table.sort(tbl1)

  for _, item in ipairs(tbl1) do
    local value = tbl[item]
    print(item .. " x" .. value.quantity .. " (" .. value.weight * value.quantity .. "kg)")
  end

  print("total weight: " .. num)
end

print(fn("rope", 3, 2))
print(fn("lantern", 5, 1))
print(fn("anvil", 30, 2))
print(fn1("rope", 1))
print(fn1("sword", 1))
main()
