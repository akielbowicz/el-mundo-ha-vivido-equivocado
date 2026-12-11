import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { findOversized } from "./check-dist-size.mjs";

function tmpDist() {
  const dir = mkdtempSync(join(tmpdir(), "dist-size-"));
  writeFileSync(join(dir, "index.html"), "x".repeat(100));
  writeFileSync(join(dir, "core.js"), "y".repeat(200));
  return dir;
}

test("findOversized: dist chico pasa sin hallazgos", () => {
  const dir = tmpDist();
  try {
    assert.deepEqual(findOversized(dir, { maxFileBytes: 250, maxTotalBytes: 500 }), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("findOversized: archivo que excede maxFileBytes se reporta", () => {
  const dir = tmpDist();
  try {
    const out = findOversized(dir, { maxFileBytes: 150, maxTotalBytes: 10_000 });
    assert.equal(out.length, 1);
    assert.ok(out[0].file.endsWith("core.js"));
    assert.equal(out[0].kind, "file");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("findOversized: total que excede maxTotalBytes se reporta", () => {
  const dir = tmpDist();
  try {
    const out = findOversized(dir, { maxFileBytes: 1000, maxTotalBytes: 250 });
    assert.equal(out.length, 1);
    assert.equal(out[0].kind, "total");
    assert.equal(out[0].bytes, 300);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("findOversized: recorre subdirectorios", () => {
  const dir = tmpDist();
  try {
    mkdirSync(join(dir, "episodios"), { recursive: true });
    writeFileSync(join(dir, "episodios", "grande.mp3"), "z".repeat(500));
    const out = findOversized(dir, { maxFileBytes: 300, maxTotalBytes: 100_000 });
    assert.equal(out.length, 1);
    assert.ok(out[0].file.includes("grande.mp3"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("findOversized: dir inexistente → error claro", () => {
  assert.throws(() => findOversized("/no/existe/dist", {}), /no existe/);
});
