#!/usr/bin/env node
/**
 * transcripcion-queue.mjs
 *
 * Cola de transcripciones del programa. Publicar un episodio encola el audio;
 * un worker (timer systemd user, o `just transcripcion-run`) la va drenando de
 * a uno. La transcripción tarda decenas de minutos, así que nunca bloquea la
 * publicación.
 *
 * Estructura (dentro de materiales/programas/.transcripcion/):
 *   queue/    trabajos pendientes   (<stem>.json)
 *   running/  trabajo corriendo
 *   done/     terminados
 *   failed/   fallados (ver logs/<stem>.log)
 *   logs/     salida completa de cada transcripción
 *
 * Uso:
 *   node scripts/transcripcion-queue.mjs enqueue <audio|--episode NNN> [--force]
 *   node scripts/transcripcion-queue.mjs run [--limit N]
 *   node scripts/transcripcion-queue.mjs status
 *   node scripts/transcripcion-queue.mjs retry [<stem>|--all]
 *
 * Variables: TRANSCRIPCION_DIR (default materiales/programas/.transcripcion)
 */

import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  createWriteStream,
  openSync,
  closeSync,
} from "node:fs";
import { dirname, join, resolve, basename, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { findProgramaAudio, parseAudioFilename } from "./lib/programa-audio.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
const PROG_DIR = join(REPO_ROOT, "materiales", "programas");
const BASE = resolve(process.env.TRANSCRIPCION_DIR || join(PROG_DIR, ".transcripcion"));

const DIRS = {
  queue: join(BASE, "queue"),
  running: join(BASE, "running"),
  done: join(BASE, "done"),
  failed: join(BASE, "failed"),
  logs: join(BASE, "logs"),
};

const ENGINE = join(SCRIPT_DIR, "transcribir-programa.mjs");

/* ── Utilidades ────────────────────────── */

function ensureDirs() {
  for (const dir of Object.values(DIRS)) mkdirSync(dir, { recursive: true });
}

function jobFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => join(dir, f));
}

function readJob(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

const stemOf = (audioPath) => basename(audioPath, extname(audioPath));

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

function fail(msg) {
  console.error(`  ✗ ${msg}`);
  process.exit(1);
}

/* ── Lock del worker ───────────────────── */

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Toma el lock; null si hay otro worker vivo. */
function acquireLock() {
  ensureDirs();
  const lockPath = join(BASE, "worker.lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, "wx");
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return lockPath;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      const pid = Number((readFileSync(lockPath, "utf8") || "").trim());
      if (pid && pid !== process.pid && isPidAlive(pid)) return null;
      rmSync(lockPath, { force: true }); // lock huérfano
    }
  }
  return null;
}

/* ── Encolar ───────────────────────────── */

async function enqueue(args) {
  let audioPath = null;
  let force = false;
  const rest = [...args];

  while (rest.length) {
    const arg = rest.shift();
    if (arg === "--force") force = true;
    else if (arg === "--episode") {
      const entry = await findProgramaAudio({ num: Number(rest.shift()), releases: false });
      if (!entry) fail(`No hay audio de ese episodio en materiales/programas/`);
      audioPath = resolve(entry.srcPath);
    } else if (arg.startsWith("-")) fail(`Opción desconocida: ${arg}`);
    else audioPath = resolve(arg);
  }

  if (!audioPath) fail("Falta el audio (o --episode NNN)");
  if (!existsSync(audioPath)) fail(`No existe: ${audioPath}`);

  ensureDirs();
  const stem = stemOf(audioPath);

  // Ya transcrito
  if (!force && existsSync(join(dirname(audioPath), `${stem}-transcript.txt`))) {
    console.log(`  ⏭  ${stem}: ya hay transcript (--force para rehacer)`);
    return;
  }
  for (const dir of [DIRS.queue, DIRS.running]) {
    if (existsSync(join(dir, `${stem}.json`))) {
      console.log(`  ⏭  ${stem}: ya está encolado`);
      return;
    }
  }

  const parsed = parseAudioFilename(basename(audioPath));
  const job = {
    stem,
    audioPath,
    num: parsed?.num ?? null,
    date: parsed?.date ? parsed.date.toISOString().slice(0, 10) : todayISO(),
    enqueuedAt: new Date().toISOString(),
  };
  const jobPath = join(DIRS.queue, `${stem}.json`);
  writeFileSync(jobPath, `${JSON.stringify(job, null, 2)}\n`);
  console.log(`  ⏳ Encolado: ${stem} → ${jobPath}`);
}

/* ── Correr la cola ────────────────────── */

function runEngine(job, logPath) {
  return new Promise((resolvePromise) => {
    const out = createWriteStream(logPath, { flags: "a" });
    out.write(`\n=== ${new Date().toISOString()} ${job.stem} ===\n`);

    const child = spawn(process.execPath, [ENGINE, job.audioPath], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });

    child.stdout.on("data", (d) => {
      out.write(d);
      process.stdout.write(d);
    });
    child.stderr.on("data", (d) => {
      out.write(d);
      process.stderr.write(d);
    });
    child.on("close", (code) => {
      out.end(() => resolvePromise(code ?? 1));
    });
  });
}

async function run(args) {
  const limitIdx = args.indexOf("--limit");
  const limit = limitIdx >= 0 ? Number(args[limitIdx + 1]) : Infinity;

  const lockPath = acquireLock();
  if (!lockPath) {
    console.log("  ⏳ Ya hay un worker transcribiendo — no hago nada.");
    return 0;
  }

  let failures = 0;
  let processed = 0;

  try {
    const pending = jobFiles(DIRS.queue);
    if (pending.length === 0) {
      console.log("  ✓ No hay transcripciones pendientes.");
      return 0;
    }
    console.log(`  🎧 ${pending.length} trabajo(s) en la cola`);

    for (const path of pending) {
      if (processed >= limit) break;
      const job = readJob(path);
      if (!job?.audioPath) {
        rmSync(path, { force: true });
        continue;
      }

      const runningPath = join(DIRS.running, basename(path));
      renameSync(path, runningPath);
      const logPath = join(DIRS.logs, `${job.stem}.log`);
      const started = Date.now();

      console.log(`\n  ▶ ${job.stem} (${job.audioPath})`);
      const code = await runEngine(job, logPath);

      const meta = {
        ...job,
        finishedAt: new Date().toISOString(),
        elapsedSecs: Math.round((Date.now() - started) / 1000),
        exitCode: code,
      };

      if (code === 0) {
        writeFileSync(join(DIRS.done, basename(path)), `${JSON.stringify(meta, null, 2)}\n`);
        rmSync(runningPath, { force: true });
        console.log(`  ✓ ${job.stem} listo en ${meta.elapsedSecs}s (log: ${logPath})`);
      } else {
        failures++;
        writeFileSync(join(DIRS.failed, basename(path)), `${JSON.stringify(meta, null, 2)}\n`);
        rmSync(runningPath, { force: true });
        console.error(`  ✗ ${job.stem} falló (exit ${code}) — ver ${logPath}`);
      }
      processed++;
    }
  } finally {
    rmSync(lockPath, { force: true });
  }

  return failures > 0 ? 1 : 0;
}

/* ── Estado ────────────────────────────── */

function describe(dir, label) {
  const files = jobFiles(dir);
  if (files.length === 0) return;
  console.log(`\n  ${label} (${files.length})`);
  for (const path of files) {
    const job = readJob(path);
    const when = job?.finishedAt ?? job?.enqueuedAt ?? "";
    const extra =
      job?.exitCode != null && job.exitCode !== 0 ? ` — exit ${job.exitCode}` : "";
    console.log(`    • ${job?.stem ?? basename(path, ".json")}  ${when}${extra}`);
  }
}

function status() {
  console.log(`  Cola: ${BASE}`);
  describe(DIRS.running, "Corriendo");
  describe(DIRS.queue, "Pendientes");
  describe(DIRS.failed, "Fallados");
  describe(DIRS.done, "Terminados");
  const lockPath = join(BASE, "worker.lock");
  if (existsSync(lockPath)) {
    const pid = (readFileSync(lockPath, "utf8") || "").trim();
    console.log(`\n  Worker: pid ${pid} ${isPidAlive(Number(pid)) ? "(activo)" : "(stale)"}`);
  }
  console.log("");
}

/* ── Reintentar ────────────────────────── */

function retry(args) {
  ensureDirs();
  const all = args.includes("--all");
  const stem = args.find((a) => !a.startsWith("-"));
  const files = jobFiles(DIRS.failed);
  let moved = 0;

  for (const path of files) {
    if (!all && stem && !basename(path).startsWith(stem)) continue;
    renameSync(path, join(DIRS.queue, basename(path)));
    moved++;
  }

  if (moved === 0) {
    console.log("  ✓ Nada para reintentar.");
    return 0;
  }
  console.log(`  ↻ ${moved} trabajo(s) devueltos a la cola`);
  return 0;
}

/* ── Dispatch ──────────────────────────── */

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case "enqueue":
      await enqueue(rest);
      return 0;
    case "run":
      return run(rest);
    case "status":
      status();
      return 0;
    case "retry":
      return retry(rest);
    case "-h":
    case "--help":
    case undefined:
      console.log(`Uso: node scripts/transcripcion-queue.mjs <enqueue|run|status|retry> [args]`);
      return 0;
    default:
      fail(`Subcomando desconocido: ${cmd}`);
  }
}

process.exitCode = await main();
