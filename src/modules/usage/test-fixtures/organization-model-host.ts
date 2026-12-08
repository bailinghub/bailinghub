// A real HTTP gateway subprocess for the synthetic restart test. Only random loopback fixture databases are accepted.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPool } from 'mysql2/promise';
import { UsageRepository } from '../repository';
import { handleModelGatewayApiFor, type UsageGatewayDeps } from '../model-gateway';

process.once('message', async ({ database, cfg }: { database: string; cfg: UsageGatewayDeps['cfg'] }) => {
  assert.match(database, /^usage_acceptance_[a-f0-9]{32}$/);
  const pool = createPool({ host: '127.0.0.1', port: 16307, user: 'root', password: '', database });
  const usage = new UsageRepository(() => pool);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (!await handleModelGatewayApiFor({ usage, cfg }, req, res, url)) {
      res.writeHead(404).end();
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  process.send!(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
});
