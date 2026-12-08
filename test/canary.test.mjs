import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../sourcemap-canary.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

const map = {
  version: 3, sourceRoot: '../', sources: ['src/app.ts'], names: [],
  sourcesContent: ['// hello\n\nexport const message = "ORDER_READY";\n'], mappings: 'AAEA',
};
const bundle = 'const m = "ORDER_READY";\n';
const canary = { name: 'ready', generated: 'ORDER_READY', source: 'src/app.ts', original: 'ORDER_READY' };

function check({ generated = bundle, sourceMap = map, cases = [canary] } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'sourcemap-canary-'));
  try {
    const files = ['bundle file.js', 'bundle.js.map', 'canaries.json'].map(file => join(directory, file));
    writeFileSync(files[0], generated);
    writeFileSync(files[1], JSON.stringify(sourceMap));
    writeFileSync(files[2], JSON.stringify(cases));
    return run('check', ...files, '--json');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function first(result, code) {
  assert.equal(result.status, code, result.stderr);
  return JSON.parse(result.stdout).checks[0];
}

test('checks independently located source and bundle anchors', () => {
  const result = first(check(), 0);
  assert.deepEqual(result, {
    name: 'ready', status: 'pass', generated: { line: 1, column: 12 },
    expected: { source: 'src/app.ts', line: 3 },
    actual: { source: 'src/app.ts', line: 3, column: 1 },
  });
});

test('rejects a stale original line and another mapped source', () => {
  const stale = first(check({ sourceMap: { ...map, mappings: 'AACA' } }), 1);
  assert.equal(stale.status, 'wrong-location');
  assert.equal(stale.actual.line, 2);
  const anotherFile = {
    ...map, sources: ['src/app.ts', 'src/other.ts'],
    sourcesContent: [...map.sourcesContent, '// second file'], mappings: 'ACEA',
  };
  const wrongFile = first(check({ sourceMap: anotherFile }), 1);
  assert.equal(wrongFile.status, 'wrong-location');
  assert.equal(wrongFile.actual.source, 'src/other.ts');
});

test('marks a generated-only segment and a later empty line as unmapped', () => {
  assert.equal(first(check({ sourceMap: { ...map, mappings: 'AAEA,G' } }), 1).status, 'unmapped');
  assert.equal(first(check({ generated: '// earlier line\n' + bundle }), 1).status, 'unmapped');
  assert.equal(first(check({ sourceMap: { ...map, mappings: 'yBAEA' } }), 1).status, 'unmapped');
});

test('uses UTF-16 columns and reads CRLF lines', () => {
  const generated = '// emoji on the next line\r\n😀ORDER_READY';
  const sourceMap = { ...map, mappings: ';AAAA,EAEA' };
  const result = first(check({ generated, sourceMap }), 0);
  assert.deepEqual(result.generated, { line: 2, column: 3 });
  assert.equal(result.actual.line, 3);
  const bom = first(check({ generated: '\uFEFF' + bundle }), 0);
  assert.equal(bom.generated.column, 13);
});

test('handles signed source and line deltas across rows and named segments', () => {
  const sourceMap = {
    ...map, names: ['message'], sources: ['src/app.ts', 'b.ts'],
    sourcesContent: [map.sourcesContent[0], 'unused\nunused\nunused\nunused'],
    mappings: 'ACGA;ADDAA',
  };
  const result = first(check({ generated: '// unrelated row\n' + bundle, sourceMap }), 0);
  assert.equal(result.actual.line, 3);
});

test('reports ambiguous and missing anchors without silently choosing one', () => {
  assert.equal(first(check({ generated: 'missing' }), 1).status, 'generated-missing');
  assert.equal(first(check({ generated: bundle + bundle }), 1).status, 'generated-ambiguous');
  const cases = [{ ...canary, original: 'NOT_PRESENT' }];
  assert.equal(first(check({ cases }), 1).status, 'original-missing');
  assert.equal(first(check({ sourceMap: { ...map, sourcesContent: [bundle + bundle] } }), 1).status, 'original-ambiguous');
});

test('distinguishes missing source content from missing or duplicate source entries', () => {
  assert.equal(first(check({ sourceMap: { ...map, sourcesContent: [null] } }), 1).status, 'source-content-missing');
  assert.equal(first(check({ cases: [{ ...canary, source: 'other.ts' }] }), 1).status, 'source-missing');
  assert.equal(first(check({
    sourceMap: { ...map, sources: ['src/app.ts', 'src/app.ts'], sourcesContent: [null, null] },
  }), 1).status, 'source-ambiguous');
});

test('validates manifests, map shape, and file bounds', () => {
  assert.equal(check({ cases: [] }).status, 2);
  assert.equal(check({ cases: [canary, canary] }).status, 2);
  assert.equal(check({ cases: [{ ...canary, generated: '\n' }] }).status, 2);
  assert.equal(check({ sourceMap: { ...map, sections: [] } }).status, 2);
  assert.equal(check({ sourceMap: { ...map, sourcesContent: [] } }).status, 2);
  assert.equal(check({ sourceMap: { ...map, mappings: 'AAEA,?' } }).status, 2);
  assert.equal(check({ sourceMap: { ...map, mappings: 'AAE' } }).status, 2);
  assert.equal(check({ sourceMap: { ...map, mappings: 'ACAA' } }).status, 2);
  assert.equal(check({ generated: Buffer.alloc(8 * 1024 * 1024 + 1) }).status, 2);
  assert.equal(check({ generated: Buffer.from([0xff]) }).status, 2);
  assert.equal(run('check').status, 2);
});

test('demo succeeds while displaying one synthetic pass and one stale mapping', () => {
  const result = run('demo', '--json');
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.synthetic, true);
  assert.equal(report.passed, 1);
  assert.equal(report.failed, 1);
  assert.deepEqual(report.checks.map(check => check.status), ['pass', 'wrong-location']);
  assert.match(run('demo').stdout, /^Synthetic demo/);
});
