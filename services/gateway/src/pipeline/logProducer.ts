import type { CircuitState, LiveStreamEvent, RequestLogEvent } from '@gateway/shared';
import { redis } from '../redis/client.js';

export const LOG_STREAM_KEY = 'gateway:request_logs';
export const LIVE_EVENTS_CHANNEL = 'gateway:live_events';

export async function enqueueRequestLog(event: RequestLogEvent): Promise<void> {
  try {
    const payload = JSON.stringify(event);
    const liveEvent: LiveStreamEvent = { type: 'request', data: event };
    await Promise.all([
      redis.xadd(
        LOG_STREAM_KEY,
        'MAXLEN',
        '~',
        '50000',
        '*',
        'payload',
        payload
      ),
      redis.publish(LIVE_EVENTS_CHANNEL, JSON.stringify(liveEvent)),
    ]);
  } catch {
    // Non-blocking: telemetry failure must never disrupt proxy traffic
  }
}

export async function publishCircuitChange(change: {
  upstreamId: string;
  upstreamName: string;
  previousState: CircuitState;
  newState: CircuitState;
  timestamp: string;
}): Promise<void> {
  try {
    const liveEvent: LiveStreamEvent = {
      type: 'circuit_change',
      data: {
        upstream_id: change.upstreamId,
        upstream_name: change.upstreamName,
        previous_state: change.previousState,
        new_state: change.newState,
        timestamp: change.timestamp,
      },
    };
    await redis.publish(LIVE_EVENTS_CHANNEL, JSON.stringify(liveEvent));
  } catch {
    // Non-fatal
  }
}
