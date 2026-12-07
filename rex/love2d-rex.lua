local Love2D = {}
local terminal = "com.superlogical.terminal"
local runner_prefix = "LÖVE: "

local function pane_cwd(block_id)
    local process = assert(rex.block.call(terminal, "process", { block_id = block_id }))
    if process.foreground and process.foreground.cwd then
        return process.foreground.cwd
    end
    for _, ancestor in ipairs(process.ancestors or {}) do
        if ancestor.cwd then
            return ancestor.cwd
        end
    end
    error("LÖVE needs a terminal with a working directory", 0)
end

local function project_root(cwd)
    local result = assert(rex.exec({ "/bin/sh", "-c", [[
        cd -P -- "$1" || exit 2
        while ! [ -f main.lua ]; do
            [ "$PWD" != / ] || exit 1
            cd -P .. || exit 2
        done
        pwd -P
    ]], "love2d", cwd }))
    if result.code == 1 then
        error("No main.lua found in " .. cwd .. " or its parent directories", 0)
    elseif not result.ok then
        error("Could not find the LÖVE project: " .. result.stderr, 0)
    end
    return result.stdout:sub(1, -2)
end

function Love2D.setup(executable)
    rex.action({
        name = "love2d_toggle",
        title = "Toggle LÖVE Game",
        description = "Run or stop the game for the focused terminal's LÖVE project.",
        category = "Development",
        keywords = "love2d run stop lua",
        run = function(ctx)
            if not ctx.block_id then
                error("Focus a terminal in a LÖVE project first", 0)
            end
            -- Use Rex's runner block as the handle so a config reload doesn't lose it.
            local session = assert(rex.session.list_blocks({ session_id = ctx.session_id }))
            local blocks = session.blocks or {}
            local root
            for _, block in ipairs(blocks) do
                if block.block_id == ctx.block_id and block.creator_name == terminal then
                    root = block.label:match("^" .. runner_prefix .. "(/.*)$")
                    break
                end
            end
            root = root or project_root(pane_cwd(ctx.block_id))
            local label = runner_prefix .. root

            for _, block in ipairs(blocks) do
                if block.creator_name == terminal and block.label == label then
                    local process = assert(rex.block.call(terminal, "process", { block_id = block.block_id }))
                    assert(rex.call("block.close", {
                        session_id = ctx.session_id,
                        block_id = block.block_id,
                    }))
                    if not process.last_exit then
                        return { stopped = root }
                    end
                end
            end

            local window = assert(rex.session.new_window({
                session_id = ctx.session_id,
                window_label = runner_prefix .. (root:match("[^/]+$") or root),
                focus = false,
                layout = rex.layout.block({
                    flavor = terminal .. ".shell",
                    label = label,
                    options = {
                        cwd = root,
                        shell = "none",
                        command = { executable or "love", root },
                    },
                }),
            }))
            return { started = root, block_id = window.block_ids[1] }
        end,
    })
end

return Love2D
