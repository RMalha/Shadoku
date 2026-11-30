// The released daily contracts the deployed site carries, as the solve proof needs them (proof.js storedAnswer falls back to
// these for a daily missing from case_answers): { "daily-YYYY-MM-DD": { suspects: [{ id, solution }], shadow, shadowSuspect: { id },
// assassins?: [{ id, solution }] } }.
// EMPTY HERE ON PURPOSE. tools/release_daily.py (write_daily_cases, in its deploy step) overwrites this file in the build worktree
// with the dailies it mirrored into src/puzzles, after the release commit and before `wrangler pages deploy`: the deployed functions
// then know every shipped daily's answer with no database write, and the file is never committed with data (the next run's
// checkout puts this stub back). Local dev and the tests use case_answers (node scripts/app-case-index.mjs) instead.
export default {};
