-- Synthetic reproduction of the Junkie published-script loader stub, written for this project (Prompt XXXV).
-- Placeholder service, token and strings; no real Junkie bytes. It reproduces the STRUCTURE the two authorised samples share, so
-- src/antitamper/analyze.js can be regression-tested against the junkie-loader fingerprint without committing third-party material.
-- It is never run (it would only reach a non-existent endpoint). See docs/research/junkie-antitamper.md.
do
  ("EXAMPLE Loader - Unauthorized tampering or debugging of protected scripts is strictly prohibited and may result in a global blacklist from EXAMPLE protected scripts."):sub(1, 1)
  local k = getgenv().SCRIPT_KEY or SCRIPT_KEY
  local m = "Could not load the script. Check your internet connection and try again later."
  local function v(h)
    warn(h)
    task.spawn(function()
      pcall(function()
        game:GetService("Players").LocalPlayer:Kick(h)
      end)
      task.wait()
      pcall(function()
        local p = game:GetService("CoreGui").RobloxPromptGui.promptOverlay.ErrorPrompt
        p.TitleFrame.ErrorTitle.Text = "EXAMPLE"
        p.MessageArea.ErrorFrame.ErrorMessage.Text = h
      end)
    end)
  end
  local r = (type(syn) == "table" and type(syn.request) == "function" and syn.request)
    or (type(request) == "function" and request)
    or (type(http_request) == "function" and http_request)
    or (type(http) == "table" and type(http.request) == "function" and http.request)
  if type(k) ~= "string" then
    v("No key provided. Get a key from the script provider, enter it, then try again.")
    return
  end
  if type(r) ~= "function" then
    warn(m)
    return
  end
  local function q(o)
    local d, a, x
    task.spawn(function()
      a, x = pcall(r, o)
      d = true
    end)
    local s = os.clock()
    repeat
      task.wait()
    until d or os.clock() - s > 15
    if not d then
      return false, nil
    end
    return a, x
  end
  local a, x = q({
    Url = "https://api.example-not-real.invalid/api/v1/luascripts/delivery/0000000000000000000000000000000000000000000000000000000000000000?v=2&errors=text",
    Method = "POST",
    Headers = { ["Content-Type"] = "text/plain" },
    Body = k,
  })
  local h = a and type(x) == "table" and type(x.Body) == "string" and (x.StatusCode == 400 or x.StatusCode == 401 or x.StatusCode == 403) and x.Body
  if h then
    local c, n = h:match("^([^\r\n]+)\n([^\r\n]+)$")
    c = c or h
    if #c <= 75 and (c == "LDR-DENIED" or c:match("^LDR%-DENIED:[A-Z_]+$")) then
      if not n or #n > 512 then
        n = m
      end
      v(n .. " (" .. c .. ")")
      return
    end
  end
  if a and type(x) == "table" and x.StatusCode == 200 and type(x.Body) == "string" and (string.sub(x.Body, 1, 8) == "https://") then
    a, x = q({ Url = x.Body, Method = "GET" })
  end
  if not a or type(x) ~= "table" or x.StatusCode ~= 200 or type(x.Body) ~= "string" or #x.Body == 0 then
    warn(m)
    return
  end
  local b = x.Body
  local f = loadstring(b)
  if type(f) ~= "function" then
    warn(m)
    return
  end
  f()
end
