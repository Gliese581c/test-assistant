'use strict';

const TAG_PATTERN = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function parseStableTag(tag) {
  if (typeof tag !== 'string') return null;
  const match = TAG_PATTERN.exec(tag);
  if (match === null) return null;
  const parts = match.slice(1).map(Number);
  if (!parts.every((part) => Number.isSafeInteger(part))) return null;
  return { major: parts[0], minor: parts[1], patch: parts[2], version: parts.join('.') };
}

function parseStableVersion(version) {
  if (typeof version !== 'string') return null;
  const match = VERSION_PATTERN.exec(version);
  if (match === null) return null;
  const parts = match.slice(1).map(Number);
  if (!parts.every((part) => Number.isSafeInteger(part))) return null;
  return { major: parts[0], minor: parts[1], patch: parts[2], version: parts.join('.') };
}

function compareParsed(left, right) {
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] > right[key]) return 1;
    if (left[key] < right[key]) return -1;
  }
  return 0;
}

function compareVersions(left, right) {
  const a = typeof left === 'string' ? parseStableVersion(left) : left;
  const b = typeof right === 'string' ? parseStableVersion(right) : right;
  if (a === null || b === null) throw new TypeError('compareVersions requires stable X.Y.Z versions');
  return compareParsed(a, b);
}

function isNewerVersion(remote, current) {
  const a = parseStableTag(remote);
  const b = parseStableVersion(current);
  if (a === null || b === null) return false;
  return compareParsed(a, b) > 0;
}

module.exports = { TAG_PATTERN, VERSION_PATTERN, parseStableTag, parseStableVersion, compareParsed, compareVersions, isNewerVersion };
