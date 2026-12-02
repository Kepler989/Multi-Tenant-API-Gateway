import { describe, expect, it, vi } from 'vitest';
import { CircuitBreaker } from '../src/circuitbreaker/circuitBreaker.js';

describe('CircuitBreaker', () => {
  it('opens after failureThreshold failures and fast-fails until recovery timeout', () => {
    let now = 1000;
    const transitions: string[] = [];
    const cb = new CircuitBreaker({
      upstreamId: 'up-1',
      upstreamName: 'Orders',
      pathPrefix: '/api/orders',
      targetUrl: 'http://localhost:9000',
      failureThreshold: 3,
      recoveryTimeoutMs: 5000,
      halfOpenMaxRequests: 2,
      nowFn: () => now,
      onStateChange: (e) => transitions.push(`${e.previousState}->${e.newState}`),
    });

    expect(cb.canExecute()).toEqual({ allowed: true, state: 'CLOSED' });
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getStatus().state).toBe('CLOSED');

    cb.recordFailure();
    expect(cb.getStatus().state).toBe('OPEN');
    expect(cb.canExecute()).toEqual({ allowed: false, state: 'OPEN' });

    // Before recovery timeout
    now += 4000;
    expect(cb.canExecute()).toEqual({ allowed: false, state: 'OPEN' });

    // After recovery timeout -> HALF_OPEN probe
    now += 1500;
    expect(cb.canExecute()).toEqual({ allowed: true, state: 'HALF_OPEN' });
    expect(cb.canExecute()).toEqual({ allowed: true, state: 'HALF_OPEN' });
    // 3rd concurrent probe rejected while halfOpenMaxRequests == 2
    expect(cb.canExecute()).toEqual({ allowed: false, state: 'HALF_OPEN' });

    // Both probes succeed -> CLOSED
    cb.recordSuccess();
    cb.recordSuccess();
    expect(cb.getStatus().state).toBe('CLOSED');
    expect(transitions).toEqual([
      'CLOSED->OPEN',
      'OPEN->HALF_OPEN',
      'HALF_OPEN->CLOSED',
    ]);
  });

  it('re-opens immediately if a HALF_OPEN probe fails and supports manual reset', () => {
    let now = 0;
    const onStateChange = vi.fn();
    const cb = new CircuitBreaker({
      upstreamId: 'up-2',
      upstreamName: 'Users',
      pathPrefix: '/api/users',
      targetUrl: 'http://localhost:9000',
      failureThreshold: 2,
      recoveryTimeoutMs: 3000,
      halfOpenMaxRequests: 2,
      nowFn: () => now,
      onStateChange,
    });

    cb.recordFailure();
    cb.recordFailure();
    expect(cb.getStatus().state).toBe('OPEN');

    now += 3000;
    expect(cb.canExecute()).toEqual({ allowed: true, state: 'HALF_OPEN' });

    cb.recordFailure();
    expect(cb.getStatus().state).toBe('OPEN');
    expect(cb.canExecute()).toEqual({ allowed: false, state: 'OPEN' });

    cb.reset();
    expect(cb.getStatus().state).toBe('CLOSED');
    expect(cb.canExecute()).toEqual({ allowed: true, state: 'CLOSED' });
  });
});
