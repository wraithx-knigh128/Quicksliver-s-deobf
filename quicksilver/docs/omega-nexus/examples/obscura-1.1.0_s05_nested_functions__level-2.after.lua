local value

local function fn(param, param1)
  local value = param

  return function()
    value = value + param1
    return value
  end
end

local function fn1(callback)
  local tbl = {}

  return function(param)
    local value = tbl[param]

    if value == nil then
      value = callback(param)
      tbl[param] = value
    end

    return value
  end
end

value = fn1(function(param)
  if param < 2 then
    return param
  end

  return value(param - 1) + value(param - 2)
end)

local function fn2(...)
  local list = { ... }

  return function(param)
    for i = #list, 1, -1 do
      param = list[i](param)
    end

    return param
  end
end

local function fn3(param, callback)
  local tbl = {}

  for index, item in ipairs(param) do
    tbl[index] = callback(item, index)
  end

  return tbl
end

local function fn4(...)
  local num = 0

  for i = 1, select("#", ...) do
    num = num + (select(i, ...))
  end

  return num
end

local value1 = fn(10, 5)
print(value1(), value1(), value1())
print(value(30), value(40))

local function fn5(param)
  return param + 1
end

local function fn6(param)
  return param * 2
end

print(fn2(fn5, fn6)(5), fn2(fn6, fn5)(5))

print(table.concat(fn3({ 1, 2, 3, 4 }, function(param, param1)
  return param * param1
end), ","))

print(fn4(1, 2, 3, 4, 5), fn4())

local function fn7(param)
  local function fn(param1)
    local function fn(param2)
      return param * 100 + param1 * 10 + param2
    end

    return fn
  end

  return fn
end

print(fn7(1)(2)(3))
