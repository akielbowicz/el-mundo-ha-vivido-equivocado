/**
 * transcript-timing.mjs
 *
 * Lógica pura (sin I/O) de la transcripción del programa: conversión de
 * timestamps, limpieza de los loops de alucinación típicos de whisper,
 * costura de chunks transcritos por separado, detección de puntos de corte
 * (silencios / huecos sin voz) y armado de la tabla de bloques con sus
 * timestamps.
 *
 * La usa scripts/transcribir-programa.mjs. Todo lo que se pueda testear sin
 * audio ni whisper vive acá, para poder cubrirlo con node --test.
 */

/* ── Timestamps ────────────────────────── */

const TS_RE = /^(\d+):(\d{2}):(\d{2})(?:[,.](\d{1,3}))?$/;

/** "00:00:18,820" → 18820 (ms). null si no matchea. */
export function parseTs(ts) {
  if (typeof ts !== "string") return null;
  const m = ts.trim().match(TS_RE);
  if (!m) return null;
  const [, h, mi, s, frac] = m;
  const ms = frac ? Number(frac.padEnd(3, "0")) : 0;
  return Number(h) * 3_600_000 + Number(mi) * 60_000 + Number(s) * 1000 + ms;
}

const pad2 = (n) => String(n).padStart(2, "0");

/** 18820 → "00:00:18" */
export function formatClock(ms) {
  const total = Math.max(0, Math.floor((ms ?? 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
}

/** 18820 → "00:00:18,820" */
export function formatSrt(ms) {
  const msSafe = Math.max(0, Math.floor(ms ?? 0));
  return `${formatClock(msSafe)},${String(msSafe % 1000).padStart(3, "0")}`;
}

/* ── Normalización de texto ────────────── */

/**
 * Minúsculas, sin acentos, sin puntuación y con espacios colapsados.
 * Sirve solo para comparar (dedup / loops), no para mostrar.
 */
export function normalizeText(text) {
  return String(text ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// Frases que whisper inventa sobre música o silencio. Se descartan siempre.
// ("Vamos con una canción" queda afuera a propósito: puede ser texto real;
// eso lo agarra la detección de repeticiones.)
export const HALLUCINATION_PHRASES = [
  "suscribete al canal",
  "gracias por ver el video",
  "subtitulos realizados por la comunidad",
  "amara org",
  "edicion de subtitulos",
];

const isKnownHallucination = (norm) =>
  HALLUCINATION_PHRASES.some((p) => norm.includes(p));

/* ── Limpieza de loops ─────────────────── */

const DEFAULT_MIN_REPEAT = 3;
const LOOP_MERGE_GAP_MS = 1500;

/**
 * Saca los segmentos que whisper alucina y devuelve los loops para reportar.
 *
 * Dos mecanismos:
 *   1. Frases conocidas (HALLUCINATION_PHRASES) → se descartan siempre.
 *   2. Repetición: el mismo texto normalizado minRepeat veces seguidas
 *      (típico sobre música: "Vamos con una canción" x100).
 *
 * @param {Array<{startMs:number,endMs:number,text:string}>} segments
 * @returns {{segments: Array, loops: Array<{startMs,endMs,count,reason,text}>}}
 */
export function cleanSegments(segments, { minRepeat = DEFAULT_MIN_REPEAT } = {}) {
  const loops = [];
  const kept = [];

  for (const seg of segments ?? []) {
    const norm = normalizeText(seg.text);
    if (!norm) continue;
    if (isKnownHallucination(norm)) {
      loops.push({
        startMs: seg.startMs,
        endMs: seg.endMs,
        count: 1,
        reason: "frase-conocida",
        text: seg.text.trim(),
      });
      continue;
    }
    kept.push({ ...seg, norm });
  }

  // Repeticiones consecutivas sobre lo que quedó
  const out = [];
  let i = 0;
  while (i < kept.length) {
    let j = i + 1;
    while (j < kept.length && kept[j].norm === kept[i].norm) j++;
    const count = j - i;
    if (count >= minRepeat) {
      loops.push({
        startMs: kept[i].startMs,
        endMs: kept[j - 1].endMs,
        count,
        reason: "repetido",
        text: kept[i].text.trim(),
      });
    } else {
      for (let k = i; k < j; k++) {
        const { norm, ...seg } = kept[k];
        out.push(seg);
      }
    }
    i = j;
  }

  return { segments: out, loops: coalesceLoops(loops) };
}

/** Une loops seguidos con el mismo motivo/texto (cientos de líneas → 1 fila). */
function coalesceLoops(loops) {
  const sorted = [...loops].sort((a, b) => a.startMs - b.startMs);
  const merged = [];
  for (const loop of sorted) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.reason === loop.reason &&
      prev.text === loop.text &&
      loop.startMs - prev.endMs <= LOOP_MERGE_GAP_MS
    ) {
      prev.endMs = Math.max(prev.endMs, loop.endMs);
      prev.count += loop.count;
      continue;
    }
    merged.push({ ...loop });
  }
  return merged;
}

/* ── Costura de chunks ─────────────────── */

/**
 * Une los resultados de transcribir el audio por tramos: aplica el offset de
 * cada chunk, ordena y descarta el segmento duplicado del borde.
 *
 * @param {Array<{offsetMs:number, segments:Array}>} chunks
 */
export function mergeChunks(chunks) {
  const flat = [];
  for (const chunk of chunks ?? []) {
    const offsetMs = chunk.offsetMs ?? 0;
    for (const seg of chunk.segments ?? []) {
      flat.push({
        startMs: seg.startMs + offsetMs,
        endMs: seg.endMs + offsetMs,
        text: seg.text,
        // La confianza viaja con el segmento (la usan los bloques)
        ...(typeof seg.prob === "number" ? { prob: seg.prob } : {}),
      });
    }
  }
  flat.sort((a, b) => a.startMs - b.startMs);

  const out = [];
  let prevNorm = null;
  for (const seg of flat) {
    const norm = normalizeText(seg.text);
    if (norm && norm === prevNorm) continue; // borde repetido entre chunks
    prevNorm = norm;
    out.push(seg);
  }
  return out;
}

/* ── Silencios (ffmpeg silencedetect) ──── */

const START_RE = /silence_start:\s*(-?[\d.]+)/;
const END_RE = /silence_end:\s*(-?[\d.]+)/;
const DUR_RE = /silence_duration:\s*(-?[\d.]+)/;

/**
 * Parsea la salida de `ffmpeg -af silencedetect`. Un silencio sin cierre
 * (el audio termina en silencio) se cierra con `durationMs`.
 *
 * @returns {Array<{startMs:number,endMs:number,durationMs:number}>}
 */
export function parseSilences(log, { durationMs = null } = {}) {
  const out = [];
  let open = null;

  for (const line of String(log ?? "").split("\n")) {
    const s = line.match(START_RE);
    if (s) {
      open = Math.round(Number(s[1]) * 1000);
      continue;
    }
    const e = line.match(END_RE);
    if (e && open !== null) {
      const endMs = Math.round(Number(e[1]) * 1000);
      const d = line.match(DUR_RE);
      out.push({
        startMs: open,
        endMs,
        durationMs: d ? Math.round(Number(d[1]) * 1000) : endMs - open,
      });
      open = null;
    }
  }

  if (open !== null && durationMs != null && durationMs > open) {
    out.push({ startMs: open, endMs: durationMs, durationMs: durationMs - open });
  }
  return out;
}

/* ── Puntos de corte ───────────────────── */

const DEFAULT_MIN_SILENCE_MS = 4000;
const DEFAULT_MIN_GAP_MS = 45000;

/** Fusiona rangos contiguos/solapados (gap de tolerancia en ms). */
function mergeRanges(ranges, toleranceMs = 500) {
  const sorted = [...ranges].sort((a, b) => a.startMs - b.startMs);
  const out = [];
  for (const r of sorted) {
    const prev = out[out.length - 1];
    if (prev && r.startMs - prev.endMs <= toleranceMs) {
      prev.endMs = Math.max(prev.endMs, r.endMs);
      continue;
    }
    out.push({ startMs: r.startMs, endMs: r.endMs });
  }
  return out;
}

const overlaps = (a, b) => a.startMs < b.endMs && b.startMs < a.endMs;

/**
 * Puntos de corte candidatos: ventanas del programa donde no hay voz.
 *
 * Dos fuentes, en este orden de confianza:
 *   1. Silencios medidos por ffmpeg (≥ minSilenceMs) → ventana precisa, es el
 *      lugar natural para cortar. Se prefieren sobre los huecos de voz porque
 *      whisper.cpp suele tilear los segmentos (0–240s sin cortes internos) y
 *      entonces no hay huecos que detectar.
 *   2. Huecos entre segmentos de voz (≥ minGapMs) que no estén ya cubiertos
 *      por un silencio: sirven cuando no hay silencio digital (música de fondo).
 *
 * Los huecos del principio y del final del programa se ignoran (no son cortes
 * útiles). `atMs` es el centro de la ventana: el punto recomendado.
 *
 * @returns {Array<{startMs,endMs,atMs,lengthMs,kind:'silencio'|'sin-voz',silenceMs:number,before:string,after:string}>}
 */
export function findCuts({
  segments = [],
  silences = [],
  durationMs = 0,
  minSilenceMs = DEFAULT_MIN_SILENCE_MS,
  minGapMs = DEFAULT_MIN_GAP_MS,
} = {}) {
  const segs = [...segments].sort((a, b) => a.startMs - b.startMs);
  const windows = [];

  for (const r of mergeRanges(
    (silences ?? []).filter((s) => s.durationMs >= minSilenceMs),
  )) {
    windows.push({ startMs: r.startMs, endMs: r.endMs, kind: "silencio" });
  }

  for (let i = 0; i < segs.length - 1; i++) {
    const startMs = segs[i].endMs;
    const endMs = segs[i + 1].startMs;
    if (endMs - startMs < minGapMs) continue;
    if (windows.some((w) => overlaps(w, { startMs, endMs }))) continue;
    windows.push({ startMs, endMs, kind: "sin-voz" });
  }

  const lastEndingBefore = (ms) =>
    [...segs].reverse().find((s) => s.endMs <= ms + 1000)?.text ?? "";
  const firstStartingAfter = (ms) => segs.find((s) => s.startMs >= ms - 1000)?.text ?? "";

  return windows
    .sort((a, b) => a.startMs - b.startMs)
    .map((w) => ({
      startMs: w.startMs,
      endMs: w.endMs,
      atMs: Math.round((w.startMs + w.endMs) / 2),
      lengthMs: w.endMs - w.startMs,
      kind: w.kind,
      silenceMs: w.kind === "silencio" ? w.endMs - w.startMs : 0,
      before: lastEndingBefore(w.startMs),
      after: firstStartingAfter(w.endMs),
    }));
}

/* ── Bloques ───────────────────────────── */

const DEFAULT_MIN_BLOCK_MS = 60000;

/**
 * Divide el programa en bloques usando los cortes detectados (el corte se
 * ubica en su `atMs`). Los bloques más cortos que minBlockMs se fusionan con
 * el anterior para no generar ruido en la tabla.
 */
export function buildBlocks({
  segments = [],
  cuts = [],
  durationMs = 0,
  minBlockMs = DEFAULT_MIN_BLOCK_MS,
} = {}) {
  const cutAt = (c) => c.atMs ?? Math.round((c.startMs + c.endMs) / 2);
  const boundaries = [0, ...cuts.map(cutAt), durationMs].sort((a, b) => a - b);

  const raw = [];
  for (let i = 0; i < boundaries.length - 1; i++) {
    const startMs = boundaries[i];
    const endMs = boundaries[i + 1];
    if (endMs <= startMs) continue;
    const inside = segments.filter((s) => s.startMs >= startMs && s.startMs < endMs);
    const voicedMs = inside.reduce((acc, s) => acc + Math.max(0, s.endMs - s.startMs), 0);
    raw.push({
      startMs,
      endMs,
      voicedMs,
      speechRatio: endMs > startMs ? voicedMs / (endMs - startMs) : 0,
      avgProb: weightedProb(inside),
      firstWords: inside.length ? firstWords(inside[0].text) : "(sin voz detectada)",
      lastWords: inside.length ? firstWords(inside[inside.length - 1].text) : "",
      segments: inside.length,
    });
  }

  const merged = [];
  for (const block of raw) {
    const prev = merged[merged.length - 1];
    if (prev && block.endMs - block.startMs < minBlockMs) {
      prev.endMs = block.endMs;
      prev.voicedMs += block.voicedMs;
      prev.segments += block.segments;
      prev.lastWords = block.lastWords;
      prev.speechRatio = prev.endMs > prev.startMs ? prev.voicedMs / (prev.endMs - prev.startMs) : 0;
      prev.avgProb = mergeProb(prev, block);
      continue;
    }
    merged.push(block);
  }

  return merged.map((b, i) => ({ index: i + 1, ...b }));
}

/** Probabilidad media de los tokens, ponderada por duración. null si no hay. */
function weightedProb(segments) {
  const withProb = (segments ?? []).filter((s) => typeof s.prob === "number");
  if (withProb.length === 0) return null;
  const totalMs = withProb.reduce((acc, s) => acc + Math.max(1, s.endMs - s.startMs), 0);
  const weighted = withProb.reduce(
    (acc, s) => acc + s.prob * Math.max(1, s.endMs - s.startMs),
    0,
  );
  return totalMs > 0 ? weighted / totalMs : null;
}

/** Combina la confianza de dos bloques que se fusionan. */
function mergeProb(prev, next) {
  if (prev.avgProb == null) return next.avgProb ?? null;
  if (next.avgProb == null) return prev.avgProb;
  const a = prev.endMs - prev.startMs;
  const b = next.endMs - next.startMs;
  return (prev.avgProb * a + next.avgProb * b) / (a + b);
}

function firstWords(text, max = 70) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/* ── Render ────────────────────────────── */

/** Texto plano con timestamps, formato "[inicio --> fin]   texto". */
export function renderTranscriptTxt(segments) {
  return (segments ?? [])
    .map((s) => `[${formatSrt(s.startMs)} --> ${formatSrt(s.endMs)}]   ${String(s.text).trim()}`)
    .join("\n")
    .concat("\n");
}

const pad3 = (num) => String(num).padStart(3, "0");

/** Duración legible: 3769000 → "62m 49s" */
function humanDuration(ms) {
  const total = Math.max(0, Math.round((ms ?? 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}h ${pad2(m)}m ${pad2(s)}s` : `${m}m ${pad2(s)}s`;
}

/**
 * Documento .org con la estructura detectada del programa: bloques con
 * timestamps, puntos de corte candidatos, loops descartados y los ~trim-audio~
 * de trim-audio listos para pegar.
 */
export function renderCortesOrg({
  num,
  date,
  audioFile,
  durationMs = 0,
  blocks = [],
  cuts = [],
  loops = [],
  model = "",
} = {}) {
  const lines = [];
  lines.push(`#+TITLE: Cortes — episodio ${pad3(num)} — ${date}`);
  lines.push(`#+DATE: ${date}`);
  lines.push("");
  lines.push("* Audio");
  lines.push(`: ${audioFile} (${formatClock(durationMs)} — ${humanDuration(durationMs)})`);
  if (model) lines.push(`: Modelo de transcripción: ${model}`);
  lines.push("");
  lines.push("* Bloques detectados");
  lines.push("");
  lines.push("| # | Desde    | Hasta    | Duración | Conf | Primeras palabras |");
  lines.push("|---+----------+----------+----------+------+-------------------|");
  for (const b of blocks) {
    const conf = b.avgProb == null ? "—" : `${Math.round(b.avgProb * 100)}%`;
    lines.push(
      `| ${b.index} | ${formatClock(b.startMs)} | ${formatClock(b.endMs)} | ${formatClock(
        b.endMs - b.startMs,
      )} | ${conf} | ${b.firstWords} |`,
    );
  }
  lines.push("");
  lines.push("Conf = probabilidad media de los tokens. La lectura limpia da >90%;");
  lines.push("los bloques cantados o con voz sobre fondo bajan (indicador, no prueba).");
  lines.push("");
  lines.push("* Puntos de corte candidatos");
  lines.push("");
  lines.push("| # | Corte    | Ventana           | Tipo     | Silencio | Antes | Después |");
  lines.push("|---+----------+-------------------+----------+----------+-------+---------|");
  cuts.forEach((c, i) => {
    lines.push(
      `| ${i + 1} | ${formatClock(c.atMs ?? Math.round((c.startMs + c.endMs) / 2))} | ${formatClock(
        c.startMs,
      )}–${formatClock(
        c.endMs,
      )} | ${c.kind} | ${((c.silenceMs ?? 0) / 1000).toFixed(1)}s | ${firstWords(c.before, 30)} | ${firstWords(
        c.after,
        30,
      )} |`,
    );
  });
  if (cuts.length === 0) lines.push("| — | — | sin huecos largos detectados | — | — | — | — |");
  lines.push("");
  lines.push("* Cortes sugeridos (revisar y ajustar)");
  lines.push("");
  lines.push("Cada bloque queda como un `trim-audio` listo para pegar; el");
  lines.push("nombre es un marcador, cambialo por el del contenido real.");
  lines.push("");
  lines.push("#+begin_src bash");
  blocks.forEach((b, i) => {
    const name = `bloque-${String(i + 1).padStart(2, "0")}`;
    lines.push(
      `just trim-audio materiales/programas/${audioFile} ${formatClock(b.startMs)} ${formatClock(
        b.endMs,
      )} "${name}"`,
    );
  });
  lines.push("#+end_src");
  lines.push("");
  lines.push("* Loops descartados");
  lines.push("");
  if (loops.length === 0) {
    lines.push("Sin loops de alucinación detectados.");
  } else {
    lines.push("| # | Desde    | Hasta    | Motivo         | Repeticiones | Texto |");
    lines.push("|---+----------+----------+----------------+--------------+-------|");
    loops.forEach((l, i) => {
      lines.push(
        `| ${i + 1} | ${formatClock(l.startMs)} | ${formatClock(l.endMs)} | ${l.reason} | ${
          l.count
        } | ${firstWords(l.text, 40)} |`,
      );
    });
    lines.push("");
    lines.push("Los loops se descartan del texto pero NO del audio: la voz sobre");
    lines.push("música puede faltar en el transcript. Verificar antes de cortar.");
  }
  lines.push("");
  return lines.join("\n");
}
