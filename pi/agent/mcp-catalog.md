# MCP servers I use

`mcp.json` is machine-local and gitignored. To set one up on a machine, ask an agent to
install it from its link and add it to `~/.config/pi/agent/mcp.json` (see
`pi mcp add --help`), then check it with `pi mcp list`.

| Server | Link | Notes |
|---|---|---|
| superlogical | https://www.superlogical.com/rex | Remote: `{ "url": "https://www.superlogical.com/rex/community-mcp" }` |
| executor | https://executor.sh | Remote: `{ "url": "https://mcp.executor.sh/mcp" }` |
| aseprite | https://github.com/diivi/aseprite-mcp, https://github.com/N7z/aseprite-live | Needs Aseprite installed. Run the MCP through `aseprite-live proxy -- …` for the live browser timeline. Hide tools `run_lua_script` and `*_preview_server` via `toolExposure`. |
| browse | https://github.com/anomalyco/browse | After installing, run `browse install` and connect the browser extension. MCP command: `browse mcp`. |
