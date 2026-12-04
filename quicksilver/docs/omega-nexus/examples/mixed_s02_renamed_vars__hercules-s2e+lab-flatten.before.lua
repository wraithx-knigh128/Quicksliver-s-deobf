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

local function fn(param, param1, param2)
  local value = tbl1[param]
  local num2 = param1 * param2

  if num + num2 > num1 then
    return false, "too heavy: " .. param
  end

  if value == nil then
    value = { weight = param1, quantity = 0 }
    tbl1[param] = value
  end

  value.quantity = value.quantity + param2
  num = num + num2
  return true
end

local function fn1(param, param1)
  local value = tbl1[param]

  if value == nil or value.quantity < param1 then
    return false, "not enough " .. param
  end

  value.quantity = value.quantity - param1
  num = num - value.weight * param1

  if value.quantity == 0 then
    tbl1[param] = nil
  end

  return true
end

local function main()
  local value3, value4, value5
  local tbl2 = {}
  value3, value4, value5 = value1(tbl1)

  while true do
    local value = value3(value4, value5)

    if value == nil then
      break
    end

    value5 = value
    tbl2[#tbl2 + 1] = value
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
