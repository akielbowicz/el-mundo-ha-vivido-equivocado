/**
 * build-programa.mjs
 *
 * Copia/descarga las grabaciones completas del programa a dist/programa/ y
 * convierte /programa/ en una página de redirect hacia /episodios/, donde
 * ahora vive el reproductor de cada episodio (ver change
 * merge-programa-into-episodes).
 *
 * Fuente de episodios (en orden de prioridad):
 *   1. Archivos locales en materiales/programas/ (dev): se copian a
 *      dist/programa/ para que /programa/<file> siga sirviendo.
 *   2. Releases de GitHub (CI): NO se descargan ni se bundlean — las páginas
 *      apuntan directo a la URL de descarga del release (entryFromRelease).
 *      Bundlear ~15 mp3 (~958MB) hacía fallar el deploy de Pages (bd dl7).
 *
 * A diferencia de build-episodes.mjs, acá un fallo del descubrimiento SÍ
 * rompe el build (exit 1): este script necesita los archivos reales.
 *
 * Usage: node scripts/build-programa.mjs
 */

import { mkdirSync, copyFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listProgramaAudio } from "./lib/programa-audio.mjs";

const OUT_DIR = "dist/programa";

/* ── Redirect page ── */

function buildRedirect() {
  const html = `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="0; url=/episodios/">
<title>Episodios — El mundo ha vivido equivocado</title>
<link rel="stylesheet" href="/style.css">
</head>
<body>
<a href="#main-content" class="skip-link">Saltar al contenido principal</a>
<main id="main-content" class="container">
<h1 class="site-title">Episodios</h1>
<p>Los programas completos ahora se escuchan en la página de cada episodio.</p>
<p><a href="/episodios/">Ir a Episodios →</a></p>
</main>
</body>
</html>`;

  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(join(OUT_DIR, "index.html"), html);
  console.log(`  ✓ Written: ${join(OUT_DIR, "index.html")} (redirect → /episodios/)`);
}

/* ── Main ──────────────────────────────── */

async function main() {
  // Descubrimiento estricto: sin archivos no hay nada que copiar/descargar
  const episodios = await listProgramaAudio({ graceful: false });

  if (episodios.length > 0) {
    if (episodios[0].source === "local") {
      mkdirSync(OUT_DIR, { recursive: true });
      for (const ep of episodios) {
        copyFileSync(ep.srcPath, join(OUT_DIR, ep.file));
      }
      console.log(`  ${episodios.length} audio(s) local(es) copiado(s) a dist/programa/.`);
    } else {
      // Release-source: las páginas ya apuntan al browser_download_url —
      // nada que copiar/descargar (artifact de Pages chico).
      console.log(
        `  ${episodios.length} audio(s) servidos desde releases (no se bundlean en dist/).`,
      );
    }
  } else {
    console.log("  No hay episodios publicados — solo redirect.");
  }

  buildRedirect();
}

main().catch((err) => {
  console.error("  ✗ Error:", err.message);
  process.exit(1);
});
