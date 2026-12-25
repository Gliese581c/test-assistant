import test from 'node:test';
import assert from 'node:assert/strict';
import { assertUrlAllowed, isUrlAllowed, matchUrlWithDomainPattern } from '../src/index.ts';

test('domain policy allows new tabs and unrestricted URLs when no policy is set', () => {
  assert.deepEqual(isUrlAllowed('about:blank'), { allowed: true, reason: 'new-tab' });
  assert.deepEqual(isUrlAllowed('https://anything.test/path'), { allowed: true, reason: 'no-policy' });
});

test('domain policy matches exact, wildcard subdomain, parent and localhost-with-port allow rules', () => {
  const policy = { allowedDomains: ['https://*.example.com', 'http://127.0.0.1:*'] };
  assert.deepEqual(isUrlAllowed('https://app.example.com/path', policy), { allowed: true, reason: 'allowed' });
  assert.deepEqual(isUrlAllowed('https://example.com/', policy), { allowed: true, reason: 'allowed' });
  assert.deepEqual(isUrlAllowed('http://127.0.0.1:5599/x', policy), { allowed: true, reason: 'allowed' });
  assert.deepEqual(isUrlAllowed('http://app.example.com/', policy), { allowed: false, reason: 'not-allowed' });
  assert.deepEqual(isUrlAllowed('https://example.com.evil.test/', policy), { allowed: false, reason: 'not-allowed' });
  assert.deepEqual(isUrlAllowed('https://evil.test/', policy), { allowed: false, reason: 'not-allowed' });
});

test('domain policy rejects malformed wildcards, bad URLs and prohibited domains', () => {
  assert.equal(matchUrlWithDomainPattern('https://a.b.example.com/', '*.*.example.com'), false);
  assert.equal(matchUrlWithDomainPattern('https://example.com/', 'example.*'), false);
  assert.equal(matchUrlWithDomainPattern('https://example.com/', 'https://example.com:8443'), true);
  assert.equal(matchUrlWithDomainPattern('not a url', '*'), false);
  assert.deepEqual(isUrlAllowed('not a url', { allowedDomains: ['example.com'] }), { allowed: false, reason: 'invalid' });
  assert.deepEqual(isUrlAllowed('https://ads.example.com/x', { prohibitedDomains: ['*.example.com'] }), { allowed: false, reason: 'prohibited' });
  assert.throws(() => assertUrlAllowed('https://evil.test/', { allowedDomains: ['https://*.example.com'] }), /domain not-allowed: https:\/\/evil\.test\//);
  assert.doesNotThrow(() => assertUrlAllowed('https://app.example.com/', { allowedDomains: ['https://*.example.com'] }));
});
