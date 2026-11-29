-- Floor tiles (the author, 2026-11-28: "players should be able to use different tiles of floor in the same room, so they should be
-- placed, like the props"). A room keeps its `floor` (migrations/0007) as the base every tile shows; `tiles` lists the tiles that
-- show another floor:
--   tiles   JSON [{x, y, floor}] in the room's own coordinates (like a layout's), floor one of hideout.js FLOORS, no tile twice,
--           stored sorted (y, x), at most 16 KB. A step that grows the room toward the left or up shifts them with the layout
--           and the edges (hideout.js growStatements). Floors are free: no item, no inventory.
-- Until this is applied the hideout endpoints answer 503 schema, like before 0005 and 0007.
ALTER TABLE hideout_rooms ADD COLUMN tiles TEXT NOT NULL DEFAULT '[]' CHECK (length(tiles) <= 16384);
