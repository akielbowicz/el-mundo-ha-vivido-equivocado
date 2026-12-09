#!/usr/bin/env node
/**
 * transcribir-programa.mjs
 *
 * Transcribe la grabación de un programa (whisper.cpp, castellano) y deja los
 * timestamps listos para hacer los cortes de audio:
 *
 *   <stem>-transcript.txt    texto con timestamps ([inicio --> fin] texto)
 *   <stem>-transcript.json   segmentos + loops + cortes + bloques (datos)
 *   <stem>-cortes.org        tabla de bloques, cortes candidatos y trim-audio
 *
 * Por qué por tramos: large-v3-turbo se va en loop de alucinación sobre
 * música/ambiente y se come minutos de programa (pasó en los episodios 012 y
 * 013). Cada tramo se transcribe aislado con -mc 0 (sin contexto heredado) y
 * con los timestamps desplazados al unirlos; cada tramo se cachea en disco,
 * así el trabajo se puede cortar y retomar.
 *
 * Uso:
 *   node scripts/transcribir-programa.mjs <audio|NNN> [opciones]
 *
 * Opciones:
 *   --episode NNN        resolver el audio del episodio desde materiales/programas
 *   --model PATH         modelo ggml (default: $WHISPER_MODEL o ~/models/ggml-large-v3-turbo.bin)
 *   --chunk SECS         duración de cada tramo (default 600)
 *   --threads N          threads para whisper-cli (default: núcleos disponibles)
 *   --language LANG      idioma (default es)
 *   --outdir DIR         dónde escribir las salidas (default: dir del audio)
 *   --chunk-dir DIR      caché de tramos (default: <dir audio>/.transcripcion/<stem>)
 *   --force              descarta la caché de tramos y re-transcribe todo
 *   --min-silence SECS   silencio mínimo para punto de corte (default 4)
 *   --min-gap SECS       hueco sin voz mínimo para candidato a corte (default 45)
 *   --quiet              sin progreso por tramo
 *   -h, --help
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { homedir, cpus, tmpdir } from "node:os";
import { dirname, join, resolve, basename, extname } from "node:path";
import {
  cleanSegments,
  mergeChunks,
  parseSilences,
  findCuts,
  buildBlocks,
  renderTranscriptTxt,
  renderCortesOrg,
  formatClock,
} from "./lib/transcript-timing.mjs";
import { findProgramaAudio, parseAudioFilename } from "./lib/programa-audio.mjs";

const DEFAULT_MODEL = process.env.WHISPER_MODEL || join(homedir(), "models/ggml-large-v3-turbo.bin");
const DEFAULT_CHUNK_SECS = 600;
const SILENCE_NOISE = "-35dB"; // umbral de silencedetect
const SILENCE_MIN_SECS = 1.5;

/* ── Args ──────────────────────────────── */

function parseArgs(argv) {
  const opts = {
    input: null,
    episode: null,
    model: DEFAULT_MODEL,
    chunk: DEFAULT_CHUNK_SECS,
    threads: Math.max(4, Math.min(16, cpus().length)),
    language: "es",
    outdir: null,
    chunkDir: null,
    force: false,
    minSilence: 4,
    minGap: 45,
    quiet: false,
  };

  const args = [...argv];
  while (args.length) {
    const arg = args.shift();
    switch (arg) {
      case "-h":
      case "--help":
        console.log(HELP);
        process.exit(0);
      case "--episode":
        opts.episode = Number(args.shift());
        break;
      case "--model":
        opts.model = resolve(args.shift());
        break;
      case "--chunk":
        opts.chunk = Number(args.shift());
        break;
      case "--threads":
        opts.threads = Number(args.shift());
        break;
      case "--language":
        opts.language = args.shift();
        break;
      case "--outdir":
        opts.outdir = resolve(args.shift());
        break;
      case "--chunk-dir":
        opts.chunkDir = resolve(args.shift());
        break;
      case "--force":
        opts.force = true;
        break;
      case "--min-silence":
        opts.minSilence = Number(args.shift());
        break;
      case "--min-gap":
        opts.minGap = Number(args.shift());
        break;
      case "--quiet":
        opts.quiet = true;
        break;
      default:
        if (arg.startsWith("-")) fail(`Opción desconocida: ${arg}`);
        opts.input = arg;
    }
  }

  if (!opts.input && opts.episode == null) fail("Falta el audio de entrada (o --episode NNN)");
  if (!Number.isFinite(opts.chunk) || opts.chunk <= 0) fail("--chunk inválido");
  return opts;
}

const HELP = `Uso: node scripts/transcribir-programa.mjs <audio|--episode NNN> [opciones]

Transcribe la grabación de un programa y deja timestamps + cortes candidatos.

Opciones:
  --episode NNN        resolver el audio desde materiales/programas
  --model PATH         modelo ggml (default: $WHISPER_MODEL o ~/models/ggml-large-v3-turbo.bin)
  --chunk SECS         duración de cada tramo (default ${DEFAULT_CHUNK_SECS})
  --threads N          threads de whisper-cli (default: núcleos)
  --language LANG      idioma (default es)
  --outdir DIR         directorio de salida (default: dir del audio)
  --chunk-dir DIR      caché de tramos (default: <dir audio>/.transcripcion/<stem>)
  --force              re-transcribir todo (descarta la caché)
  --min-silence SECS   silencio mínimo para corte (default 4)
  --min-gap SECS       hueco sin voz mínimo para corte (default 45)
  --quiet              sin progreso por tramo
`;

function fail(msg) {
  console.error(`  ✗ ${msg}`);
  process.exit(1);
}

/* ── Helpers ───────────────────────────── */

const log = (opts, ...msg) => {
  if (!opts.quiet) console.error(...msg);
};

function requireBin(bin, hint) {
  const r = spawnSync("which", [bin], { encoding: "utf8" });
  if (r.status !== 0) fail(`No encuentro "${bin}". ${hint}`);
}

function ffprobeDurationMs(file) {
  const r = spawnSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file],
    { encoding: "utf8" },
  );
  const secs = Number((r.stdout || "").trim());
  if (!Number.isFinite(secs) || secs <= 0) fail(`No pude leer la duración de ${file}`);
  return Math.round(secs * 1000);
}

/** Silencios medidos por ffmpeg sobre el audio completo. */
function detectSilences(file, durationMs) {
  const r = spawnSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-nostats",
      "-i",
      file,
      "-af",
      `silencedetect=noise=${SILENCE_NOISE}:d=${SILENCE_MIN_SECS}`,
      "-f",
      "null",
      "-",
    ],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return parseSilences(r.stderr || "", { durationMs });
}

/**
 * whisper.cpp JSON (-ojf) → [{startMs,endMs,text,prob}]
 * prob = probabilidad media de los tokens (baja en música cantada).
 */
function readWhisperJson(path) {
  const data = JSON.parse(readFileSync(path, "utf8"));
  const segs = data.transcription ?? data.segments ?? [];
  return segs.map((s) => {
    const probs = (s.tokens ?? []).map((t) => t.p).filter((x) => typeof x === "number");
    return {
      startMs: s.offsets?.from ?? s.start ?? 0,
      endMs: s.offsets?.to ?? s.end ?? 0,
      text: s.text ?? "",
      prob: probs.length ? probs.reduce((a, b) => a + b, 0) / probs.length : null,
    };
  });
}

/**
 * Reparto en tramos: no deja una cola de menos de MIN_TAIL_MS (whisper tarda
 * lo mismo en un tramo de 5s que en uno de 10min, y la cola corta ensucia).
 */
function planChunks(durationMs, chunkMs) {
  const MIN_TAIL_MS = 10000;
  const list = [];
  let start = 0;
  while (start < durationMs) {
    let dur = Math.min(chunkMs, durationMs - start);
    if (durationMs - (start + dur) < MIN_TAIL_MS) dur = durationMs - start;
    list.push({ startMs: start, durMs: dur });
    start += dur;
  }
  return list;
}

function extractChunk(audio, startMs, durMs, outWav) {
  const r = spawnSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-y",
      "-i",
      audio,
      "-ss",
      (startMs / 1000).toFixed(3),
      "-t",
      (durMs / 1000).toFixed(3),
      "-ac",
      "1",
      "-ar",
      "16000",
      "-c:a",
      "pcm_s16le",
      outWav,
    ],
    { encoding: "utf8" },
  );
  if (r.status !== 0) fail(`ffmpeg falló al cortar el tramo en ${formatClock(startMs)}: ${r.stderr}`);
}

function transcribeChunk(opts, wav, prefix) {
  const r = spawnSync(
    "whisper-cli",
    [
      "-m",
      opts.model,
      "-f",
      wav,
      "-l",
      opts.language,
      "-t",
      String(opts.threads),
      "-mc",
      "0", // sin contexto heredado: evita el loop sobre música
      "-bs",
      "5",
      "-bo",
      "5",
      "-nt",
      "-np",
      "-ojf",
      "-of",
      prefix,
    ],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (r.status !== 0) fail(`whisper-cli falló (${basename(prefix)}): ${r.stderr?.slice(-800)}`);
}

/* ── Main ──────────────────────────────── */

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  requireBin("ffmpeg", "Instalá ffmpeg.");
  requireBin("ffprobe", "Instalá ffmpeg.");
  requireBin("whisper-cli", "Instalá whisper.cpp (brew install whisper-cpp).");
  if (!existsSync(opts.model)) {
    fail(`No existe el modelo ${opts.model}. Bajalo de huggingface.co/ggerganov/whisper.cpp o pasá --model.`);
  }

  let audio;
  let num = null;
  let date = null;

  if (opts.episode != null) {
    const entry = await findProgramaAudio({ num: opts.episode, releases: false });
    if (!entry) fail(`No hay audio del episodio ${opts.episode} en materiales/programas/`);
    audio = resolve(entry.srcPath);
    num = entry.num;
    date = entry.date.toISOString().slice(0, 10);
  } else {
    audio = resolve(opts.input);
    if (!existsSync(audio)) fail(`No existe: ${audio}`);
    const parsed = parseAudioFilename(basename(audio));
    if (parsed) {
      num = parsed.num;
      date = parsed.date.toISOString().slice(0, 10);
    }
  }

  const stem = basename(audio, extname(audio));
  const outdir = opts.outdir ?? dirname(audio);
  const chunkDir = opts.chunkDir ?? join(outdir, ".transcripcion", stem);
  mkdirSync(chunkDir, { recursive: true });

  const durationMs = ffprobeDurationMs(audio);
  const plan = planChunks(durationMs, opts.chunk * 1000);
  const total = plan.length;

  log(opts, "");
  log(opts, `  Audio:    ${audio}`);
  log(opts, `  Duración: ${formatClock(durationMs)} · ${total} tramo(s) de ${opts.chunk}s`);
  log(opts, `  Modelo:   ${basename(opts.model)} · ${opts.threads} threads`);
  log(opts, `  Caché:    ${chunkDir}`);
  log(opts, "");

  const started = Date.now();
  const chunks = [];

  for (let i = 0; i < total; i++) {
    const { startMs, durMs } = plan[i];
    const prefix = join(chunkDir, `chunk-${String(i).padStart(3, "0")}`);
    const jsonPath = `${prefix}.json`;

    if (opts.force && existsSync(jsonPath)) rmSync(jsonPath, { force: true });

    if (existsSync(jsonPath)) {
      log(opts, `  [${i + 1}/${total}] ⏭  ${formatClock(startMs)} — ya transcrito`);
    } else {
      const wav = join(tmpdir(), `programa-${stem}-${String(i).padStart(3, "0")}.wav`);
      log(opts, `  [${i + 1}/${total}] 🎧 ${formatClock(startMs)} → transcribiendo…`);
      try {
        extractChunk(audio, startMs, durMs, wav);
        transcribeChunk(opts, wav, prefix);
      } finally {
        rmSync(wav, { force: true });
      }
      const elapsed = (Date.now() - started) / 1000;
      const doneRatio = (i + 1) / total;
      const eta = doneRatio < 1 ? Math.round((elapsed / doneRatio) * (1 - doneRatio)) : 0;
      log(opts, `  [${i + 1}/${total}] ✓ listo (${Math.round(elapsed)}s, ETA ~${Math.round(eta / 60)}min)`);
    }

    chunks.push({ offsetMs: startMs, segments: readWhisperJson(jsonPath) });
  }

  const merged = mergeChunks(chunks);
  const { segments, loops } = cleanSegments(merged);
  const silences = detectSilences(audio, durationMs);
  const cuts = findCuts({
    segments,
    silences,
    durationMs,
    minSilenceMs: opts.minSilence * 1000,
    minGapMs: opts.minGap * 1000,
  });
  const blocks = buildBlocks({ segments, cuts, durationMs });

  const outputs = {
    transcriptTxt: join(outdir, `${stem}-transcript.txt`),
    transcriptJson: join(outdir, `${stem}-transcript.json`),
    cortesOrg: join(outdir, `${stem}-cortes.org`),
  };

  writeFileSync(outputs.transcriptTxt, renderTranscriptTxt(segments));
  writeFileSync(
    outputs.transcriptJson,
    `${JSON.stringify(
      {
        audio: basename(audio),
        num,
        date,
        durationMs,
        model: basename(opts.model),
        language: opts.language,
        chunkSecs: opts.chunk,
        generatedAt: new Date().toISOString(),
        segments,
        loops,
        silences,
        cuts,
        blocks,
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    outputs.cortesOrg,
    renderCortesOrg({
      num: num ?? 0,
      date: date ?? new Date().toISOString().slice(0, 10),
      audioFile: basename(audio),
      durationMs,
      blocks,
      cuts,
      loops,
      model: basename(opts.model),
    }),
  );

  const spoken = segments.reduce((acc, s) => acc + (s.endMs - s.startMs), 0);

  console.log("");
  console.log(`  ✓ Transcript: ${outputs.transcriptTxt}`);
  console.log(`  ✓ Datos:      ${outputs.transcriptJson}`);
  console.log(`  ✓ Cortes:     ${outputs.cortesOrg}`);
  console.log("");
  console.log(
    `  ${segments.length} segmentos · ${Math.round(spoken / 1000)}s de voz · ${blocks.length} bloques · ${cuts.length} cortes candidatos · ${loops.length} loops descartados · ${Math.round((Date.now() - started) / 1000)}s`,
  );
  console.log("");
}

main().catch((err) => fail(err.stack || err.message));
