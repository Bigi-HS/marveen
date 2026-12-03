#!/usr/bin/env node
// WAL write-contention stress benchmark for the Genesis/NoA two-connection DB
// setup (card 04e24f90 / DA finding ENG-ONC-02).
//
// WHAT IT MEASURES
//   src/db.ts (getDb) and src/noa-db.ts (getNoaDb) both open the SAME
//   store/noa.db as TWO separate better-sqlite3 connections, coordinated only
//   by WAL. noa-db.ts sets journal_size_limit=64MB + a TRUNCATE checkpoint loop;
//   db.ts does NOT (journal_size_limit stays at the SQLite default -1). This
//   bench quantifies, at Fazis-4a scale (11 and 22 simultaneous writers),
//   whether that setup actually contends, and whether a READ under a heavy
//   write burst can hit a lock-timeout and return EMPTY -> a false-green idle
//   signal (the specific risk in the card).
//
// CONCURRENCY MODEL
//   better-sqlite3 is synchronous, so a single event loop cannot produce real
//   write concurrency. Each writer is a worker_thread with its OWN connection
//   to the same temp DB file -- this is the real shape of N agent processes
//   contending over store/noa.db via WAL. The main thread is the READER,
//   issuing SELECTs on its own connection while the writers hammer, exactly
//   like scripts/kanban-stale-candidates.py reads while agents write.
//
// HARD SAFETY: operates ONLY on a mkdtemp throwaway DB. It REFUSES to run if the
//   target path resolves under the repo's store/ (or is named noa.db). Stressing
//   the live DB would disrupt the running fleet.
//
// PRAGMAs reproduce the live connections (verified against the source):
//   WRITERS/READER base: journal_mode=WAL, synchronous=NORMAL, foreign_keys=ON.
//   Then per-config toggles:
//     busy_timeout:        5000ms  (both db.ts:123 and noa-db.ts:37)  vs  0 (off)
//     journal_size_limit:  64MB    (noa-db.ts:40)                     vs -1 (db.ts gap)
//   wal_autocheckpoint stays at the SQLite default 1000 for all runs; noa-db.ts
//   additionally sets it explicitly to 1000 (same value) + a 15-min TRUNCATE
//   loop, which does not fire inside a few-second bench.
//
// Usage:
//   node scripts/wal-contention-bench.js                 # all levels, all configs
//   node scripts/wal-contention-bench.js --levels 1,11,22 --secs 4
//   node scripts/wal-contention-bench.js --json          # machine-readable
//
import { isMainThread, Worker, workerData, parentPort } from 'node:worker_threads'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// ---- shared schema: a kanban-like table, representative of real fleet writes.
// Mirrors the shape writers/readers hit: an id, an agent, a status the READ
// filters on, a payload blob to make each write non-trivial, and a timestamp.
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS bench_cards (
    id         INTEGER PRIMARY KEY,
    agent      TEXT NOT NULL,
    status     TEXT NOT NULL,
    payload    TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_bench_status ON bench_cards(status, updated_at);
`

// The "stale-candidates" style read the card warns about: a SELECT the idle
// logic depends on. If it times out under write load and returns [] the caller
// mis-reads "no open cards" -> false-green idle.
const READ_SQL = `SELECT id, agent, updated_at FROM bench_cards
                  WHERE status = 'in_progress' ORDER BY updated_at DESC LIMIT 50`

const PAYLOAD = 'x'.repeat(512) // ~0.5KB/row, realistic card-description size

function applyPragmas(db, { busyTimeout, journalSizeLimit }) {
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = NORMAL')
  db.pragma('foreign_keys = ON')
  db.pragma(`busy_timeout = ${busyTimeout}`)
  if (journalSizeLimit >= 0) db.pragma(`journal_size_limit = ${journalSizeLimit}`)
  // else: leave at SQLite default -1 (the db.ts gap we are quantifying)
}

// ===================== WORKER (one concurrent writer) =====================
if (!isMainThread) {
  const { dbPath, deadline, cfg, seedId } = workerData
  const db = new Database(dbPath)
  applyPragmas(db, cfg)
  const ins = db.prepare(
    `INSERT INTO bench_cards (agent, status, payload, updated_at) VALUES (?,?,?,?)`
  )
  const upd = db.prepare(`UPDATE bench_cards SET status=?, updated_at=? WHERE id=?`)

  let writes = 0
  let busyErrors = 0
  let lastId = seedId
  const agent = `w${seedId}`

  // Sustained burst: tight insert/update loop until the shared deadline. Each
  // iteration is its own implicit transaction (a real writer's unit of work),
  // which maximises WAL-lock handoff contention -- the worst realistic case.
  while (Date.now() < deadline) {
    try {
      const now = Date.now()
      const r = ins.run(agent, 'in_progress', PAYLOAD, now)
      lastId = Number(r.lastInsertRowid)
      // half the iterations also flip a row to 'done' -> churns the read index
      if (writes % 2 === 0) upd.run('done', now, lastId)
      writes++
    } catch (e) {
      if (isBusy(e)) busyErrors++
      else throw e
    }
  }
  db.close()
  parentPort.postMessage({ writes, busyErrors })
}

function isBusy(e) {
  const c = e && (e.code || '')
  return c === 'SQLITE_BUSY' || c === 'SQLITE_BUSY_SNAPSHOT' || c === 'SQLITE_LOCKED'
}

// ===================== MAIN (orchestrator + reader) =====================
if (isMainThread) {
  main().catch((e) => { console.error(e); process.exit(1) })
}

function parseArgs(argv) {
  const a = { levels: [1, 11, 22], secs: 4, json: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--levels') a.levels = argv[++i].split(',').map((s) => parseInt(s, 10)).filter((n) => n > 0)
    else if (argv[i] === '--secs') a.secs = Math.max(1, Math.min(10, parseFloat(argv[++i]) || 4))
    else if (argv[i] === '--json') a.json = true
  }
  return a
}

// SAFETY: refuse any target under the repo store/ or named noa.db.
function assertThrowaway(dbPath) {
  const resolved = path.resolve(dbPath)
  const repoStore = path.resolve(__dirname, '..', 'store') + path.sep
  if (resolved.startsWith(repoStore)) {
    throw new Error(`REFUSING to run: target ${resolved} is under the repo store/. This bench must only touch a mkdtemp throwaway DB.`)
  }
  if (path.basename(resolved).toLowerCase() === 'noa.db') {
    throw new Error(`REFUSING to run: target basename is noa.db (live DB). Use a throwaway temp path.`)
  }
  const tmpRoot = path.resolve(os.tmpdir()) + path.sep
  if (!resolved.startsWith(tmpRoot)) {
    throw new Error(`REFUSING to run: target ${resolved} is not under the OS temp dir (${os.tmpdir()}). mkdtemp only.`)
  }
}

function pct(sorted, p) {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return sorted[Math.max(0, idx)]
}

// Run ONE level (N writers) under ONE config, for `secs` seconds. The main
// thread is the reader; it issues READ_SQL back-to-back and records latency,
// busy-errors, and "empty while writers active" (the false-green case).
function runLevel(dbPath, n, secs, cfg) {
  // Fresh table per run so results are independent and WAL growth is per-run.
  for (const sfx of ['', '-wal', '-shm']) { try { fs.rmSync(dbPath + sfx, { force: true }) } catch {} }
  const seed = new Database(dbPath)
  applyPragmas(seed, cfg)
  seed.exec(SCHEMA)
  // Seed a baseline population so the read is non-trivial even at t0.
  const sins = seed.prepare(`INSERT INTO bench_cards (agent, status, payload, updated_at) VALUES (?,?,?,?)`)
  const stx = seed.transaction(() => {
    for (let i = 0; i < 200; i++) sins.run('seed', i % 3 === 0 ? 'in_progress' : 'done', PAYLOAD, Date.now())
  })
  stx()
  seed.close()

  const deadline = Date.now() + secs * 1000
  const workers = []
  for (let i = 0; i < n; i++) {
    workers.push(new Worker(__filename, { workerData: { dbPath, deadline, cfg, seedId: i + 1 } }))
  }
  const workerDone = Promise.all(
    workers.map((w) => new Promise((res, rej) => {
      w.on('message', (m) => res(m))
      w.on('error', rej)
    }))
  )

  // Reader on its own connection (the "second connection" of the real setup).
  const reader = new Database(dbPath)
  applyPragmas(reader, cfg)
  const readStmt = reader.prepare(READ_SQL)
  const latencies = []
  let readBusy = 0
  let emptyUnderLoad = 0
  let reads = 0

  // Synchronous read loop in lockstep with the (async) worker deadline. We
  // cannot await here without yielding the writers CPU, so we busy-poll the
  // clock -- the workers run on their OWN threads, so this does not starve them.
  while (Date.now() < deadline) {
    const t0 = process.hrtime.bigint()
    let rows
    try {
      rows = readStmt.all()
    } catch (e) {
      if (isBusy(e)) { readBusy++; continue }
      throw e
    }
    const t1 = process.hrtime.bigint()
    const ms = Number(t1 - t0) / 1e6
    latencies.push(ms)
    reads++
    // The false-green case: writers are active AND there ARE in_progress rows
    // (we seeded ~67), yet the read came back empty. Any empty row-set while
    // the table provably holds matching rows is a correctness failure.
    if (rows.length === 0) emptyUnderLoad++
  }

  // WAL peak: sample the -wal size right at the end, before workers exit/close
  // (close can trigger a checkpoint that shrinks it).
  let walPeak = 0
  try { walPeak = fs.statSync(dbPath + '-wal').size } catch {}

  reader.close()

  return workerDone.then((results) => {
    const writes = results.reduce((s, r) => s + r.writes, 0)
    const writerBusy = results.reduce((s, r) => s + r.busyErrors, 0)
    latencies.sort((a, b) => a - b)
    return {
      n,
      config: cfg.label,
      reads,
      readP50: pct(latencies, 50),
      readP95: pct(latencies, 95),
      readP99: pct(latencies, 99),
      readMax: latencies.length ? latencies[latencies.length - 1] : 0,
      readBusy,
      emptyUnderLoad,
      writes,
      writerBusy,
      writeTput: Math.round(writes / secs),
      walPeakKB: Math.round(walPeak / 1024),
    }
  })
}

async function main() {
  const args = parseArgs(process.argv.slice(2))

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wal-bench-'))
  const dbPath = path.join(tmpDir, 'bench-noa.db')
  assertThrowaway(dbPath)

  // The two live configs we are comparing. Config A reproduces the HARDENED
  // noa-db.ts connection; config B reproduces the db.ts GAP (no size limit).
  // We also run a NO-busy_timeout variant to isolate whether busy_timeout is
  // what prevents the false-empty read.
  const configs = [
    { label: 'noa-db(bt=5000,jsl=64M)', busyTimeout: 5000, journalSizeLimit: 64 * 1024 * 1024 },
    { label: 'db.ts(bt=5000,jsl=-1)',   busyTimeout: 5000, journalSizeLimit: -1 },
    { label: 'no-busy_timeout(bt=0)',   busyTimeout: 0,    journalSizeLimit: -1 },
  ]

  const all = []
  for (const cfg of configs) {
    for (const n of args.levels) {
      const r = await runLevel(dbPath, n, args.secs, cfg)
      all.push(r)
      if (!args.json) process.stderr.write(`  ran N=${String(n).padStart(2)}  ${cfg.label}\n`)
    }
  }

  // teardown
  try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}

  if (args.json) {
    console.log(JSON.stringify({ secs: args.secs, results: all }, null, 2))
    return
  }

  printTable(all, args.secs)
}

function printTable(rows, secs) {
  const H = ['config', 'N', 'reads', 'p50ms', 'p95ms', 'p99ms', 'maxms', 'rBusy', 'empty', 'wTput/s', 'wBusy', 'walKB']
  const fmt = (r) => [
    r.config, r.n, r.reads,
    r.readP50.toFixed(2), r.readP95.toFixed(2), r.readP99.toFixed(2), r.readMax.toFixed(2),
    r.readBusy, r.emptyUnderLoad, r.writeTput, r.writerBusy, r.walPeakKB,
  ]
  const body = rows.map(fmt)
  const widths = H.map((h, i) => Math.max(h.length, ...body.map((b) => String(b[i]).length)))
  const line = (cells) => cells.map((c, i) => String(c).padStart(widths[i])).join('  ')
  console.log(`\nWAL contention bench  (${secs}s/level, kanban-like table, each writer = own thread+connection)\n`)
  console.log(line(H))
  console.log(widths.map((w) => '-'.repeat(w)).join('  '))
  for (const b of body) console.log(line(b))
  console.log('')
}
