local tbl = {}
local tbl1 = {}
local str = "x"

local function fn(param, param1, param2)
  print(param, param1)
  param2()
end

local function fn1(param, param1)
  return param, param1
end

game:GetService("Players").PlayerAdded:Connect(function(player)
  print(player.Name)
end)

local function fn2(param)
  print(param)
end

game:GetService("RunService").Heartbeat:Connect(fn2)
return fn, tbl1, 5, str, 7, 9, fn1, tbl, 10
