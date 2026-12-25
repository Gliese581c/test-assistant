'use strict';

const path = require('node:path');
const { parseStableTag, parseStableVersion, compareParsed } = require('./semver.cjs');

const REPO_OWNER = 'Gliese581c';
const REPO_NAME = 'test-assistant';
const RELEASE_API_URL = 'https://api.github.com/repos/' + REPO_OWNER + '/' + REPO_NAME + '/releases/latest';
const CHECKSUM_ASSET_NAME = 'SHA256SUMS.txt';
const MAX_RELEASE_NOTES = 4000;
const MAX_CHECKSUM_BYTES = 64 * 1024;
const MAX_ASSET_BYTES = 1024 * 1024 * 1024;
const CHECKSUM_LINE = /^([0-9a-fA-F]{64}) [ *]([A-Za-z0-9._-]+)$/;

class ReleaseValidationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ReleaseValidationError';
    this.code = code;
  }
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function expectedAssetName(version) {
  if (parseStableVersion(version) === null) throw new ReleaseValidationError('INVALID_VERSION', 'Invalid release version');
  return 'TestAssistant-Setup-' + version + '.exe';
}

function assetDownloadUrl(assetId) {
  if (!Number.isSafeInteger(assetId) || assetId <= 0) throw new ReleaseValidationError('NO_COMPATIBLE_ASSET', 'Invalid asset id');
  return 'https://api.github.com/repos/' + REPO_OWNER + '/' + REPO_NAME + '/releases/assets/' + String(assetId);
}

function textField(value, maxLength) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\r\n?/g, '\n').trim();
  if (text === '') return null;
  return text.slice(0, maxLength);
}

function publishedField(value) {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) return null;
  return value;
}

function selectAsset(assets, name, { maxSize }) {
  const matches = assets.filter((asset) => isRecord(asset) && asset.name === name);
  if (matches.length !== 1) throw new ReleaseValidationError('NO_COMPATIBLE_ASSET', 'Expected exactly one release asset: ' + name);
  const asset = matches[0];
  if (!Number.isSafeInteger(asset.id) || asset.id <= 0) throw new ReleaseValidationError('NO_COMPATIBLE_ASSET', 'Release asset has no usable id');
  if (asset.state !== undefined && asset.state !== 'uploaded') throw new ReleaseValidationError('NO_COMPATIBLE_ASSET', 'Release asset is not uploaded');
  if (!Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > maxSize) throw new ReleaseValidationError('NO_COMPATIBLE_ASSET', 'Release asset size is out of bounds');
  return asset;
}

/** Validate a GitHub releases/latest payload and select the only acceptable x64 installer + checksum assets. */
function parseRelease(release, currentVersion, options = {}) {
  const maxAssetBytes = options.maxAssetBytes ?? MAX_ASSET_BYTES;
  const current = parseStableVersion(currentVersion);
  if (current === null) throw new ReleaseValidationError('INVALID_CURRENT_VERSION', 'Current application version is not stable X.Y.Z');
  if (!isRecord(release) || release.draft !== false || release.prerelease !== false) {
    throw new ReleaseValidationError('INVALID_RELEASE', 'Release must be a published stable release');
  }
  const remote = parseStableTag(release.tag_name);
  if (remote === null) throw new ReleaseValidationError('INVALID_RELEASE', 'Release tag must be vX.Y.Z');
  const title = textField(release.name, 200) ?? String(release.tag_name);
  const notes = textField(release.body, MAX_RELEASE_NOTES);
  const publishedAt = publishedField(release.published_at);
  if (compareParsed(remote, current) <= 0) {
    return { available: false, version: remote.version, tag: release.tag_name, title, notes, publishedAt };
  }
  if (!Array.isArray(release.assets)) throw new ReleaseValidationError('INVALID_RELEASE', 'Release assets must be an array');
  const assetName = expectedAssetName(remote.version);
  const installer = selectAsset(release.assets, assetName, { maxSize: maxAssetBytes });
  const checksum = selectAsset(release.assets, CHECKSUM_ASSET_NAME, { maxSize: MAX_CHECKSUM_BYTES });
  return {
    available: true,
    version: remote.version,
    tag: release.tag_name,
    title,
    notes,
    publishedAt,
    manifest: {
      version: remote.version,
      tag: release.tag_name,
      title,
      notes,
      publishedAt,
      assetName,
      size: installer.size,
      sha256: null,
      installerAssetId: installer.id,
      checksumAssetId: checksum.id,
      downloadUrl: assetDownloadUrl(installer.id),
      checksumUrl: assetDownloadUrl(checksum.id),
    },
  };
}

/** Parse GNU-style SHA256SUMS.txt strictly; comments are not accepted and the expected file must appear exactly once. */
function parseChecksums(text, expectedName) {
  if (typeof text !== 'string') throw new ReleaseValidationError('INVALID_CHECKSUM', 'Checksum file must be UTF-8 text');
  const source = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
  const found = new Map();
  for (const line of source.split(/\r?\n/)) {
    if (line === '') continue;
    const match = CHECKSUM_LINE.exec(line);
    if (match === null) throw new ReleaseValidationError('INVALID_CHECKSUM', 'Malformed checksum line');
    const digest = match[1].toLowerCase();
    const name = match[2];
    if (found.has(name)) throw new ReleaseValidationError('INVALID_CHECKSUM', 'Duplicate checksum entry');
    found.set(name, digest);
  }
  if (!found.has(expectedName)) throw new ReleaseValidationError('INVALID_CHECKSUM', 'Expected installer checksum is missing');
  return found.get(expectedName);
}

/** Build the only permitted download locations from already validated version/name values and prove they stay under userData/updates. */
function resolveAssetPaths(updatesRoot, version, assetName) {
  if (parseStableVersion(version) === null) throw new ReleaseValidationError('UNSAFE_PATH', 'Invalid version directory');
  const expectedName = expectedAssetName(version);
  const chosenName = assetName === undefined ? expectedName : assetName;
  if (chosenName !== expectedName) throw new ReleaseValidationError('UNSAFE_PATH', 'Unexpected installer filename');
  const root = path.resolve(updatesRoot);
  const dir = path.resolve(root, version);
  if (path.dirname(dir) !== root) throw new ReleaseValidationError('UNSAFE_PATH', 'Version directory escapes updates root');
  const finalPath = path.resolve(dir, expectedName);
  if (path.dirname(finalPath) !== dir || path.basename(finalPath) !== expectedName) throw new ReleaseValidationError('UNSAFE_PATH', 'Installer path escapes version directory');
  return { root, dir, finalPath, partialPath: finalPath + '.partial' };
}

module.exports = {
  REPO_OWNER, REPO_NAME, RELEASE_API_URL, CHECKSUM_ASSET_NAME, MAX_RELEASE_NOTES, MAX_CHECKSUM_BYTES, MAX_ASSET_BYTES,
  ReleaseValidationError, isRecord, expectedAssetName, assetDownloadUrl, parseRelease, parseChecksums, resolveAssetPaths,
};
