local home = assert(os.getenv("HOME"), "HOME must be set")
local config = os.getenv("XDG_CONFIG_HOME") or (home .. "/.config")
local skill = config .. "/pi/agent/skills/pixel-art"
local viewer = config .. "/rex/sprite-review/sprite_review.py"

rex.action {
    name = "sprite_review",
    title = "Sprite Review",
    args = { root = "string?", file = "string?" },
    run = function(ctx, args)
        local block = assert(ctx.block_id, "No Rex pane selected")
        local root = args.root
        if not root then
            local process = rex.block.call("com.superlogical.terminal", "process", { block_id = block })
            root = process and process.foreground and process.foreground.cwd or home
        end
        if root:sub(1, 1) ~= "/" then
            error("Sprite Review needs an absolute root path", 0)
        end

        local file = args.file
        if not file then
            local why, detail
            file, why, detail = rex.ui.input {
                title = "Sprite text file",
                placeholder = "Path relative to " .. root,
            }
            if file == nil and why ~= "cancelled" then
                error("Could not get sprite path: " .. tostring(detail or why), 0)
            end
        end
        if not file or file == "" then
            return
        end

        local split, err = rex.session.new_split {
            anchor_id = block,
            direction = "horizontal",
            side = "after",
            ratio = 0.55,
            focus = false,
            layout = {
                block = {
                    flavor = "com.superlogical.terminal.shell",
                    label = "Sprite Review",
                    options = {
                        cwd = root,
                        shell = "none",
                        command = {
                            skill .. "/.venv/bin/python",
                            viewer,
                            "--",
                            file,
                        },
                    },
                },
            },
        }
        if not split then
            error(err, 0)
        end
        return split
    end,
}
