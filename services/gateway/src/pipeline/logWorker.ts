import type { RequestLogEvent } from '@gateway/shared';
import { env } from '../config/env.js';
import { pool } from '../db/pool.js';
import { redis } from '../redis/client.js';
import { LOG_STREAM_KEY } from './logProducer.js';

const CONSUMER_GROUP = 'log-writers';
const CONSUMER_NAME = `worker-${process.pid}`;

interface StreamEntry {
  id: string;
  event: RequestLogEvent;
}

export class LogWorker {
  private running = false;
  private loopPromise: Promise<void> | null = null;
  private buffer: StreamEntry[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private flushing = false;

  public async start(): Promise<void> {
    if (this.running) return;
    await this.ensureConsumerGroup();
    this.running = true;

    this.flushTimer = setInterval(() => {
      void this.flushBuffer();
    }, env.LOG_FLUSH_INTERVAL_MS);
    this.flushTimer.unref();

    this.loopPromise = this.consumeLoop();
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.loopPromise) {
      await this.loopPromise.catch(() => {});
      this.loopPromise = null;
    }
    await this.flushBuffer();
  }

  private async ensureConsumerGroup(): Promise<void> {
    try {
      await redis.xgroup(
        'CREATE',
        LOG_STREAM_KEY,
        CONSUMER_GROUP,
        '0',
        'MKSTREAM'
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (!msg.includes('BUSYGROUP')) {
        throw err;
      }
    }
  }

  private async consumeLoop(): Promise<void> {
    while (this.running) {
      try {
        const result = (await redis.xreadgroup(
          'GROUP',
          CONSUMER_GROUP,
          CONSUMER_NAME,
          'COUNT',
          String(env.LOG_BATCH_SIZE),
          'BLOCK',
          '500',
          'STREAMS',
          LOG_STREAM_KEY,
          '>'
        )) as [string, [string, string[]][]][] | null;

        if (!result || result.length === 0) {
          continue;
        }

        for (const [, entries] of result) {
          for (const [id, fields] of entries) {
            const payloadIdx = fields.indexOf('payload');
            if (payloadIdx !== -1 && fields[payloadIdx + 1]) {
              try {
                const event = JSON.parse(
                  fields[payloadIdx + 1]
                ) as RequestLogEvent;
                this.buffer.push({ id, event });
              } catch {
                // Acknowledge malformed entry so it doesn't stall the group
                await redis.xack(LOG_STREAM_KEY, CONSUMER_GROUP, id).catch(() => {});
              }
            }
          }
        }

        if (this.buffer.length >= env.LOG_BATCH_SIZE) {
          await this.flushBuffer();
        }
      } catch (err) {
        if (!this.running) break;
        if (env.NODE_ENV !== 'test') {
          console.error(
            '[LogWorker] consume error:',
            err instanceof Error ? err.message : err
          );
        }
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }

  public async flushBuffer(): Promise<number> {
    if (this.flushing || this.buffer.length === 0) {
      return 0;
    }

    this.flushing = true;
    const batch = this.buffer.splice(0, env.LOG_BATCH_SIZE);

    try {
      await insertBatch(batch.map((b) => b.event));
      const ids = batch.map((b) => b.id);
      if (ids.length > 0) {
        await redis.xack(LOG_STREAM_KEY, CONSUMER_GROUP, ...ids);
      }
      return batch.length;
    } catch (err) {
      // Put items back at front for retry
      this.buffer.unshift(...batch);
      if (env.NODE_ENV !== 'test') {
        console.error(
          '[LogWorker] batch insert failed:',
          err instanceof Error ? err.message : err
        );
      }
      return 0;
    } finally {
      this.flushing = false;
    }
  }
}

export async function insertBatch(events: RequestLogEvent[]): Promise<void> {
  if (events.length === 0) return;

  const cols = 12;
  const values: unknown[] = [];
  const placeholders: string[] = [];

  events.forEach((e, idx) => {
    const base = idx * cols;
    placeholders.push(
      `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11}, $${base + 12})`
    );
    values.push(
      e.request_id,
      e.tenant_id,
      e.api_key_id,
      e.upstream_id,
      e.method,
      e.path,
      e.status_code,
      e.latency_ms,
      e.rate_limited,
      e.circuit_state,
      e.error_message,
      e.created_at
    );
  });

  await pool.query(
    `INSERT INTO request_logs (
       request_id, tenant_id, api_key_id, upstream_id,
       method, path, status_code, latency_ms,
       rate_limited, circuit_state, error_message, created_at
     ) VALUES ${placeholders.join(', ')}`,
    values
  );
}
