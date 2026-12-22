import { createPublicKey, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';

export interface MysqlTransport {
  /** Trusted local Unix socket. TCP host and port are unused in this mode. */
  socketPath?: string;
  /** PEM contents from a trusted source, never a path supplied by an API caller. */
  serverPublicKey?: string;
  tlsCa?: string;
}

function pemFile(path: string | undefined, name: string): string | undefined {
  if (!path) return undefined;
  const pem = readFileSync(path, 'utf8').trim();
  if (!pem) throw new Error(name + ' is empty');
  return pem;
}

export function mysqlTransportFromEnv(env: NodeJS.ProcessEnv): MysqlTransport {
  const socketPath = env.BAILING_MYSQL_SOCKET_PATH;
  const serverPublicKey = pemFile(env.BAILING_MYSQL_SERVER_PUBLIC_KEY_FILE, 'BAILING_MYSQL_SERVER_PUBLIC_KEY_FILE');
  const tlsCa = pemFile(env.BAILING_MYSQL_TLS_CA_FILE, 'BAILING_MYSQL_TLS_CA_FILE');
  return {
    ...(socketPath && { socketPath }),
    ...(serverPublicKey && { serverPublicKey }),
    ...(tlsCa && { tlsCa }),
  };
}

// Map only these trusted settings. Connection options are never spread from raw input.
export function mysqlTransportOptions({ host, socketPath, serverPublicKey, tlsCa }: MysqlTransport & { host: string }) {
  if ([socketPath, serverPublicKey, tlsCa].filter(v => v !== undefined).length > 1) {
    throw new Error('Choose one MySQL transport: Unix socket, pinned server public key or TLS CA');
  }
  if (socketPath !== undefined) {
    if (!isAbsolute(socketPath)) throw new Error('MySQL socket path must be absolute');
    return { socketPath };
  }
  if (serverPublicKey !== undefined) {
    if (!/^-----BEGIN (RSA )?PUBLIC KEY-----/.test(serverPublicKey.trim()) ||
        createPublicKey(serverPublicKey).asymmetricKeyType !== 'rsa') {
      throw new Error('MySQL requires a trusted RSA public key in PEM format');
    }
    return { serverPublicKey };
  }
  if (tlsCa !== undefined) {
    // mysql2 omits the TLS server name for IP literals.
    if (!host || isIP(host)) throw new Error('Use a DNS host name for verified MySQL TLS');
    new X509Certificate(tlsCa);
    return { ssl: { ca: tlsCa, rejectUnauthorized: true, verifyIdentity: true } };
  }
  return {};
}

// A remote knowledge source must never inherit the state database's local socket or key.
export function kbMysqlTransportOptions(host: string, env: NodeJS.ProcessEnv) {
  return mysqlTransportOptions({ host, tlsCa: pemFile(env.BAILING_KB_MYSQL_TLS_CA_FILE, 'BAILING_KB_MYSQL_TLS_CA_FILE') });
}
