/**
 * Public surface of the trimmed browser-use kernel embedded in test-assistant.
 * Only launch/CDP/session, screenshots, accessibility snapshots and domain policy checks
 * are exported. High-level actions belong to REPL helpers, not this package.
 */
export { CdpConnection, type CdpEventHandler } from './cdp/connection.ts';
export {
  findChrome,
  findHeadlessShell,
  diagnoseChrome,
  type BrowserDiagnosis,
  launchBrowser,
  copyProfileForIsolation,
  type LaunchOptions,
  type LaunchedBrowser,
  type ChromiumSandboxMode,
} from './browser/launcher.ts';
export { TsBrowserSession, SharedBrowser, SharedBrowserUnavailableError, type SessionOptions, type SessionLocation } from './browser/session.ts';
export { getAxTree, summarizeAxTree, formatAxTree, type AxNode, type AxSummaryNode, type AxSummaryOptions } from './observe/ax.ts';
export {
  isUrlAllowed,
  assertUrlAllowed,
  matchUrlWithDomainPattern,
  type DomainPolicy,
  type DomainVerdictReason,
} from './policy/domain.ts';

/** Version of the embedded kernel API, not the upstream browser-use version. */
export const BROWSER_CORE_VERSION = '0.2.0' as const;
