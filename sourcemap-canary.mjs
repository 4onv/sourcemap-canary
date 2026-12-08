#!/usr/bin/env node

import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_CASES = 50;
const MAX_SEGMENTS = 400_000;
const base64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const lineBreak = /\r\n|[\n\r\u2028\u2029]/;

const demoBundle = 'console.log("ORDER_READY");\nconsole.log("ORDER_CANCELED");\n';
const demoMap = {
  version: 3, sources: ['src/orders.ts'], names: [],
  sourcesContent: ['// Synthetic source\nconsole.log("ORDER_READY");\nconsole.log("ORDER_CANCELED");\n'],
  mappings: 'AACA;AAAA',
};
const demoCases = [
  { name: 'order-ready', generated: 'ORDER_READY', source: 'src/orders.ts', original: 'ORDER_READY' },
  { name: 'order-canceled', generated: 'ORDER_CANCELED', source: 'src/orders.ts', original: 'ORDER_CANCELED' },
];

function readText(file) {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_BYTES) {
      throw new Error('Each input must be a regular file up to 8 MiB.');
    }
    const bytes = Buffer.allocUnsafe(Math.min(info.size + 1, MAX_BYTES + 1));
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length);
      if (count === 0) break;
      length += count;
    }
    if (length === bytes.length) throw new Error('An input grew during the read. Retry with a stable file.');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
  } finally {
    closeSync(fd);
  }
}

function readJson(file, label) {
  const text = readText(file).replace(/^\uFEFF/, '');
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(label + ' must be valid JSON.');
  }
}

function validateCases(cases) {
  if (!Array.isArray(cases) || cases.length < 1 || cases.length > MAX_CASES) {
    throw new Error('Canaries must be an array with 1–50 entries.');
  }
  const names = new Set();
  for (const [index, item] of cases.entries()) {
    const isValid = item && ['name', 'generated', 'source', 'original'].every(
      field => typeof item[field] === 'string' && item[field].trim() &&
        item[field].length <= 512 && !lineBreak.test(item[field]),
    );
    if (!isValid) {
      throw new Error('Canary ' + (index + 1) + ' needs name, generated, source and original strings (1–512 characters, single line).');
    }
    if (names.has(item.name)) throw new Error('Canary names must be unique.');
    names.add(item.name);
  }
}

function decodeSegment(segment) {
  const values = [];
  let value = 0;
  let multiplier = 1;
  for (const char of segment) {
    const digit = base64.indexOf(char);
    if (digit < 0 || multiplier > 2 ** 30) throw new Error('Invalid base64 VLQ in source map.');
    value += (digit & 31) * multiplier;
    if (value > 0xffffffff) throw new Error('Source map VLQ exceeds 32 bits.');
    if (digit & 32) {
      multiplier *= 32;
      continue;
    }
    const magnitude = Math.floor(value / 2);
    values.push(value % 2 ? (magnitude ? -magnitude : -0x80000000) : magnitude);
    if (values.length > 5) throw new Error('A source map segment has too many fields.');
    value = 0;
    multiplier = 1;
  }
  if (multiplier !== 1 || ![1, 4, 5].includes(values.length)) {
    throw new Error('Invalid source map segment; expected 1, 4, or 5 completed fields.');
  }
  return values;
}

function decodeMappings(mappings, sources, names) {
  const lines = new Map();
  let source = 0;
  let originalLine = 0;
  let originalColumn = 0;
  let name = 0;
  let count = 0;
  for (const [line, segments] of mappings.split(';').entries()) {
    if (!segments) continue;
    const row = [];
    let column = 0;
    for (const segment of segments.split(',')) {
      if (++count > MAX_SEGMENTS) throw new Error('Source map exceeds 400,000 segments.');
      const [columnDelta, sourceDelta, lineDelta, originalColumnDelta, nameDelta] = decodeSegment(segment);
      if (columnDelta < 0) throw new Error('Source map generated columns must be ordered.');
      column += columnDelta;
      let original = null;
      if (sourceDelta !== undefined) {
        source += sourceDelta;
        originalLine += lineDelta;
        originalColumn += originalColumnDelta;
        if (source < 0 || source >= sources.length || originalLine < 0 || originalColumn < 0) {
          throw new Error('Source map points outside its source table or uses negative coordinates.');
        }
        if (nameDelta !== undefined) {
          name += nameDelta;
          if (name < 0 || name >= names.length) throw new Error('Source map points outside its name table.');
        }
        original = { source: sources[source], line: originalLine + 1, column: originalColumn + 1 };
      }
      row.push({ column: column + 1, original });
    }
    lines.set(line + 1, row);
  }
  return lines;
}

function readMap(payload) {
  if (!payload || payload.version !== 3 || 'sections' in payload ||
      typeof payload.mappings !== 'string' || !Array.isArray(payload.sources) ||
      !payload.sources.every(source => typeof source === 'string') ||
      !Array.isArray(payload.names) || !payload.names.every(name => typeof name === 'string')) {
    throw new Error('Expected a flat version 3 source map with sources, names, and mappings.');
  }
  const { sources, sourcesContent, mappings, names } = payload;
  if (sourcesContent !== undefined && (!Array.isArray(sourcesContent) ||
      sourcesContent.length !== sources.length ||
      !sourcesContent.every(text => text === null || typeof text === 'string'))) {
    throw new Error('sourcesContent must match the sources array in length and contain strings or null.');
  }
  return decodeMappings(mappings, sources, names);
}

function locate(text, anchor) {
  const index = text.indexOf(anchor);
  if (index < 0) return { status: 'missing' };
  if (text.indexOf(anchor, index + 1) >= 0) return { status: 'ambiguous' };
  const prefix = text.slice(0, index).split(lineBreak);
  return { status: 'found', line: prefix.length, column: prefix.at(-1).length + 1 };
}

function checkOne({ name, generated, source, original }, bundle, map, lines, sourceIndex) {
  const position = locate(bundle, generated);
  if (position.status !== 'found') return { name, status: 'generated-' + position.status };
  const generatedPosition = { line: position.line, column: position.column };
  const sourceRows = sourceIndex.get(source) ?? [];
  if (!sourceRows.length) return { name, status: 'source-missing', generated: generatedPosition, source };
  if (sourceRows.length > 1) return { name, status: 'source-ambiguous', generated: generatedPosition, source };
  const content = map.sourcesContent?.[sourceRows[0]];
  if (content == null) return { name, status: 'source-content-missing', generated: generatedPosition, source };

  const originalPosition = locate(content, original);
  if (originalPosition.status !== 'found') {
    return { name, status: 'original-' + originalPosition.status, generated: generatedPosition, source };
  }

  const expected = { source, line: originalPosition.line };
  const entry = lines.get(position.line)?.findLast(segment => segment.column <= position.column);
  const actual = entry?.original ?? null;
  const matches = actual?.source === source && actual.line === expected.line;
  return {
    name, status: matches ? 'pass' : actual ? 'wrong-location' : 'unmapped',
    generated: generatedPosition, expected, actual,
  };
}

function audit(bundle, map, cases, synthetic) {
  validateCases(cases);
  const lines = readMap(map);
  const sourceIndex = new Map();
  for (const [index, source] of map.sources.entries()) {
    const rows = sourceIndex.get(source) ?? [];
    rows.push(index);
    sourceIndex.set(source, rows);
  }
  const checks = cases.map(item => checkOne(item, bundle, map, lines, sourceIndex));
  const failed = checks.filter(check => check.status !== 'pass').length;
  return { synthetic, passed: checks.length - failed, failed, checks };
}

const usage = 'Usage: node sourcemap-canary.mjs check BUNDLE MAP CANARIES [--json]\n' +
  '       node sourcemap-canary.mjs demo [--json]';

function print(report) {
  if (report.synthetic) console.log('Synthetic demo');
  for (const check of report.checks) {
    const location = ({ source, line }) => JSON.stringify(source) + ':' + line;
    const details = check.expected ?
      ' expected ' + location(check.expected) + ', got ' + (check.actual ? location(check.actual) : 'no mapping') :
      check.source ? ' ' + JSON.stringify(check.source) : '';
    console.log(JSON.stringify(check.name) + ' ' + check.status + details);
  }
  console.log(report.passed + ' passed, ' + report.failed + ' failed');
}

function run(args) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log(usage);
    return 0;
  }
  const json = args.at(-1) === '--json';
  if (json) args.pop();
  const isDemo = args.length === 1 && args[0] === 'demo';
  if (!isDemo && (args.length !== 4 || args[0] !== 'check')) {
    console.error(usage);
    return 2;
  }
  const report = isDemo ? audit(demoBundle, demoMap, demoCases, true) :
    audit(readText(args[1]), readJson(args[2], 'Source map'), readJson(args[3], 'Canaries'), false);
  if (json) console.log(JSON.stringify(report, null, 2));
  else print(report);
  return !isDemo && report.failed ? 1 : 0;
}

try {
  process.exitCode = run(process.argv.slice(2));
} catch (error) {
  console.error('sourcemap-canary: ' + error.message.replace(/[\x00-\x1F\x7F-\x9F]/g, ' '));
  process.exitCode = 2;
}
