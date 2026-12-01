import { mkdir } from 'node:fs/promises';
import { isIP } from 'node:net';
import { normalize, parse, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command, InvalidArgumentError } from 'commander';
import express from 'express';
import { connectDatabase } from './db.js';

const photosDirectory = fileURLToPath(new URL('./img', import.meta.url));

const program = new Command()
  .name('In-Store-Equipment-Inventory-Service')
  .description('A service to manage the inventory of in-store equipment.')
  .helpOption('--help', 'Display help for command')

  .requiredOption('-h, --host <address>', 'Server bind address', (value) => {
    const hostname = /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)*[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i;
    if (!isIP(value) && !hostname.test(value)) {
      throw new InvalidArgumentError('Use an IP address or hostname.');
    }
    return value;
  })
  .requiredOption('-p, --port <number>', 'Server port', (value) => {
    const port = Number(value);
    if (!/^\d+$/.test(value) || port < 1 || port > 65535) {
      throw new InvalidArgumentError('Use an integer from 1 to 65535.');
    }
    return port;
  })
  .requiredOption('--photos <directory>', 'Path to img relative to the project root', (value) => {
    const directory = normalize(value);
    if (parse(value).root || (directory !== 'img' && directory !== `img${sep}`)) {
      throw new InvalidArgumentError('Use a relative path to the project img directory, such as img or ./img.');
    }
    return photosDirectory;
  });

const { host, port, photos } = program.parse().opts();
let database;

try {
  await mkdir(photos, { recursive: true });
  database = connectDatabase(process.env);
  await database.check();

  const app = express();
  app.get('/health', async (_request, response) => {
    response.set('Cache-Control', 'no-store');
    try {
      await database.check();
      response.status(200).json({ status: 'ok' });
    } catch {
      response.status(503).json({ status: 'unavailable' });
    }
  });

  app.listen(port, host, (error) => {
    if (error) {
      console.error(`Could not listen on ${host}:${port}: ${error.message}`);
      database.close();
      process.exitCode = 1;
      return;
    }
    console.log(`Inventory server listening on ${host}:${port}`);
  });
} catch (error) {
  console.error(`Server startup failed: ${error.message}`);
  database?.close();
  process.exitCode = 1;
}
