/**
 * build-org-pages.mjs
 *
 * Reads .org files from materiales/ and programa/, converts them to HTML,
 * and writes pages to dist/ mirroring the source directory structure.
 *
 * Usage: node scripts/build-org-pages.mjs
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, dirname, basename } from "node:path";
import { orgToHtml } from "./org-to-html.mjs";
import { renderTemplate, isPublishableOrgPage } from "./lib/utils.mjs";

const SRC_DIRS = ["materiales", "programa", "paginas"];
const DIST_DIR = "dist";
const TEMPLATE = readFileSync("scripts/org-template.html", "utf-8");

function titleFromOrg(raw) {
  // Use first * heading as page title, fall back to filename
  const match = raw.match(/^\*+\s+(.+)$/m);
  if (match) return match[1];
  return null;
}

function titleFromFile(name) {
  return name
    .replace(/\.org$/, "")
    .replace(/[-_]/g, " ")
    .replace(/\b\w/g, c => c.toUpperCase());
}

function descriptionFromContent(html) {
  // Extract first non-empty text snippet for meta description
  const match = html.match(/<p>([^<]+)<\/p>/);
  if (match) return match[1].slice(0, 160);
  return "El mundo ha vivido equivocado";
}

/* ── Recursive file search ──────────────── */

async function findOrgFiles(dir) {
  const entries = [];
  if (!existsSync(dir)) return entries;

  const items = await readdir(dir, { withFileTypes: true });
  for (const item of items) {
    const fullPath = join(dir, item.name);
    if (item.isDirectory()) {
      entries.push(...await findOrgFiles(fullPath));
    } else if (item.isFile() && item.name.endsWith(".org")) {
      // Las notas internas (cortes del programa, caché oculta) no son páginas
      if (isPublishableOrgPage(fullPath)) entries.push(fullPath);
    }
  }
  return entries;
}

/* ── Main ───────────────────────────────── */

async function main() {
  const allFiles = [];

  for (const srcDir of SRC_DIRS) {
    const files = await findOrgFiles(srcDir);
    for (const file of files) {
      allFiles.push(file);
    }
  }

  if (allFiles.length === 0) {
    console.log("  No .org files found in materiales/ or programa/");
    return;
  }

  for (const file of allFiles) {
    const raw = readFileSync(file, "utf-8");
    const bodyHtml = orgToHtml(raw);

    // Determine output path relative to dist/
    // Non-index files (paginas/sobre.org) → dist/paginas/sobre/index.html
    // Index files (materiales/index.org) → dist/materiales/index.html
    const isIndex = basename(file) === "index.org";
    let relPath;
    if (isIndex) {
      relPath = file.replace(/\.org$/, ".html");
    } else {
      const dir = dirname(file);
      const slug = basename(file).replace(/\.org$/, "");
      relPath = join(dir, slug, "index.html");
    }
    const outPath = join(DIST_DIR, relPath);

    // Determine page title: first org heading, or filename fallback
    const name = basename(file);
    const title = titleFromOrg(raw) || titleFromFile(name);

    const desc = descriptionFromContent(bodyHtml);

    // Determine slug for OG URL (strip dist/ prefix and trailing /index.html)
    const urlSlug = "/" + relPath.replace(/\/index\.html$/, "/");
    const DEFAULT_OG_IMAGE = "https://equivocadxs.ar/images/og-default.svg";

    const pageHtml = renderTemplate(TEMPLATE, {
      title,
      description: desc,
      slug: urlSlug,
      og_image: DEFAULT_OG_IMAGE,
      content: bodyHtml,
    });

    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, pageHtml);

    console.log(`  ✓ ${relPath} — ${title}`);
  }

  console.log(`  ✓ ${allFiles.length} página(s) generada(s)`);

  /* ── Redirects for paginas/* to top-level paths ── */
  // Empty: sobre.org was removed, _contacto.org is local-only
  // No redirects needed.
}

main().catch(err => {
  console.error(`\n❌ ${err.message}`);
  process.exit(1);
});