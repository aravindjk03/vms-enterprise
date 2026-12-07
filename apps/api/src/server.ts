import { buildApp } from './app.js';
import { loadApiConfig } from './config.js';
import { assertRuntimeRoleIsRestricted, createPool } from './db.js';
import { OutboxWorker } from './jobs/outbox-worker.js';
import { OUTBOX_HANDLERS } from './jobs/handlers.js';

async function main(): Promise<void> {
  const config = loadApiConfig();
  const db = createPool(config);

  const privilegedProblem = await assertRuntimeRoleIsRestricted(db, config.allowPrivilegedDbRole);
  const app = await buildApp({ config, db });
  if (privilegedProblem) {
    app.log.warn(`DEVELOPMENT ONLY: ${privilegedProblem}; tenant row-level security is NOT enforced for this connection.`);
  }
  if (config.env === 'production' && !config.mfaEncryptionKey) {
    app.log.warn('MFA_ENCRYPTION_KEY is not set: two-step verification secrets are encrypted with a key derived from JWT_SECRET, so rotating JWT_SECRET will require users to set up two-step verification again.');
  }

  // Durable background processing (GHG activity capture, e-mail and SMS delivery). Disable per instance with
  // OUTBOX_WORKER_ENABLED=false.
  const worker = new OutboxWorker(db, OUTBOX_HANDLERS, { logger: app.log });
  if (process.env['OUTBOX_WORKER_ENABLED'] !== 'false') worker.start(Number(process.env['OUTBOX_WORKER_INTERVAL_MS'] || 5000));

  // Barrier controllers: open gates straight after a granted check-in (see gates/relay.ts).
  if (process.env['GATE_RELAY_ENABLED'] !== 'false') void app.gateRelay.listen();

  const shutdown = async (signal: string) => {
    app.log.info(`${signal} received, shutting down`);
    worker.stop();
    await app.close();
    await db.end();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ host: config.host, port: config.port });
}

main().catch(err => {
  console.error(`✗ API failed to start: ${(err as Error).message}`);
  process.exit(1);
});
