# Sprite Review

Watch a sprite's palette and grid change beside the agent in Rex. The viewer reads sprite text through the pixel-art skill's renderer. It doesn't write PNGs or change the source file.

The viewer uses `~/.config/pi/agent/skills/pixel-art/.venv`. If the environment is missing, follow the setup in the skill's `SKILL.md`.

Choose **Sprite Review** in the Rex command palette and enter a sprite text path. Relative paths start from the active pane's working directory (or your home directory if Rex can't determine it). To open a split beside your shell from the command line:

```sh
rex do -b "$REX_BLOCK" sprite_review root="$PWD" file=art/sprite-frog.txt
```

Omit `root` to use the pane's working directory, or pass an absolute path as `file`.

The first valid version is the baseline. The previews show **Pinned**, **Live**, and **Delta**; pink marks changed pixels. Under the previews, **Source** shows the full sprite text and **Diff vs pinned** shows just the changed lines. On a narrow split, the text panels stack and `v` cycles the previews when only one fits.

Scroll with the wheel over either text panel, or use `Tab` to pick a panel and the arrow keys or `hjkl` to scroll it. The line range in each title shows what fits. Press `p` to pin the current valid sprite or `q` to close the pane. If a save is invalid, the pane shows the error and keeps the last valid preview and text.

## Outside Rex

The viewer also runs in any terminal that supports Kitty graphics:

```sh
~/.config/pi/agent/skills/pixel-art/.venv/bin/python \
  ~/.config/rex/sprite-review/sprite_review.py path/to/sprite.txt
```
