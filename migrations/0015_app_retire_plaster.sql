-- Shadoku app: the avatar cosmetic "acc-plaster" (Sticking plaster) is taken out of the game (the author, 2026-11-29). Frozen once
-- applied anywhere: a change is a new migration.
-- Apply:  npx wrangler d1 migrations apply shadoku --local | shadoku-test --remote --env preview | shadoku --remote
--
-- Its art, name and list entry are gone from src/ (src/avatarCosmeticsList.js, src/avatarKit.json, the app's tier pictures, ui.cosmetic.*).
-- Production never seeded the avatar cosmetics' `items` rows (functions/_lib/app/devkit.js), so there this changes nothing; on the
-- test server and local databases the dev kit had added the row and handed out copies:
--   * the row is switched off: no pack, Daily Reward, Shop of the day or dev kit deals it again (they read `active = 1` only);
--   * copies held are set to qty 0 (a row at 0 = "the account held it once", 0001's inventory note): it leaves every Album and
--     snapshot, and no merge can use it. Nothing is paid back: only test accounts could hold it.
-- A saved avatar that wears it still draws: the decoders drop an accessory they do not know (src/avatarLook.js fixAvatarLook),
-- and the next save writes the look without it (the server refuses a code naming it: src/avatarCosmetics.js avatarCodeOk).
UPDATE items SET active = 0 WHERE id = 'acc-plaster';
UPDATE inventory SET qty = 0 WHERE item_id = 'acc-plaster';
