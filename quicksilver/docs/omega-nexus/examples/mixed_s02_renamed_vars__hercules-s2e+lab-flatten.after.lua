-- QuickSilver recovery report
-- Result: RECOVERED (confidence high, 0.95). This is a reconstruction, not the original source: names,
--   comments and layout are not recovered.
-- Done: fold (209), simplify (76), adaptive (4), loops.raise (1), simplify.after-loops (1), rename (28),
--   idioms.functions (3), whileonce (1).
-- Check: No obfuscation was detected; the result is a cleaned and reformatted copy.
-- NEXUS: 1 variable names were chosen from how the code uses them. They are inferred, not the original
--   names.
-- (end of report)

local value, value1, value2, value3
value, value1, value2, value3 = nil, nil, nil, nil
value = ipairs
value1 = pairs
value2 = print

local tbl1 = {}
local num = 0
local num1 = 40

local function fn(name, weight, quantity)
  local value = tbl1[name]
  local num2 = weight * quantity

  if num + num2 > num1 then
    return false, "too heavy: " .. name
  end

  if value == nil then
    value = { weight = weight, quantity = 0 }
    tbl1[name] = value
  end

  value.quantity = value.quantity + quantity
  num = num + num2
  return true
end

local function fn1(name, quantity)
  local value = tbl1[name]

  if value == nil or value.quantity < quantity then
    return false, "not enough " .. name
  end

  value.quantity = value.quantity - quantity
  num = num - value.weight * quantity

  if value.quantity == 0 then
    tbl1[name] = nil
  end

  return true
end

local function main()
  local value3, value4, itemName
  local tbl2 = {}
  value3, value4, itemName = value1(tbl1)

  while true do
    local itemName1 = value3(value4, itemName)

    if itemName1 == nil then
      break
    end

    itemName = itemName1
    tbl2[#tbl2 + 1] = itemName1
  end

  table.sort(tbl2)

  for value, value1 in value(tbl2) do
    local value3 = tbl1[value1]

    value2(value1 .. " x" .. value3.quantity .. " (" .. value3.weight * value3.quantity .. "kg)")
  end

  value2("total weight: " .. num)
end

value2(fn("rope", 3, 2))

value2(fn("lantern", 5, 1))

value2(fn("anvil", 30, 2))

value2(fn1("rope", 1))

value2(fn1("sword", 1))

main()
