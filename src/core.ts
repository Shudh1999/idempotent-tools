import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { type Duration, toMs } from './duration.js';
import {
  CachedToolError,
  IdempotencyConflictError,
  IdempotencyInFlightError,
  IdempotencyUnknownOutcomeError,
  type StoredError,
} from './errors.js';
import { sha256, stableStringify } from './stable.js';
import type { IdempotencyRecord, IdempotencyStore } from './store.js';
import { memoryStore } from './stores/memory.js';

/** Information about the tool call, filled in by the framework adapter. */
export interface CallContext {
  /** Tool name. */
  toolName: string;
  /** The framework's id for this tool call, if it has one. Not used for the key by default, since a retry gets a new id. */
  toolCallId?: string;
  /** The framework's own call options (AI SDK options, MCP request extra, OpenAI Agents run context). */
  raw?: unknown;
}

/** Turns results into strings for the store and back. The default is JSON. */
export interface Serializer {
  serialize(value: unknown): string;
  deserialize(text: string): unknown;
}

export type IdempotencyEvent =
  | { type: 'executed'; toolName: string; key: string; durationMs: number }
  | { type: 'replayed'; toolName: string; key: string; ageMs: number }
  | { type: 'waiting'; toolName: string; key: string }
  | { type: 'taken_over'; toolName: string; key: string; previousStartedAt: number }
  | { type: 'recovered'; toolName: string; key: string }
  | { type: 'failed'; toolName: string; key: string; cached: boolean; error: unknown }
  | { type: 'lock_lost'; toolName: string; key: string }
  | { type: 'unserializable'; toolName: string; key: string; error: unknown }
  | { type: 'bypassed'; toolName: string };

/** Settings shared by the whole instance and overridable per tool. */
export interface PolicyOptions {
  /** How long a finished result is kept and replayed. Default `"24h"`. */
  ttl?: Duration;
  /** How long a running call holds its lock without a heartbeat. The lock is renewed every third of this while the call runs. Default `"30s"`. */
  lockTtl?: Duration;
  /** How long a duplicate call waits for the first one to finish before throwing `IdempotencyInFlightError`. Default `"2m"`. */
  waitTimeout?: Duration;
  /**
   * Whether a failed call is stored and thrown again for repeats. Default `false`: failures are not stored,
   * so a retry runs the action again. Pass a function to store only some failures (for example a declined card).
   */
  cacheErrors?: boolean | ((error: unknown) => boolean);
  /**
   * What to do when an earlier attempt took the lock and then vanished without finishing (crash, killed process, lost network).
   * `"rerun"` (default) runs the action again. `"throw"` throws `IdempotencyUnknownOutcomeError` until you check by hand
   * and call `forget()`. A `recover` function on the tool is tried first either way.
   */
  onUnknownOutcome?: 'rerun' | 'throw';
}

export interface IdempotencyOptions extends PolicyOptions {
  /** Where records live. Default: an in-memory store (single process only). */
  store?: IdempotencyStore;
  /** Prefix for every key. Default `"idem:"`. */
  prefix?: string;
  /** How results are saved. Default: JSON (Dates come back as strings). */
  serializer?: Serializer;
  /** Called for every hit, miss, wait and failure. Use it for logs and metrics. Errors thrown here are ignored. */
  onEvent?: (event: IdempotencyEvent) => void;
  /** Clock, for tests. Default `Date.now`. */
  now?: () => number;
}

export interface RecoverInfo {
  /** The idempotency key of this action. */
  key: string;
  /** When the abandoned attempt started (epoch ms). */
  previousStartedAt: number;
  context: CallContext;
}

/** Per-tool options. */
export interface ToolPolicy<Args = any, Result = any> extends PolicyOptions {
  /**
   * Build the key yourself, for example from an order id the user gave. Return `undefined` to fall back to the
   * default key (tool name + arguments). If the same key later comes with different arguments,
   * `IdempotencyConflictError` is thrown.
   */
  key?: (args: Args, context: CallContext) => string | undefined;
  /**
   * Namespace for the key, such as a user, tenant or conversation id, so two users making the same call
   * are not treated as one. Default: none.
   */
  scope?: (args: Args, context: CallContext) => string | undefined;
  /** Only these top-level argument fields count toward the key. */
  keyArgs?: readonly string[];
  /** These top-level argument fields are left out of the key (for example a timestamp or a free-text note). */
  ignoreArgs?: readonly string[];
  /** Return false to run this call without idempotency. */
  enabled?: (args: Args, context: CallContext) => boolean;
  /**
   * Called before re-running an action whose earlier attempt vanished mid-way. Check the real system
   * (for example, look up a payment by the idempotency key) and return `{ result }` if the action already happened.
   */
  recover?: (args: Args, info: RecoverInfo) => Promise<{ result: Result } | undefined> | { result: Result } | undefined;
  /** Mark a returned value as a failure (for example an MCP result with `isError: true`). Failures follow `cacheErrors`. */
  isFailure?: (result: Result) => boolean;
}

interface CurrentCall {
  key: string;
  toolName: string;
}

const als = new AsyncLocalStorage<CurrentCall>();

/**
 * The idempotency key of the tool call that is running now, or `undefined` outside one.
 * Pass it on to APIs that accept one, such as Stripe's `idempotencyKey`, so the provider also drops duplicates.
 */
export function idempotencyKey(): string | undefined {
  return als.getStore()?.key;
}

const jsonSerializer: Serializer = {
  serialize: (value) => JSON.stringify(value === undefined ? { u: 1 } : { v: value }),
  deserialize: (text) => {
    const parsed = JSON.parse(text) as { u?: 1; v?: unknown };
    return parsed.u === 1 ? undefined : parsed.v;
  },
};

type Begin<R> =
  | { kind: 'replay'; value: R }
  | { kind: 'bypass' }
  | { kind: 'run'; key: string; finish: (value: R) => Promise<void>; fail: (error: unknown) => Promise<void>; abandon: () => Promise<void> };

interface Resolved {
  ttl: number;
  lockTtl: number;
  waitTimeout: number;
  cacheErrors: boolean | ((error: unknown) => boolean);
  onUnknownOutcome: 'rerun' | 'throw';
}

export type IdempotentFunction<Args, Rest extends unknown[], Result> = (args: Args, ...rest: Rest) => Promise<Awaited<Result>>;

export class Idempotency {
  readonly store: IdempotencyStore;
  private readonly prefix: string;
  private readonly serializer: Serializer;
  private readonly onEvent?: (event: IdempotencyEvent) => void;
  private readonly now: () => number;
  private readonly defaults: Resolved;

  constructor(options: IdempotencyOptions = {}) {
    this.store = options.store ?? memoryStore();
    this.prefix = options.prefix ?? 'idem:';
    this.serializer = options.serializer ?? jsonSerializer;
    this.onEvent = options.onEvent;
    this.now = options.now ?? Date.now;
    this.defaults = resolve(options, {
      ttl: 86_400_000,
      lockTtl: 30_000,
      waitTimeout: 120_000,
      cacheErrors: false,
      onUnknownOutcome: 'rerun',
    });
  }

  /**
   * Wrap any async function whose first argument is the tool input.
   * Repeated calls with the same input (and scope) run it once and share the result.
   */
  wrap<Args, Rest extends unknown[], Result>(
    toolName: string,
    fn: (args: Args, ...rest: Rest) => Result,
    policy: ToolPolicy<Args, Awaited<Result>> & { context?: (rest: Rest) => Omit<CallContext, 'toolName'> } = {},
  ): IdempotentFunction<Args, Rest, Result> {
    if (typeof toolName !== 'string' || toolName.length === 0) throw new TypeError('idempotent-tools: wrap() needs a tool name.');
    if (typeof fn !== 'function') throw new TypeError(`idempotent-tools: wrap("${toolName}") needs a function.`);
    const { context, ...rest } = policy;
    return (args: Args, ...more: Rest) =>
      this.run(toolName, args, () => fn(args, ...more), rest, { toolName, ...(context ? context(more) : {}) });
  }

  /** Run `fn` once for this tool name and input. Repeats get the stored result. */
  async run<Args, Result>(
    toolName: string,
    args: Args,
    fn: () => Result,
    policy: ToolPolicy<Args, Awaited<Result>> = {},
    context: CallContext = { toolName },
  ): Promise<Awaited<Result>> {
    const started = this.now();
    const begin = await this.begin<Args, Awaited<Result>>(toolName, args, policy, context);
    if (begin.kind === 'replay') return begin.value;
    if (begin.kind === 'bypass') return await fn();
    let value: Awaited<Result>;
    try {
      value = await als.run({ key: begin.key, toolName }, fn);
    } catch (error) {
      await begin.fail(error);
      throw error;
    }
    await begin.finish(value);
    this.emit({ type: 'executed', toolName, key: begin.key, durationMs: this.now() - started });
    return value;
  }

  /**
   * Like `run`, for tools that stream results (async iterables). The first call streams through and records every chunk.
   * Repeats replay the recorded chunks. If the consumer stops early, nothing is stored and the lock is released.
   */
  async *stream<Args, Chunk>(
    toolName: string,
    args: Args,
    fn: () => AsyncIterable<Chunk> | Iterable<Chunk>,
    policy: ToolPolicy<Args, Chunk[]> = {},
    context: CallContext = { toolName },
  ): AsyncGenerator<Chunk, void, undefined> {
    const started = this.now();
    const begin = await this.begin<Args, Chunk[]>(toolName, args, policy, context);
    if (begin.kind === 'replay') {
      yield* begin.value;
      return;
    }
    if (begin.kind === 'bypass') {
      yield* fn();
      return;
    }
    const chunks: Chunk[] = [];
    let done = false;
    try {
      const iterable = als.run({ key: begin.key, toolName }, fn);
      const iterator = (Symbol.asyncIterator in iterable ? iterable[Symbol.asyncIterator]() : iterable[Symbol.iterator]()) as
        | AsyncIterator<Chunk>
        | Iterator<Chunk>;
      while (true) {
        const step = await als.run({ key: begin.key, toolName }, () => iterator.next());
        if (step.done) break;
        chunks.push(step.value);
        yield step.value;
      }
      done = true;
    } catch (error) {
      done = true;
      await begin.fail(error);
      throw error;
    } finally {
      if (!done) await begin.abandon();
    }
    await begin.finish(chunks);
    this.emit({ type: 'executed', toolName, key: begin.key, durationMs: this.now() - started });
  }

  /** The key that a call with this input would use. */
  keyFor<Args>(toolName: string, args: Args, policy: Pick<ToolPolicy<Args>, 'key' | 'scope' | 'keyArgs' | 'ignoreArgs'> = {}, context?: Partial<CallContext>): string {
    return this.derive(toolName, args, policy, { ...context, toolName }).key;
  }

  /** Forget the stored outcome for this input, so the next call runs again. */
  async forget<Args>(toolName: string, args: Args, policy: Pick<ToolPolicy<Args>, 'key' | 'scope' | 'keyArgs' | 'ignoreArgs'> = {}, context?: Partial<CallContext>): Promise<void> {
    await this.store.delete(this.keyFor(toolName, args, policy, context));
  }

  /** Forget the stored outcome for a key. */
  async forgetKey(key: string): Promise<void> {
    await this.store.delete(key);
  }

  /** Read the stored record for a key. */
  async inspect(key: string): Promise<IdempotencyRecord | undefined> {
    return this.store.get(key, this.now());
  }

  private derive<Args>(toolName: string, args: Args, policy: ToolPolicy<Args>, context: CallContext) {
    const picked = pickArgs(args, policy.keyArgs, policy.ignoreArgs);
    const argsText = stableStringify(picked);
    const fingerprint = sha256(argsText).slice(0, 32);
    const scope = policy.scope?.(args, context);
    const custom = policy.key?.(args, context);
    if (custom !== undefined && (typeof custom !== 'string' || custom.length === 0)) {
      throw new TypeError(`idempotent-tools: the key function for "${toolName}" must return a non-empty string or undefined.`);
    }
    const material = custom !== undefined ? stableStringify({ t: toolName, s: scope ?? null, k: custom }) : stableStringify({ t: toolName, s: scope ?? null, a: picked });
    return { key: `${this.prefix}${toolName}:${sha256(material).slice(0, 40)}`, fingerprint, custom: custom !== undefined };
  }

  private async begin<Args, R>(toolName: string, args: Args, policy: ToolPolicy<Args, R>, context: CallContext): Promise<Begin<R>> {
    if (policy.enabled && !policy.enabled(args, context)) {
      this.emit({ type: 'bypassed', toolName });
      return { kind: 'bypass' };
    }
    const cfg = resolve(policy, this.defaults);
    const { key, fingerprint, custom } = this.derive(toolName, args, policy, context);
    const owner = randomUUID();
    const waitStarted = this.now();
    let delay = 25;
    let announcedWait = false;

    for (;;) {
      const now = this.now();
      const record: IdempotencyRecord = { status: 'in_progress', owner, lockExpiresAt: now + cfg.lockTtl, fingerprint, createdAt: now };
      const res = await this.store.acquire(key, record, cfg.ttl, now);

      if (res.status !== 'acquired') {
        const seen = res.status === 'taken_over' ? res.previous : res.record;
        if (custom && seen.fingerprint !== fingerprint) {
          throw new IdempotencyConflictError(
            `idempotent-tools: key for "${toolName}" was already used with different arguments. Use a new key for a new action.`,
            key,
          );
        }
      }

      if (res.status === 'completed') {
        const rec = res.record;
        this.emit({ type: 'replayed', toolName, key, ageMs: Math.max(0, now - rec.createdAt) });
        if (rec.error) throw new CachedToolError(rec.error, key);
        return { kind: 'replay', value: (rec.result === undefined ? undefined : this.serializer.deserialize(rec.result)) as R };
      }

      if (res.status === 'in_progress') {
        if (!announcedWait) {
          announcedWait = true;
          this.emit({ type: 'waiting', toolName, key });
        }
        if (now - waitStarted >= cfg.waitTimeout) {
          throw new IdempotencyInFlightError(`idempotent-tools: "${toolName}" is already running with the same input and did not finish in time.`, key);
        }
        const untilLockEnds = Math.max(1, res.record.lockExpiresAt - now + 1);
        await sleep(Math.min(delay, untilLockEnds, Math.max(1, cfg.waitTimeout - (now - waitStarted))));
        delay = Math.min(delay * 2, 1_000);
        continue;
      }

      // acquired or taken_over: this call owns the lock.
      const handle = this.handle<R>(toolName, key, owner, fingerprint, cfg, policy);
      if (res.status === 'taken_over') {
        this.emit({ type: 'taken_over', toolName, key, previousStartedAt: res.previous.createdAt });
        if (policy.recover) {
          let recovered: { result: R } | undefined;
          try {
            recovered = await als.run({ key, toolName }, () =>
              policy.recover!(args, { key, previousStartedAt: res.previous.createdAt, context }),
            );
          } catch (error) {
            await handle.abandon();
            throw error;
          }
          if (recovered) {
            await handle.finish(recovered.result);
            this.emit({ type: 'recovered', toolName, key });
            return { kind: 'replay', value: recovered.result };
          }
        }
        if (cfg.onUnknownOutcome === 'throw') {
          // Keep the lock record (do not release), so every caller keeps getting this error until someone calls forget().
          handle.stopHeartbeat();
          throw new IdempotencyUnknownOutcomeError(
            `idempotent-tools: an earlier "${toolName}" call started and never finished, so it may or may not have taken effect. Check it, then call forget() to allow a new attempt.`,
            key,
          );
        }
      }
      return { kind: 'run', key, ...handle };
    }
  }

  private handle<R>(toolName: string, key: string, owner: string, fingerprint: string, cfg: Resolved, policy: ToolPolicy<any, R>) {
    const beat = Math.max(10, Math.floor(cfg.lockTtl / 3));
    let stopped = false;
    const timer = setInterval(() => {
      this.store.extend(key, owner, this.now() + cfg.lockTtl).then(
        (ok) => {
          if (!ok && !stopped) {
            stopped = true;
            clearInterval(timer);
            this.emit({ type: 'lock_lost', toolName, key });
          }
        },
        () => {
          /* a failed heartbeat is retried on the next tick */
        },
      );
    }, beat);
    timer.unref?.();
    const stopHeartbeat = () => {
      stopped = true;
      clearInterval(timer);
    };

    const save = async (record: IdempotencyRecord) => {
      // The action has already run, so try hard to record that. A lost write could let a retry run it again.
      for (let attempt = 1; ; attempt++) {
        try {
          const ok = await this.store.complete(key, owner, record, cfg.ttl);
          if (!ok) this.emit({ type: 'lock_lost', toolName, key });
          return;
        } catch (error) {
          if (attempt >= 3) throw error;
          await sleep(50 * 2 ** attempt);
        }
      }
    };

    const storeError = async (error: unknown) => {
      const cache = typeof cfg.cacheErrors === 'function' ? safeBool(() => (cfg.cacheErrors as (e: unknown) => boolean)(error)) : cfg.cacheErrors;
      this.emit({ type: 'failed', toolName, key, cached: cache, error });
      if (cache) {
        await save({ status: 'completed', owner, lockExpiresAt: 0, fingerprint, createdAt: this.now(), error: toStoredError(error) });
      } else {
        await this.store.release(key, owner);
      }
    };

    return {
      stopHeartbeat,
      finish: async (value: R) => {
        stopHeartbeat();
        if (policy.isFailure && safeBool(() => policy.isFailure!(value))) {
          const cache = typeof cfg.cacheErrors === 'function' ? safeBool(() => (cfg.cacheErrors as (e: unknown) => boolean)(value)) : cfg.cacheErrors;
          this.emit({ type: 'failed', toolName, key, cached: cache, error: value });
          if (!cache) {
            await this.store.release(key, owner);
            return;
          }
        }
        let text: string;
        try {
          text = this.serializer.serialize(value);
        } catch (error) {
          // The action ran, so we must not let it run again. Store a clear error for repeats instead.
          this.emit({ type: 'unserializable', toolName, key, error });
          await save({
            status: 'completed',
            owner,
            lockExpiresAt: 0,
            fingerprint,
            createdAt: this.now(),
            error: {
              name: 'UnserializableResult',
              message: `"${toolName}" already ran with this input, but its result could not be saved for replay: ${errorMessage(error)}`,
            },
          });
          return;
        }
        await save({ status: 'completed', owner, lockExpiresAt: 0, fingerprint, createdAt: this.now(), result: text });
      },
      fail: async (error: unknown) => {
        stopHeartbeat();
        await storeError(error);
      },
      abandon: async () => {
        stopHeartbeat();
        await this.store.release(key, owner);
      },
    };
  }

  private emit(event: IdempotencyEvent): void {
    if (!this.onEvent) return;
    try {
      this.onEvent(event);
    } catch {
      /* listeners must not break tool calls */
    }
  }
}

/** Create an idempotency instance. Share one instance across your tools. */
export function createIdempotency(options: IdempotencyOptions = {}): Idempotency {
  return new Idempotency(options);
}

function resolve(options: PolicyOptions, base: Resolved): Resolved {
  const out: Resolved = {
    ttl: options.ttl !== undefined ? toMs(options.ttl, 'ttl') : base.ttl,
    lockTtl: options.lockTtl !== undefined ? toMs(options.lockTtl, 'lockTtl') : base.lockTtl,
    waitTimeout: options.waitTimeout !== undefined ? toMs(options.waitTimeout, 'waitTimeout') : base.waitTimeout,
    cacheErrors: options.cacheErrors ?? base.cacheErrors,
    onUnknownOutcome: options.onUnknownOutcome ?? base.onUnknownOutcome,
  };
  if (out.onUnknownOutcome !== 'rerun' && out.onUnknownOutcome !== 'throw') {
    throw new TypeError('idempotent-tools: onUnknownOutcome must be "rerun" or "throw".');
  }
  return out;
}

function pickArgs(args: unknown, keyArgs?: readonly string[], ignoreArgs?: readonly string[]): unknown {
  if ((!keyArgs && !ignoreArgs) || args === null || typeof args !== 'object' || Array.isArray(args)) return args;
  const source = args as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const names = keyArgs ?? Object.keys(source);
  for (const name of names) {
    if (ignoreArgs?.includes(name)) continue;
    if (name in source) out[name] = source[name];
  }
  return out;
}

function toStoredError(error: unknown): StoredError {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return { name: error.name, message: error.message, ...(code !== undefined && isJsonPrimitive(code) ? { code } : {}) };
  }
  return { name: 'Error', message: errorMessage(error) };
}

function isJsonPrimitive(value: unknown): boolean {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return typeof error === 'string' ? error : JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

function safeBool(fn: () => boolean): boolean {
  try {
    return Boolean(fn());
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}
