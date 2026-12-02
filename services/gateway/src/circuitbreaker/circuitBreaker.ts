import type { CircuitState, CircuitStatus, UpstreamConfig } from '@gateway/shared';

export interface CircuitBreakerOptions {
  upstreamId: string;
  upstreamName: string;
  pathPrefix: string;
  targetUrl: string;
  failureThreshold: number;
  recoveryTimeoutMs: number;
  halfOpenMaxRequests: number;
  nowFn?: () => number;
  onStateChange?: (event: {
    upstreamId: string;
    upstreamName: string;
    previousState: CircuitState;
    newState: CircuitState;
    timestamp: string;
  }) => void;
}

export class CircuitBreaker {
  private state: CircuitState = 'CLOSED';
  private failureCount = 0;
  private halfOpenSuccesses = 0;
  private halfOpenInFlight = 0;
  private lastFailureAt: number | null = null;
  private openedAt: number | null = null;
  private opts: CircuitBreakerOptions;
  private readonly nowFn: () => number;

  constructor(options: CircuitBreakerOptions) {
    this.opts = { ...options };
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  public updateConfig(
    partial: Pick<
      CircuitBreakerOptions,
      | 'upstreamName'
      | 'pathPrefix'
      | 'targetUrl'
      | 'failureThreshold'
      | 'recoveryTimeoutMs'
      | 'halfOpenMaxRequests'
    >
  ): void {
    this.opts = { ...this.opts, ...partial };
  }

  public canExecute(): { allowed: boolean; state: CircuitState } {
    const now = this.nowFn();

    if (this.state === 'CLOSED') {
      return { allowed: true, state: 'CLOSED' };
    }

    if (this.state === 'OPEN') {
      if (
        this.openedAt !== null &&
        now - this.openedAt >= this.opts.recoveryTimeoutMs
      ) {
        this.transition('HALF_OPEN');
        this.halfOpenSuccesses = 0;
        this.halfOpenInFlight = 1;
        return { allowed: true, state: 'HALF_OPEN' };
      }
      return { allowed: false, state: 'OPEN' };
    }

    // HALF_OPEN: allow bounded concurrent probe requests
    if (
      this.halfOpenInFlight + this.halfOpenSuccesses <
      this.opts.halfOpenMaxRequests
    ) {
      this.halfOpenInFlight += 1;
      return { allowed: true, state: 'HALF_OPEN' };
    }

    return { allowed: false, state: 'HALF_OPEN' };
  }

  public recordSuccess(): void {
    if (this.state === 'CLOSED') {
      this.failureCount = 0;
      return;
    }

    if (this.state === 'HALF_OPEN') {
      this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
      this.halfOpenSuccesses += 1;
      if (this.halfOpenSuccesses >= this.opts.halfOpenMaxRequests) {
        this.failureCount = 0;
        this.halfOpenSuccesses = 0;
        this.openedAt = null;
        this.transition('CLOSED');
      }
    }
  }

  public recordFailure(): void {
    const now = this.nowFn();
    this.lastFailureAt = now;

    if (this.state === 'HALF_OPEN') {
      this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
      this.halfOpenSuccesses = 0;
      this.openedAt = now;
      this.transition('OPEN');
      return;
    }

    if (this.state === 'CLOSED') {
      this.failureCount += 1;
      if (this.failureCount >= this.opts.failureThreshold) {
        this.openedAt = now;
        this.transition('OPEN');
      }
    }
  }

  public reset(): void {
    const prev = this.state;
    this.failureCount = 0;
    this.halfOpenSuccesses = 0;
    this.halfOpenInFlight = 0;
    this.openedAt = null;
    if (prev !== 'CLOSED') {
      this.transition('CLOSED');
    }
  }

  public getStatus(): CircuitStatus {
    const now = this.nowFn();
    // Reflect automatic recovery readiness in status view
    let effectiveState = this.state;
    if (
      this.state === 'OPEN' &&
      this.openedAt !== null &&
      now - this.openedAt >= this.opts.recoveryTimeoutMs
    ) {
      effectiveState = 'HALF_OPEN';
    }

    return {
      upstream_id: this.opts.upstreamId,
      upstream_name: this.opts.upstreamName,
      path_prefix: this.opts.pathPrefix,
      target_url: this.opts.targetUrl,
      state: effectiveState,
      failure_count: this.failureCount,
      failure_threshold: this.opts.failureThreshold,
      half_open_successes: this.halfOpenSuccesses,
      half_open_max_requests: this.opts.halfOpenMaxRequests,
      last_failure_at: this.lastFailureAt,
      opened_at: this.openedAt,
      next_attempt_at:
        this.state === 'OPEN' && this.openedAt !== null
          ? this.openedAt + this.opts.recoveryTimeoutMs
          : null,
    };
  }

  private transition(newState: CircuitState): void {
    const previousState = this.state;
    if (previousState === newState) return;
    this.state = newState;
    this.opts.onStateChange?.({
      upstreamId: this.opts.upstreamId,
      upstreamName: this.opts.upstreamName,
      previousState,
      newState,
      timestamp: new Date(this.nowFn()).toISOString(),
    });
  }
}

export class CircuitBreakerRegistry {
  private readonly breakers = new Map<string, CircuitBreaker>();
  private readonly onStateChange?: CircuitBreakerOptions['onStateChange'];

  constructor(onStateChange?: CircuitBreakerOptions['onStateChange']) {
    this.onStateChange = onStateChange;
  }

  public getOrCreate(upstream: UpstreamConfig): CircuitBreaker {
    const existing = this.breakers.get(upstream.id);
    if (existing) {
      existing.updateConfig({
        upstreamName: upstream.name,
        pathPrefix: upstream.path_prefix,
        targetUrl: upstream.target_url,
        failureThreshold: upstream.cb_failure_threshold,
        recoveryTimeoutMs: upstream.cb_recovery_timeout_ms,
        halfOpenMaxRequests: upstream.cb_half_open_max_requests,
      });
      return existing;
    }

    const breaker = new CircuitBreaker({
      upstreamId: upstream.id,
      upstreamName: upstream.name,
      pathPrefix: upstream.path_prefix,
      targetUrl: upstream.target_url,
      failureThreshold: upstream.cb_failure_threshold,
      recoveryTimeoutMs: upstream.cb_recovery_timeout_ms,
      halfOpenMaxRequests: upstream.cb_half_open_max_requests,
      onStateChange: this.onStateChange,
    });
    this.breakers.set(upstream.id, breaker);
    return breaker;
  }

  public get(upstreamId: string): CircuitBreaker | undefined {
    return this.breakers.get(upstreamId);
  }

  public listStatuses(upstreams: UpstreamConfig[]): CircuitStatus[] {
    return upstreams.map((u) => this.getOrCreate(u).getStatus());
  }

  public reset(upstreamId: string): boolean {
    const breaker = this.breakers.get(upstreamId);
    if (!breaker) return false;
    breaker.reset();
    return true;
  }
}
