#!/usr/bin/env node
/**
 * check-dist-size.mjs
 *
 * Guardia de tamaño del build (corre en CI tras "Verify artifacts").
 *
 * Por qué existe: el deploy de GH Pages falla con timeouts cuando el artifact
 * es grande (~958MB con los mp3 bundlados en dist/programa/ tiró el deploy
 * 2 veces el 2026-12-11 — bd dl7). Desde el fix 5dcbfd2 los audios se sirven
 * desde las URLs de release y dist/ queda en ~2MB. Este check hace que la
 * regresión ("alguien vuelve a copiar binaries a dist/") falle el build
 * temprano, con el contexto del porqué, en vez de explotar en el deploy.
 *
 * Uso:
 *   node scripts/check-dist-size.mjs [DIST_DIR]
 *   (default: dist — umbrales abajo, en BYTES)
 *
 * Salida: exit 0 si dist está dentro de umbrales; exit 1 listando los
 * hallazgos (archivos > maxFileBytes, o total > maxTotalBytes).
 */

import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/* ── Umbrales (bytes). Margen amplio: el dist real de CI es ~2MB; los assets
 * más pesados legítimos son EPUBs y PDFs de grillas (<5MB cada uno). ── */
export const MAX_FILE_BYTES = 25 * 1024 * 1024; // 25MB por archivo
export const MAX_TOTAL_BYTES = 300 * 1024 * 1024; // 300MB total

const MB = 1024 * 1024;
const fmt = (bytes) => `${(bytes / MB).toFixed(1)}MB`;

/** Recorre dir (recursive) → [{ file, bytes }] */
function walkFiles(dir, base = dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkFiles(full, base));
    else out.push({ file: relative(base, full), bytes: st.size });
  }
  return out;
}

/**
 * Pure: archivos que exceden maxFileBytes + el total si excede maxTotalBytes.
 * → [{ kind: "file"|"total", file?, bytes, limitBytes }]
 */
export function findOversized(dir, { maxFileBytes = MAX_FILE_BYTES, maxTotalBytes = MAX_TOTAL_BYTES } = {}) {
  let entries;
  try {
    entries = walkFiles(dir);
  } catch (err) {
    throw new Error(`dist "${dir}" no existe o no se puede leer (¿corriste just build?) — ${err.code ?? err.message}`);
  }

  const findings = [];
  for (const { file, bytes } of entries) {
    if (bytes > maxFileBytes) {
      findings.push({ kind: "file", file, bytes, limitBytes: maxFileBytes });
    }
  }
  const total = entries.reduce((sum, e) => sum + e.bytes, 0);
  if (total > maxTotalBytes) {
    findings.push({ kind: "total", bytes: total, limitBytes: maxTotalBytes });
  }
  return findings;
}

/* ── CLI ───────────────────────────────── */

function main() {
  const dir = process.argv[2] ?? "dist";
  const findings = findOversized(dir);

  if (findings.length === 0) {
    console.log(`  ✓ ${dir} dentro de umbrales (≤${fmt(MAX_FILE_BYTES)}/archivo, ≤${fmt(MAX_TOTAL_BYTES)}/total)`);
    return;
  }

  console.error(`  ✗ ${dir} excede los umbrales de tamaño (guardia anti-dl7):`);
  for (const f of findings) {
    if (f.kind === "file") {
      console.error(`    archivo ${fmt(f.bytes)} > ${fmt(f.limitBytes)}: ${f.file}`);
    } else {
      console.error(`    total ${fmt(f.bytes)} > ${fmt(f.limitBytes)}`);
    }
  }
  console.error(`  No bundlear binaries pesados en dist/ (los audios del programa se sirven`);
  console.error(`  desde las URLs de release — ver docs/workflow-programa.org §Deploy y bd dl7).`);
  process.exit(1);
}

// findOversized lo importan los tests; main solo corre como CLI.
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  main();
}
