-- QuickSilver recovery report
-- Result: RECOVERED (confidence high, 0.90). This is a reconstruction, not the original source: names,
--   comments and layout are not recovered.
-- Recognised from the structure of the code (a header comment is not taken as proof): Hercules 2.0.0.
-- Done: hercules.antitamper (1), uninline (11), fold (227), simplify (279), evaluate (13), varargs (1),
--   rename (21).
-- NEXUS: 7 variable names were chosen from how the code uses them. They are inferred, not the original
--   names.
-- (end of report)

local value

local function main()
  local value1 = value
  local insert = table.insert
  local Players = game:GetService("Players")
  local RunService = game:GetService("RunService")
  local ReplicatedStorage = game:GetService("ReplicatedStorage")
  local localPlayer = Players.LocalPlayer
  local config = { speed = 24, jump = 50, label = "QuickSilver" }

  local function fn(character)
    local humanoid = character:WaitForChild("Humanoid")
    humanoid.WalkSpeed = config.speed
    humanoid.JumpPower = config.jump
    return humanoid
  end

  local part = Instance.new("Part")
  part.Name = config.label .. "Marker"
  part.Anchored = true
  part.Parent = workspace
  local humanoid = fn(localPlayer.Character)
  value1("configured", humanoid.WalkSpeed, humanoid.JumpPower, part.Name)
  local count = 0
  local connection

  connection = RunService.Heartbeat:Connect(function(deltaTime)
    count = count + 1

    if count >= 3 then
      connection:Disconnect()
      value1("heartbeat done", count)
    end
  end)

  local remote = ReplicatedStorage:WaitForChild("Remote")
  remote:FireServer("hello", 42)
  local count1 = 1
  count1 = count1 + 9
end

value = print
local fmod = math.fmod
local match = string.match
local sub = string.sub
main()
