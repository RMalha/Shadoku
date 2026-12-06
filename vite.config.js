import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// The case JSONs in src/puzzles are committed on this branch (they are generated elsewhere).
// The daily feed the Android app reads (app/docs/architecture.md 3.5): the shipped dailies in src/puzzles (the same files the
// bundle already holds, so nothing new is exposed) as dist/data/daily/<id>.json, minified, and dist/data/daily/index.json
// listing them oldest first with each file's SHA-256. Build only: the dev server's queue never reaches it.
// The same plugin is in master's vite.config.js: keep the two in step.
function dailyFeed() {
  return {
    name: 'daily-feed',
    apply: 'build',
    generateBundle() {
      const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'src', 'puzzles')
      const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^shadoku_daily-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort() : []
      const dailies = []
      for (const f of files) {
        const c = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))
        if (!c || !c.daily || c.id !== 'daily-' + c.daily) throw new Error(`daily-feed: ${f} is not a daily contract`)
        const body = JSON.stringify(c)
        this.emitFile({ type: 'asset', fileName: `data/daily/${c.id}.json`, source: body })
        dailies.push({ id: c.id, daily: c.daily, sha256: crypto.createHash('sha256').update(body).digest('hex'), bytes: Buffer.byteLength(body) })
      }
      const today = dailies.length ? dailies[dailies.length - 1].id : null
      this.emitFile({ type: 'asset', fileName: 'data/daily/index.json', source: JSON.stringify({ version: 1, today, dailies }) })
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [dailyFeed(), react()],
})
