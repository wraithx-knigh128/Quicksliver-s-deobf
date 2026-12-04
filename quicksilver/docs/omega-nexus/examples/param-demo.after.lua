local tbl = {}
local tbl1 = {}
local str = "x"

local function fn(player, reason, onDone)
  print(player, reason)
  onDone()
end

local function fn1(targetPart, damageAmount)
  return targetPart, damageAmount
end

game:GetService("Players").PlayerAdded:Connect(function(player)
  print(player.Name)
end)

local function onHeartbeat(deltaTime)
  print(deltaTime)
end

game:GetService("RunService").Heartbeat:Connect(onHeartbeat)
return fn, tbl1, 5, str, 7, 9, fn1, tbl, 10
