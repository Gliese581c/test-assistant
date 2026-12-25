/**
 * Domain policy matcher adapted from brower-use/src/config/domain-policy.ts and the
 * URL-matching helpers in shared/utils-upstream.ts. Only the security-critical matcher is kept.
 * Shared by explicit navigation assertions and CDP Fetch request interception in browser/session.ts.
 * Patterns match scheme and host; ports in a pattern are ignored (http://127.0.0.1:* covers all ports).
 */
export interface DomainPolicy {
  allowedDomains?: string[];
  prohibitedDomains?: string[];
}

export type DomainVerdictReason = 'new-tab' | 'no-policy' | 'allowed' | 'prohibited' | 'not-allowed' | 'invalid';

const NEW_TAB_URLS = new Set(['about:blank', 'chrome://new-tab-page/', 'chrome://new-tab-page', 'chrome://newtab/', 'chrome://newtab']);

function isNewTabPage(url: string): boolean {
  return NEW_TAB_URLS.has(url);
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp('^' + escaped + '$');
}

function fnmatch(value: string, pattern: string): boolean {
  return globToRegExp(pattern).test(value);
}

/** Match an absolute URL against a domain pattern; wildcard rules mirror browser-use. */
export function matchUrlWithDomainPattern(url: string, domainPattern: string): boolean {
  try {
    if (isNewTabPage(url)) return false;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    const scheme = parsed.protocol.replace(':', '').toLowerCase();
    const host = parsed.hostname.toLowerCase();
    if (scheme === '' || host === '') return false;
    const pattern = domainPattern.toLowerCase();
    let patternScheme = 'https';
    let patternDomain = pattern;
    if (pattern.includes('://')) {
      const [schemePart, ...rest] = pattern.split('://');
      patternScheme = schemePart ?? '';
      patternDomain = rest.join('://');
    }
    if (patternDomain.includes(':') && !patternDomain.startsWith(':')) patternDomain = patternDomain.split(':', 2)[0] ?? '';
    if (!fnmatch(scheme, patternScheme)) return false;
    if (patternDomain === '*' || host === patternDomain) return true;
    if (!patternDomain.includes('*')) return false;
    if ((patternDomain.match(/\*\./g)?.length ?? 0) > 1 || (patternDomain.match(/\.\*/g)?.length ?? 0) > 1) return false;
    if (patternDomain.endsWith('.*')) return false;
    const bare = patternDomain.replace(/\*\./g, '');
    if (bare.includes('*')) return false;
    if (patternDomain.startsWith('*.')) {
      const parent = patternDomain.slice(2);
      if (host === parent || fnmatch(host, parent)) return true;
    }
    return fnmatch(host, patternDomain);
  } catch {
    return false;
  }
}

export function isUrlAllowed(url: string, policy: DomainPolicy = {}): { allowed: boolean; reason: DomainVerdictReason } {
  const allowed = Array.isArray(policy.allowedDomains) ? policy.allowedDomains.filter(Boolean) : [];
  const prohibited = Array.isArray(policy.prohibitedDomains) ? policy.prohibitedDomains.filter(Boolean) : [];
  if (isNewTabPage(url)) return { allowed: true, reason: 'new-tab' };
  if (allowed.length === 0 && prohibited.length === 0) return { allowed: true, reason: 'no-policy' };
  try {
    new URL(url);
  } catch {
    return { allowed: false, reason: 'invalid' };
  }
  const allowedMatch = allowed.length > 0 && allowed.some((pattern) => matchUrlWithDomainPattern(url, pattern));
  if (allowed.length > 0 && !allowedMatch) return { allowed: false, reason: 'not-allowed' };
  if (allowedMatch) return { allowed: true, reason: 'allowed' };
  if (prohibited.some((pattern) => matchUrlWithDomainPattern(url, pattern))) return { allowed: false, reason: 'prohibited' };
  return { allowed: true, reason: 'no-policy' };
}

export function assertUrlAllowed(url: string, policy: DomainPolicy = {}): void {
  const verdict = isUrlAllowed(url, policy);
  if (verdict.allowed) return;
  const allowed = policy.allowedDomains?.length ? ' (allowed: ' + policy.allowedDomains.join(', ') + ')' : '';
  const prohibited = policy.prohibitedDomains?.length ? ' (prohibited: ' + policy.prohibitedDomains.join(', ') + ')' : '';
  throw new Error('domain ' + verdict.reason + ': ' + url + allowed + prohibited);
}
