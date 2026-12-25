/** Reproducible per-session dwell sampling. */

export const MAX_DWELL_MS = 3_600_000;

export type UniformDwellPolicy = { type: 'uniform'; minMs: number; maxMs: number };
export type LognormalDwellPolicy = { type: 'lognormal'; medianMs: number; sigma: number; minMs: number; maxMs: number };
export type DwellPolicy = UniformDwellPolicy | LognormalDwellPolicy;

export interface DwellSample {
  ms: number;
  seed: number;
  sampleIndex: number;
  distribution: DwellPolicy['type'];
}

function integer(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(field + ' must be an integer between ' + String(min) + ' and ' + String(max));
  }
  return value;
}

/** Validate the wire-level dwell policy; undefined/null means disabled. */
export function parseDwellPolicy(value: unknown): DwellPolicy | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new RangeError('dwell must be an object');
  const raw = value as Record<string, unknown>;
  const type = raw['type'];
  if (type === 'uniform') {
    const minMs = integer(raw['minMs'], 'dwell.minMs', 0, MAX_DWELL_MS);
    const maxMs = integer(raw['maxMs'], 'dwell.maxMs', minMs, MAX_DWELL_MS);
    return { type, minMs, maxMs };
  }
  if (type === 'lognormal') {
    const medianMs = integer(raw['medianMs'], 'dwell.medianMs', 1, MAX_DWELL_MS);
    const minMs = raw['minMs'] === undefined ? 0 : integer(raw['minMs'], 'dwell.minMs', 0, MAX_DWELL_MS);
    const maxMs = raw['maxMs'] === undefined ? MAX_DWELL_MS : integer(raw['maxMs'], 'dwell.maxMs', medianMs, MAX_DWELL_MS);
    if (!(minMs <= medianMs)) throw new RangeError('dwell.minMs must not exceed dwell.medianMs');
    const sigma = raw['sigma'];
    if (typeof sigma !== 'number' || !Number.isFinite(sigma) || sigma <= 0 || sigma > 5) {
      throw new RangeError('dwell.sigma must be a finite number between 0 (exclusive) and 5');
    }
    return { type, medianMs, sigma, minMs, maxMs };
  }
  throw new RangeError('dwell.type must be uniform or lognormal');
}

export function parseDwellSeed(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  return integer(value, 'dwellSeed', 0, 0xffff_ffff);
}

export class DwellSampler {
  readonly policy: DwellPolicy;
  readonly seed: number;
  private state: number;
  private sampleIndex = 0;

  constructor(policy: DwellPolicy, seed: number) {
    this.policy = policy;
    this.seed = parseDwellSeed(seed) ?? 0;
    this.state = this.seed;
  }

  /** Sample the next dwell duration in milliseconds and advance the PRNG once. */
  sample(): DwellSample {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    const u = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    let ms: number;
    if (this.policy.type === 'uniform') {
      ms = Math.round(this.policy.minMs + u * (this.policy.maxMs - this.policy.minMs));
    } else {
      const v = Math.max(this.next(), Number.EPSILON);
      const normal = Math.sqrt(-2 * Math.log(v)) * Math.cos(2 * Math.PI * u);
      const raw = this.policy.medianMs * Math.exp(this.policy.sigma * normal);
      ms = Math.round(Math.min(this.policy.maxMs, Math.max(this.policy.minMs, raw)));
    }
    this.sampleIndex += 1;
    return { ms, seed: this.seed, sampleIndex: this.sampleIndex, distribution: this.policy.type };
  }

  private next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
}
