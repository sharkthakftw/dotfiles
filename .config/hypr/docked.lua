local M = {}

function M.docked()
  for _, m in ipairs(hl.get_monitors()) do
    local desc = (m.description or m.model or ""):lower()
    if desc:find("odyssey", 1, true) then
      return true
    end
  end
  return false
end

local lidClosed = false

local function laptopScreenOff()
    hl.monitor({ output = "eDP-1", disabled = true })
end

local function laptopScreenOn()
    local ext = M.docked()
    hl.monitor({
        output   = "eDP-1",
        disabled = false,
        mode     = "1920x1080@144",
        position = ext and "1920x90" or "0x0",
        scale    = ext and 1.2 or 1,
    })
end

-- lid closed: turn the laptop screen off only if an external monitor is connected
hl.bind("switch:on:Lid Switch", function()
    lidClosed = true
    if not M.docked() then return end
    laptopScreenOff()
end, { locked = true })

-- lid opened: turn it back on
hl.bind("switch:off:Lid Switch", function()
    lidClosed = false
    laptopScreenOn()
end, { locked = true })

-- monitor plugged in while the lid is already closed
hl.on("monitor.added", function()
    if lidClosed and M.docked() then
        laptopScreenOff()
    end
end)

hl.bind("SUPER + CTRL + SHIFT + K", function()
    if hl.get_monitor("eDP-1") then
        laptopScreenOff()
    else
        laptopScreenOn()
    end
end, { locked = true })

return M
