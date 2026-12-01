import { mkdir, readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { normalize, parse, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command, InvalidArgumentError } from 'commander';
import express from 'express';
import { connectDatabase } from './db.js';

const photosDirectory = fileURLToPath(new URL('./img', import.meta.url));
const searchForm = new URL('./frontend/SearchForm.html', import.meta.url);
const productCodePattern = /^[A-Z][0-9]{2}$/;
const htmlEntities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function invalidInput(message) {
  return new ApiError(400, 'INVALID_INPUT', message);
}

function notFound(message = 'Resource not found') {
  return new ApiError(404, 'NOT_FOUND', message);
}

function requireProductCode(code) {
  if (typeof code !== 'string' || !productCodePattern.test(code)) {
    throw invalidInput('Use a product code such as L01.');
  }
  return code;
}

function equipmentJson({ product_code, inventory_name, description, photo_filename }) {
  return {
    product_code,
    inventory_name,
    description,
    photo_url: photo_filename ? `/equipment/${product_code}/photo` : null,
  };
}

async function requireEquipment(database, code) {
  const equipment = await database.findEquipment(code);
  if (!equipment) {
    throw notFound('Equipment not found.');
  }
  return equipment;
}

function methodNotAllowed(methods) {
  return (_request, response) => {
    response.set('Allow', methods.join(', '));
    throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not supported for this path');
  };
}

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (character) => htmlEntities[character]);
}

async function searchResult(database, { id, includePhoto }) {
  if (id === undefined && includePhoto === undefined) {
    return '';
  }
  if (includePhoto !== undefined && includePhoto !== 'on') {
    throw invalidInput('Use includePhoto=on or omit it.');
  }

  const code = requireProductCode(id);
  const item = equipmentJson(await requireEquipment(database, code));
  const description = item.description ?? 'No description provided.';
  const photo = includePhoto === 'on' && item.photo_url
    ? `<p><a href="${escapeHtml(item.photo_url)}">View photo</a></p>`
    : '';

  return `<section aria-labelledby="search-result">
    <h2 id="search-result">${escapeHtml(item.inventory_name)} (${item.product_code})</h2>
    <p>${escapeHtml(description)}</p>
    ${photo}
  </section>`;
}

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
  app.route('/health').get(async (_request, response) => {
    response.set('Cache-Control', 'no-store');
    try {
      await database.check();
      response.status(200).json({ status: 'ok' });
    } catch {
      response.status(503).json({ status: 'unavailable' });
    }
  }).all(methodNotAllowed(['GET', 'HEAD']));

  app.route('/equipment').get(async (_request, response) => {
    const equipment = await database.listEquipment();
    response.json(equipment.map(equipmentJson));
  }).all(methodNotAllowed(['GET', 'HEAD']));

  const equipmentRoute = app.route('/equipment/:id');
  equipmentRoute.get(async (request, response) => {
    const code = requireProductCode(request.params.id);
    response.json(equipmentJson(await requireEquipment(database, code)));
  }).all(methodNotAllowed(['GET', 'HEAD']));

  app.route('/search').get(async (request, response) => {
    const form = await readFile(searchForm, 'utf8');
    let result;
    try {
      result = await searchResult(database, request.query);
    } catch (error) {
      if (!(error instanceof ApiError)) {
        throw error;
      }
      response.status(error.status);
      result = `<p role="alert">${escapeHtml(error.message)}</p>`;
    }
    response.type('html').send(form.replace('<!-- search result -->', () => result));
  }).all(methodNotAllowed(['GET', 'HEAD']));

  app.use(() => {
    throw notFound();
  });

  app.use((error, _request, response, next) => {
    if (response.headersSent) {
      return next(error);
    }
    if (error instanceof URIError && error.status === 400) {
      error = invalidInput('Invalid URL parameter.');
    }
    if (error instanceof ApiError) {
      const { status, code, message } = error;
      return response.status(status).json({ error: { code, message } });
    }
    console.error(error);
    return response.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
    });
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
