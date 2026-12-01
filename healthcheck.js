import { isIP } from 'node:net';

const [bindHost, port] = process.argv.slice(2);

try {
  if (!bindHost || !/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('Usage: node healthcheck.js <host> <port>');
  }

  // Перетворюємо адресу прив’язки на локальну адресу для HTTP-запиту.
  let host = bindHost;
  if (host === '0.0.0.0') {
    host = '127.0.0.1';
  } else if (host === '::') {
    host = '::1';
  }
  if (isIP(host) === 6) {
    host = `[${host}]`;
  }

  // Healthcheck контейнера чекає на HTTP 200 до завершення тайм-ауту.
  const response = await fetch(`http://${host}:${port}/health`, {
    signal: AbortSignal.timeout(4500),
    redirect: 'error',
  });
  await response.body?.cancel();
  if (response.status !== 200) {
    throw new Error(`Server returned HTTP ${response.status}.`);
  }
} catch (error) {
  console.error(`Health check failed: ${error.message}`);
  process.exitCode = 1;
}
