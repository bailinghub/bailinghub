import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { rootCertificates } from 'node:tls';
import test from 'node:test';
import { kbMysqlTransportOptions, mysqlTransportFromEnv, mysqlTransportOptions } from './mysql-transport';

const host = 'db.example.org';
const socketPath = '/run/mysqld/mysqld.sock';

test('MySQL transport keeps driver defaults and does not forward arbitrary options', () => {
  const extra = { host, allowPublicKeyRetrieval: true, ssl: { rejectUnauthorized: false } };
  assert.deepEqual(mysqlTransportOptions(extra), {});
  assert.deepEqual(mysqlTransportFromEnv({}), {});
  const env = { BAILING_MYSQL_SOCKET_PATH: socketPath };
  assert.deepEqual(mysqlTransportOptions({ host, ...mysqlTransportFromEnv(env) }), { socketPath });
  assert.deepEqual(kbMysqlTransportOptions(host, env), {});
  assert.throws(() => mysqlTransportOptions({ host, socketPath: './socket' }), /absolute/);
  assert.throws(() => mysqlTransportOptions({ host, socketPath, tlsCa: 'invalid' }), /Choose one/);
});

test('MySQL TLS requires verified certificates and a host name', () => {
  const tlsCa = rootCertificates[0]!;
  assert.deepEqual(mysqlTransportOptions({ host, tlsCa }), {
    ssl: { ca: tlsCa, rejectUnauthorized: true, verifyIdentity: true },
  });
  assert.throws(() => mysqlTransportOptions({ host: '127.0.0.1', tlsCa }), /DNS/);
  assert.throws(() => mysqlTransportOptions({ host, tlsCa: 'invalid' }));
  assert.throws(() => mysqlTransportFromEnv({ BAILING_MYSQL_TLS_CA_FILE: '/missing/ca.pem' }), /ENOENT/);
});

test('MySQL pinned authentication accepts a trusted public key only', () => {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const serverPublicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  assert.deepEqual(mysqlTransportOptions({ host, serverPublicKey }), { serverPublicKey });
  assert.throws(() => mysqlTransportOptions({ host, serverPublicKey: 'invalid' }), /public key/);
});
