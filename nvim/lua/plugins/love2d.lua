local M = {}

function M.setup()
  local notify = vim.notify
  vim.notify = function(msg, level, opts)
    if msg == 'Love2D project detected, enabling love2d.nvim' or msg == 'Setting up LÖVE LSP...' then
      return
    end
    return notify(msg, level, opts)
  end
  local options = {}
  local bundled_love = '/Applications/Love.app/Contents/MacOS/love'
  if vim.fn.executable(bundled_love) == 1 then
    -- Launching through the CLI symlink can hide the bundle ID from Spaceman.
    options.path_to_love_bin = bundled_love
  end
  local ok, err = pcall(require('love2d').setup, options)
  vim.notify = notify
  if not ok then
    error(err)
  end

  vim.keymap.set('n', '<leader>v', '<Nop>', { desc = 'LÖVE' })
  vim.keymap.set('n', '<leader>vv', '<cmd>LoveRun<cr>', { desc = 'Run LÖVE' })
  vim.keymap.set('n', '<leader>vs', '<cmd>LoveStop<cr>', { desc = 'Stop LÖVE' })
end

return M
