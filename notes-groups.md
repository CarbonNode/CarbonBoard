# Groups, tile size, seek and clip art position

Everything below this note was moved here word for word from the root `CLAUDE.md` (beside this file) on 2026-12-24. It spans `src/components/`, `electron/` and `server/`, which is why it is a notes file and not one folder's `CLAUDE.md`. Paths in it are written from the repo root.

## Groups: one tile that flies out (2026-09-18)

A **group** (`sub_categories`, "Add Group" inside a category) is, by default, ONE tile on the
board ??? a stacked square showing up to four of its members' art and a count. Clicking it opens
a **flyout** anchored to the tile with every member as a normal `SoundCard` (click plays; the
flyout stays open so you can fire several); **shift-click** the tile, the dice on it, or
**Random** in the flyout plays a random member (never the same one twice in a row). Right-click:
Open / Play random / Rename / Show inline / Delete. "Show inline" (`collapsed = false`) turns
it back into the old header-plus-section layout, and the section header's collapse arrow
reverses it. The row (list-view) form opens the same flyout. Component: `src/components/GroupStack.tsx`;
wiring in `SoundGrid.tsx` (stacks render ahead of the ungrouped sounds; a sound dragged onto a
stack joins it; dropping on the board around it ungroups).

The phone remote (`electron/web-remote.html`) draws the same stacks, opening a bottom sheet
with the members and a RANDOM button. `/api/categories` carries `collapsed` per sub-category.

**The clip server owns groups too.** A server clip may carry `group` (`server/server.js`,
POST/PATCH `/api/clips`), and `clip-sync.ts` maps it to a sub-category by name inside the
clip's category ??? created collapsed on first sight. The console's Edit-clip sheet sets it. Sync
writes `subCategoryId` only when the server names a group (`COALESCE`), so a sound dragged into
a purely local group stays there. Groups' names are the only thing not stored per clip: rename
one on the desktop and the server's `group` string is unchanged, so the next sync creates the
old name again ??? rename from the console (edit each clip) if the group came from the server.

**Drag to combine / drop into a flyout.** Dragging a sound onto the MIDDLE of another card
(inner 50%) shows "Group together" and drops the pair into a new group (rename asked at once),
or into the target's existing group; the edges still reorder. Dropping into an open flyout, or
onto the tile, joins that group; dragging a member out of the flyout onto the board ungroups it.

**Tile size** (the resize glyph in the board header): width in px drives `repeat(auto-fill,
minmax(W, 1fr))`, height is the art area in px (tiles can be wide, tall or square); both live
in settings (`tileWidth`, `tileHeight`, 0 = the responsive default).

**The renderer must reload the LIBRARY on `settings:updated`**, not just settings ??? the
clip-server sync sends that same signal when it adds rows, and until 2026-09-18 the window kept
its boot-time list: a clip synced after launch was invisible on the board and, because
`hotkey:triggered` looked the id up in that stale list, `/api/play-clip` answered `success`
while nothing played. That is exactly how the fresh dog barks "never played" while every older
clip did. The hotkey handler now also fetches an unknown id from main before giving up.

**Seek** rides on `POST /api/pause` as `action: "seek:<seconds>"` (position within the trimmed
clip) because the node agent forwards only `action`/`soundId`/`clipId` to that route; the
console's transport bar uses it (click or drag the progress line).

The clip server also stores `imagePos {x,y}` (percent, null = centre) ??? where the button art's
subject is, applied as `object-position` on the console's cover-cropped tiles and set from the
console's Edit-clip crop control. CarbonBoard's own thumbnails are separate files and do not
read it (yet).
