-- QuickSilver recovery report
-- Result: RECOVERED (confidence high, 0.90). This is a reconstruction, not the original source: names,
--   comments and layout are not recovered.
-- Recognised from its banner only (text the file's owner can write or remove; nothing in the structure was
--   checked): Hercules 2.0.0.
-- Done: simplify (19), rename (10).
-- Not done: evaluate (no decoder-like function calls with constant arguments).
-- NEXUS: 1 variable names were chosen from how the code uses them. They are inferred, not the original
--   names.
-- (end of report)

local tbl = {}
local num = 0

local function fn(name, weight, quantity)
  local value = tbl[name]
  local num1 = weight * quantity

  if num + num1 > 40 then
    return false, "too heavy: " .. name
  end

  if value == nil then
    value = { weight = weight, quantity = 0 }
    tbl[name] = value
  end

  value.quantity = value.quantity + quantity
  num = num + num1
  return true
end

local function fn1(name, quantity)
  local value = tbl[name]

  if value == nil or value.quantity < quantity then
    return false, "not enough " .. name
  end

  value.quantity = value.quantity - quantity
  num = num - value.weight * quantity

  if value.quantity == 0 then
    tbl[name] = nil
  end

  return true
end

local function main()
  local tbl1 = {}

  for itemName in pairs(tbl) do
    tbl1[#tbl1 + 1] = itemName
  end

  table.sort(tbl1)

  for _, itemName in ipairs(tbl1) do
    local value = tbl[itemName]
    print(itemName .. " x" .. value.quantity .. " (" .. value.weight * value.quantity .. "kg)")
  end

  print("total weight: " .. num)
end

print(fn("rope", 3, 2))
print(fn("lantern", 5, 1))
print(fn("anvil", 30, 2))
print(fn1("rope", 1))
print(fn1("sword", 1))
main()
