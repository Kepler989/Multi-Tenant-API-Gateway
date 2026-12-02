import { buildApp } from './app.js';
import { env } from './config/env.js';
import { pool } from './db/pool.js';
import { LogWorker } from './pipeline/logWorker.js';
import { redis } from './redis/client.js';

async function main() {
  await redis.connect();

  const { app } = await buildApp();
  const logWorker = new LogWorker();
  await logWorker.start();

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'Shutting down gateway...');
    try {
      await app.close();
      await logWorker.stop();
      await redis.quit();
      await pool.end();
      process.exit(0);
    } catch (err) {
      app.log.error(err, 'Error during shutdown');
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ port: env.PORT, host: env.HOST });
  app.log.info(`API Gateway listening on http://${env.HOST}:${env.PORT}`);
}

main().catch((err) => {
  console.error('Fatal error starting gateway:', err);
  process.exit(1);
});
