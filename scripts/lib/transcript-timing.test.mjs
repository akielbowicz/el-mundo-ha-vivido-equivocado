/**
 * transcript-timing.test.mjs
 *
 * Tests de la lógica pura de transcripción del programa: timestamps, limpieza
 * de loops de alucinación de whisper, costura de chunks, detección de silencios
 * y armado de la tabla de bloques / puntos de corte.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseTs,
  formatClock,
  formatSrt,
  normalizeText,
  cleanSegments,
  mergeChunks,
  parseSilences,
  findCuts,
  buildBlocks,
  renderTranscriptTxt,
  renderCortesOrg,
} from "./transcript-timing.mjs";

/* ── timestamps ────────────────────────── */

test("parseTs acepta HH:MM:SS,mmm y HH:MM:SS.mmm", () => {
  assert.equal(parseTs("00:00:18,820"), 18820);
  assert.equal(parseTs("00:00:18.820"), 18820);
  assert.equal(parseTs("01:02:03,500"), 3723500);
  assert.equal(parseTs("1:02:03,000"), 3723000);
});

test("parseTs devuelve null para entradas inválidas", () => {
  assert.equal(parseTs("hola"), null);
  assert.equal(parseTs(""), null);
  assert.equal(parseTs(null), null);
  assert.equal(parseTs("00:18"), null);
});

test("formatClock y formatSrt redondean sin desbordar a 60s", () => {
  assert.equal(formatClock(18820), "00:00:18");
  assert.equal(formatClock(3723500), "01:02:03");
  assert.equal(formatClock(59999), "00:00:59");
  assert.equal(formatClock(0), "00:00:00");
  assert.equal(formatSrt(18820), "00:00:18,820");
  assert.equal(formatSrt(0), "00:00:00,000");
});

/* ── normalización / loops ─────────────── */

test("normalizeText saca acentos, puntuación y espacios de más", () => {
  assert.equal(normalizeText("  ¡Suscríbete al canal!  "), "suscribete al canal");
  assert.equal(normalizeText("¿Vamos,  con una\ncanción?"), "vamos con una cancion");
  assert.equal(normalizeText(""), "");
});

test("cleanSegments elimina frases conocidas de alucinación", () => {
  const segs = [
    { startMs: 0, endMs: 1000, text: " Hola, buenas tardes." },
    { startMs: 1000, endMs: 3000, text: " ¡Suscríbete al canal!" },
    { startMs: 3000, endMs: 4000, text: " Seguimos con el programa." },
  ];
  const { segments, loops } = cleanSegments(segs);
  assert.deepEqual(
    segments.map((s) => s.text.trim()),
    ["Hola, buenas tardes.", "Seguimos con el programa."],
  );
  assert.equal(loops.length, 1);
  assert.equal(loops[0].reason, "frase-conocida");
  assert.equal(loops[0].startMs, 1000);
});

test("cleanSegments colapsa repeticiones consecutivas (loop de música)", () => {
  const rep = (i) => ({ startMs: i * 1000, endMs: i * 1000 + 900, text: " Vamos con una canción." });
  const segs = [
    { startMs: 0, endMs: 900, text: " Ahora sí, un cuento." },
    ...Array.from({ length: 6 }, (_, i) => rep(i + 1)),
    { startMs: 8000, endMs: 9000, text: " Fin de la canción." },
  ];
  const { segments, loops } = cleanSegments(segs, { minRepeat: 3 });
  assert.equal(segments.length, 2);
  assert.equal(loops.length, 1);
  assert.equal(loops[0].reason, "repetido");
  assert.equal(loops[0].count, 6);
  assert.equal(loops[0].startMs, 1000);
  assert.equal(loops[0].endMs, 6900);
});

test("cleanSegments respeta minRepeat (2 repeticiones no son loop)", () => {
  const segs = [
    { startMs: 0, endMs: 900, text: " Una frase cualquiera." },
    { startMs: 1000, endMs: 1900, text: " Una frase cualquiera." },
    { startMs: 2000, endMs: 2900, text: " Otra cosa distinta." },
  ];
  const { segments, loops } = cleanSegments(segs, { minRepeat: 3 });
  assert.equal(segments.length, 3);
  assert.equal(loops.length, 0);
});

test("cleanSegments descarta segmentos vacíos", () => {
  const segs = [
    { startMs: 0, endMs: 900, text: "   " },
    { startMs: 1000, endMs: 1900, text: " Texto real." },
  ];
  assert.equal(cleanSegments(segs).segments.length, 1);
});

/* ── costura de chunks ─────────────────── */

test("mergeChunks aplica offsets, ordena y deduplica bordes", () => {
  const chunks = [
    {
      offsetMs: 0,
      segments: [
        { startMs: 0, endMs: 5000, text: " Primera parte." },
        { startMs: 5000, endMs: 10000, text: " Segunda parte." },
      ],
    },
    {
      offsetMs: 600000,
      segments: [
        { startMs: 0, endMs: 4000, text: " Segunda parte." }, // borde repetido
        { startMs: 4000, endMs: 9000, text: " Tercera parte." },
      ],
    },
  ];
  const merged = mergeChunks(chunks);
  assert.deepEqual(
    merged.map((s) => s.text.trim()),
    ["Primera parte.", "Segunda parte.", "Tercera parte."],
  );
  assert.equal(merged[2].startMs, 604000);
});

test("mergeChunks conserva la confianza de cada segmento", () => {
  const merged = mergeChunks([
    { offsetMs: 0, segments: [{ startMs: 0, endMs: 1000, text: " Hola.", prob: 0.9 }] },
    { offsetMs: 5000, segments: [{ startMs: 0, endMs: 1000, text: " Chau.", prob: 0.4 }] },
  ]);
  assert.deepEqual(
    merged.map((s) => s.prob),
    [0.9, 0.4],
  );
});

test("mergeChunks tolera chunks vacíos o sin segments", () => {
  assert.deepEqual(mergeChunks([]), []);
  assert.deepEqual(mergeChunks([{ offsetMs: 0, segments: [] }]), []);
});

/* ── silencios de ffmpeg ───────────────── */

test("parseSilences lee silence_start/end de ffmpeg", () => {
  const log = `
[silencedetect @ 0x55] silence_start: 12.345
[silencedetect @ 0x55] silence_end: 15.678 | silence_duration: 3.333
[silencedetect @ 0x55] silence_start: 3600.5
[silencedetect @ 0x55] silence_end: 3604.25 | silence_duration: 3.75
`;
  const out = parseSilences(log);
  assert.deepEqual(out, [
    { startMs: 12345, endMs: 15678, durationMs: 3333 },
    { startMs: 3600500, endMs: 3604250, durationMs: 3750 },
  ]);
});

test("parseSilences cierra un silencio sin silence_end al final del audio", () => {
  const log = "[silencedetect @ 0x55] silence_start: 100.0\n";
  const out = parseSilences(log, { durationMs: 105000 });
  assert.equal(out.length, 1);
  assert.equal(out[0].startMs, 100000);
  assert.equal(out[0].endMs, 105000);
});

test("parseSilences devuelve [] sin silencios", () => {
  assert.deepEqual(parseSilences(""), []);
  assert.deepEqual(parseSilences("size=N/A time=00:00:03.00"), []);
});

/* ── puntos de corte ───────────────────── */

const seg = (startMs, endMs, text) => ({ startMs, endMs, text });

test("findCuts reporta los silencios largos como ventana de corte", () => {
  const segments = [
    seg(0, 2000, " Intro."),
    seg(2000, 1400000, " Lectura larga."),
    seg(1500000, 3200000, " Segunda lectura."),
  ];
  // Dos silencios pegados → una sola ventana
  const silences = [
    { startMs: 1400500, endMs: 1410000, durationMs: 9500 },
    { startMs: 1410000, endMs: 1500000, durationMs: 90000 },
  ];
  const cuts = findCuts({ segments, silences, durationMs: 3400000 });
  assert.equal(cuts.length, 1);
  assert.equal(cuts[0].kind, "silencio");
  assert.equal(cuts[0].startMs, 1400500);
  assert.equal(cuts[0].endMs, 1500000);
  assert.equal(cuts[0].atMs, 1450250); // centro del silencio
  assert.equal(cuts[0].silenceMs, 99500); // 9.5s + 90s
  assert.equal(cuts[0].before.trim(), "Lectura larga.");
  assert.equal(cuts[0].after.trim(), "Segunda lectura.");
});

test("findCuts usa el silencio aunque whisper no deje hueco entre segmentos", () => {
  // Este whisper.cpp tilea los segmentos (0–240s sin cortes internos):
  // el único indicio de frontera es el silencio medido sobre el audio.
  const segments = [seg(0, 240000, " Segmento único.")];
  const silences = [{ startMs: 120000, endMs: 132000, durationMs: 12000 }];
  const cuts = findCuts({ segments, silences, durationMs: 240000 });
  assert.equal(cuts.length, 1);
  assert.equal(cuts[0].kind, "silencio");
  assert.equal(cuts[0].startMs, 120000);
  assert.equal(cuts[0].endMs, 132000);
  assert.equal(cuts[0].atMs, 126000);
});

test("findCuts descarta huecos cortos y silencios de menos de minSilenceMs", () => {
  const segments = [
    seg(0, 1000, " A."),
    seg(20000, 21000, " B."), // hueco de 19s → por debajo de minGapMs
  ];
  const silences = [{ startMs: 1000, endMs: 3000, durationMs: 2000 }];
  assert.deepEqual(findCuts({ segments, silences, durationMs: 40000 }), []);
});

test("findCuts usa el hueco de voz cuando no hay silencio medido", () => {
  const segments = [seg(0, 1000, " A."), seg(200000, 201000, " B.")];
  const cuts = findCuts({ segments, silences: [], durationMs: 210000 });
  assert.equal(cuts.length, 1);
  assert.equal(cuts[0].kind, "sin-voz");
  assert.equal(cuts[0].startMs, 1000);
  assert.equal(cuts[0].endMs, 200000);
});

test("findCuts no duplica un hueco de voz ya cubierto por un silencio", () => {
  const segments = [seg(0, 1000, " A."), seg(200000, 201000, " B.")];
  const silences = [{ startMs: 1000, endMs: 200000, durationMs: 199000 }];
  const cuts = findCuts({ segments, silences, durationMs: 210000 });
  assert.equal(cuts.length, 1);
  assert.equal(cuts[0].kind, "silencio");
});

test("findCuts no genera cortes en los extremos del audio", () => {
  const segments = [seg(30000, 31000, " A.")];
  const cuts = findCuts({ segments, silences: [], durationMs: 210000 });
  assert.deepEqual(cuts, []); // solo el hueco del arranque y el del cierre → no sirven de corte
});

/* ── bloques ───────────────────────────── */

test("buildBlocks arma bloques entre puntos de corte", () => {
  const segments = [
    seg(0, 10000, " Intro con Mica."),
    seg(10000, 600000, " Primera lectura."),
    seg(700000, 1200000, " Segunda lectura."),
  ];
  const cuts = [{ startMs: 600000, endMs: 700000, kind: "silencio", before: "", after: "" }];
  const blocks = buildBlocks({ segments, cuts, durationMs: 1200000 });
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].startMs, 0);
  assert.equal(blocks[0].endMs, 650000);
  assert.equal(blocks[0].firstWords, "Intro con Mica.");
  assert.equal(blocks[1].startMs, 650000);
  assert.equal(blocks[1].endMs, 1200000);
  assert.equal(blocks[1].firstWords, "Segunda lectura.");
});

test("buildBlocks fusiona bloques más cortos que minBlockMs", () => {
  const segments = [seg(0, 5000, " A."), seg(100000, 110000, " B."), seg(200000, 210000, " C.")];
  const cuts = [
    { startMs: 60000, endMs: 100000, kind: "silencio", before: "", after: "" },
    { startMs: 150000, endMs: 200000, kind: "silencio", before: "", after: "" },
  ];
  const blocks = buildBlocks({ segments, cuts, durationMs: 210000, minBlockMs: 60000 });
  // 0–80s y 80–175s se mantienen; el de 35s se fusiona con el anterior
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].startMs, 0);
  assert.equal(blocks[0].endMs, 80000);
  assert.equal(blocks[1].startMs, 80000);
  assert.equal(blocks[1].endMs, 210000);
});

test("buildBlocks promedia la confianza de los segmentos", () => {
  const segments = [
    { startMs: 0, endMs: 10000, text: " Hola.", prob: 0.95 },
    { startMs: 10000, endMs: 30000, text: " Letra cantada.", prob: 0.55 },
  ];
  const blocks = buildBlocks({ segments, cuts: [], durationMs: 30000 });
  assert.equal(blocks.length, 1);
  assert.ok(Math.abs(blocks[0].avgProb - 0.6833) < 0.01);
});

test("buildBlocks tolera segmentos sin confianza (json viejo)", () => {
  const blocks = buildBlocks({ segments: [seg(0, 10000, " A.")], cuts: [], durationMs: 10000 });
  assert.equal(blocks[0].avgProb, null);
});

/* ── render ────────────────────────────── */

test("renderTranscriptTxt usa formato srt-style por línea", () => {
  const txt = renderTranscriptTxt([
    seg(0, 18820, " El mundo ha vivido."),
    seg(20220, 28020, " Buenas tardes."),
  ]);
  const lines = txt.trimEnd().split("\n");
  assert.equal(lines.length, 2);
  assert.equal(lines[0], "[00:00:00,000 --> 00:00:18,820]   El mundo ha vivido.");
  assert.equal(lines[1], "[00:00:20,220 --> 00:00:28,020]   Buenas tardes.");
});

test("renderCortesOrg incluye encabezado, bloques y trim-audio", () => {
  const segments = [
    seg(0, 10000, " Intro con Mica."),
    seg(700000, 1200000, " Segunda lectura."),
  ];
  const cuts = [{ startMs: 600000, endMs: 700000, kind: "silencio", before: "", after: "" }];
  const blocks = buildBlocks({ segments, cuts, durationMs: 1200000 });
  const org = renderCortesOrg({
    num: 14,
    date: "2026-12-03",
    audioFile: "014-20261203-dur1200.mp3",
    durationMs: 1200000,
    blocks,
    cuts,
    loops: [{ startMs: 300000, endMs: 320000, reason: "frase-conocida", count: 1 }],
    model: "ggml-large-v3-turbo",
  });
  assert.match(org, /#\+TITLE: Cortes — episodio 014/);
  assert.match(org, /014-20261203-dur1200\.mp3/);
  assert.match(org, /00:10:50/); // corte en el cuerpo de la tabla
  assert.match(org, /00:20:00/); // duración total
  assert.match(org, /Conf/); // columna de confianza (detecta música)
  assert.match(org, /\| 1 \|/); // fila de tabla de bloques
  assert.match(org, /just trim-audio/);
  assert.match(org, /frase-conocida/);
  assert.match(org, /Intro con Mica\./);
});
