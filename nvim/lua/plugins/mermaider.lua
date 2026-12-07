local M = {}

local function build_mermaider_cmd()
  if vim.fn.executable 'mmdc' == 1 then
    local chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    if not vim.env.PUPPETEER_EXECUTABLE_PATH and vim.fn.executable(chrome) == 1 then
      return string.format('PUPPETEER_EXECUTABLE_PATH=%s mmdc -i {{IN_FILE}} -o {{OUT_FILE}}.png -s 3', vim.fn.shellescape(chrome))
    end
    return 'mmdc -i {{IN_FILE}} -o {{OUT_FILE}}.png -s 3'
  end
  return 'npx -y -p @mermaid-js/mermaid-cli mmdc -i {{IN_FILE}} -o {{OUT_FILE}}.png -s 3'
end

function M.setup()
  vim.filetype.add {
    extension = {
      mmd = 'mermaid',
      mermaid = 'mermaid',
    },
  }

  local mermaider = require 'mermaider'
  local utils = require 'mermaider.utils'

  -- Gate verbose debug notifications behind debug_mode (upstream emits them unconditionally).
  utils.debug_mode = false
  utils.log_debug = function(msg)
    if utils.debug_mode then
      utils.safe_notify('[DEBUG] ' .. msg, vim.log.levels.DEBUG)
    end
  end

  -- Silence startup info banners while keeping warnings/errors intact.
  local orig_safe_notify = utils.safe_notify
  utils.safe_notify = function(msg, level)
    if msg == 'Mermaider plugin loaded with image.nvim' or msg == '[INFO] image.nvim integration enabled' then
      return
    end
    return orig_safe_notify(msg, level)
  end

  local ok, err = pcall(mermaider.setup, {
    mermaider_cmd = build_mermaider_cmd(),
    temp_dir = vim.fn.expand '$HOME/.cache/mermaider',
    auto_render = true,
    auto_render_on_open = true,
    auto_preview = true,
    throttle_delay = 500,
    inline_render = true,
    split_direction = 'vertical',
    split_width = 50,
    theme = 'dark',
    -- Inner single quotes prevent sh -c (used by mermaider.nvim) from treating `#` as a comment.
    background_color = "'#1e1e2e'",
  })
  utils.safe_notify = orig_safe_notify
  if not ok then
    error(err)
  end

  -- Upstream toggle_preview misses image_integration.config, doesn't handle Markdown blocks,
  -- and can't find PNGs cached under another source filename.
  local image_integration = require 'mermaider.image_integration'
  image_integration.config = mermaider.config
  image_integration.toggle_preview = function(bufnr)
    bufnr = bufnr or vim.api.nvim_get_current_buf()
    local ft = vim.bo[bufnr].filetype
    local img = image_integration.image_objects[bufnr]

    if img and img.is_rendered then
      if ft == 'markdown' then
        require('mermaider.markdown').clear_markdown_renders(bufnr)
      else
        img:clear()
      end
      return true
    end

    if ft == 'markdown' then
      mermaider.render_all_markdown_blocks()
      return true
    end

    local image_path = (img and img.original_path) or (require('mermaider.files').get_temp_file_path(mermaider.config, bufnr) .. '.png')
    if vim.fn.filereadable(image_path) == 1 then
      return image_integration.render_inline(bufnr, image_path, mermaider.config)
    end

    mermaider.render_current_buffer()
    return true
  end

  -- Upstream render_inline/markdown can pass y = line_count (0-based, past EOF), which triggers E966 in image.nvim.
  local orig_render_image = image_integration.render_image
  image_integration.render_image = function(image_path, options)
    if options and options.inline and options.y then
      local buf = options.buffer or vim.api.nvim_get_current_buf()
      if vim.api.nvim_buf_is_valid(buf) then
        local max_row = math.max(0, vim.api.nvim_buf_line_count(buf) - 1)
        if options.y > max_row then
          options = vim.tbl_extend('force', options, { y = max_row })
        end
      end
    end
    return orig_render_image(image_path, options)
  end

  vim.keymap.set('n', '<leader>mr', '<cmd>MermaiderRender<CR>', { desc = '[M]ermaid [R]ender', silent = true })
  vim.keymap.set('n', '<leader>mp', '<cmd>MermaiderPreview<CR>', { desc = '[M]ermaid [P]review', silent = true })
  vim.keymap.set('n', '<leader>mb', '<cmd>MermaiderRenderBlock<CR>', { desc = '[M]ermaid render [B]lock', silent = true })
  vim.keymap.set('n', '<leader>ma', '<cmd>MermaiderRenderAllBlocks<CR>', { desc = '[M]ermaid render [A]ll blocks', silent = true })
  vim.keymap.set('n', '<leader>mc', '<cmd>MermaiderCacheClear<CR>', { desc = '[M]ermaid [C]lear cache', silent = true })
end

return M
