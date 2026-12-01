import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join, normalize, parse, sep } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Command, InvalidArgumentError } from 'commander';
import express from 'express';
import { connectDatabase } from './db.js';

const photosDirectory = fileURLToPath(new URL('./img', import.meta.url));
const searchForm = new URL('./frontend/SearchForm.html', import.meta.url);
const registerForm = new URL('./frontend/RegisterForm.html', import.meta.url);
const productCodePattern = /^[A-Z][0-9]{2}$/;
const htmlEntities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const photoLimit = 5 * 1024 * 1024;
const photoFormats = [
  { signature: Buffer.from([0xff, 0xd8, 0xff]), extension: 'jpg', mediaType: 'image/jpeg' },
  { signature: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), extension: 'png', mediaType: 'image/png' },
];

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

function unsupportedMedia(message = 'Unsupported request or photo format') {
  return new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', message);
}

function requireProductCode(code) {
  if (typeof code !== 'string' || !productCodePattern.test(code)) {
    throw invalidInput('Use a product code such as L01.');
  }
  return code;
}

function requireInventoryName(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw invalidInput('Inventory name is required.');
  }
  return value.trim();
}

function requireContentType(request, expected) {
  const contentType = request.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== expected) {
    throw unsupportedMedia(`Use ${expected}.`);
  }
}

function equipmentUpdate(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw invalidInput('Send a JSON object with an inventory_name or description.');
  }
  const keys = Object.keys(body);
  if (!keys.length || keys.some((key) => key !== 'inventory_name' && key !== 'description')) {
    throw invalidInput('Send only inventory_name and/or description.');
  }
  if (Object.hasOwn(body, 'inventory_name')) {
    body.inventory_name = requireInventoryName(body.inventory_name);
  }
  if (Object.hasOwn(body, 'description') && body.description !== null && typeof body.description !== 'string') {
    throw invalidInput('The description must be text or null.');
  }
  return body;
}

async function readMultipart(request) {
  requireContentType(request, 'multipart/form-data');
  const formRequest = new Request('http://localhost', {
    method: request.method,
    headers: { 'Content-Type': request.get('Content-Type') },
    body: Readable.toWeb(request),
    duplex: 'half',
  });
  try {
    return await formRequest.formData();
  } catch {
    throw invalidInput('Invalid multipart form data.');
  }
}

function formField(form, name) {
  const fields = form.getAll(name);
  if (fields.length > 1) {
    throw invalidInput(`Send only one ${name} field.`);
  }
  return fields[0];
}

function photoFormat(buffer) {
  return photoFormats.find(({ signature }) => buffer.subarray(0, signature.length).equals(signature));
}

async function readUpload(form, required = false) {
  const file = formField(form, 'photo');
  if (file === undefined || (file instanceof File && file.name === '' && file.size === 0)) {
    if (required) {
      throw invalidInput('A photo file is required.');
    }
    return;
  }
  if (!(file instanceof File)) {
    throw invalidInput('The photo field must contain a file.');
  }
  if (file.size > photoLimit) {
    throw new ApiError(413, 'PHOTO_TOO_LARGE', 'Photo exceeds 5 MiB');
  }
  const buffer = Buffer.from(await file.arrayBuffer());
  const format = photoFormat(buffer);
  if (!format) {
    throw unsupportedMedia('Upload a JPEG or PNG photo.');
  }
  return { buffer, extension: format.extension };
}

async function removePhoto(directory, filename) {
  if (filename) {
    await rm(join(directory, filename), { force: true });
  }
}

async function writePhoto(directory, { buffer, extension }) {
  const filename = `${randomUUID()}.${extension}`;
  try {
    await writeFile(join(directory, filename), buffer, { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') {
      await removePhoto(directory, filename);
    }
    throw error;
  }
  return filename;
}

async function loadPhoto(directory, filename) {
  if (!filename) {
    throw notFound('Photo not found.');
  }
  try {
    const buffer = await readFile(join(directory, filename));
    const format = photoFormat(buffer);
    if (!format) {
      throw new Error('Stored photo has an invalid format.');
    }
    return { buffer, mediaType: format.mediaType };
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw notFound('Photo not found.');
    }
    throw error;
  }
}

async function replacePhoto(database, directory, code, upload) {
  let filename;
  let previousFilename;
  try {
    await database.withEquipmentLock(code, true, async (item, transaction) => {
      if (!item) {
        throw notFound('Equipment not found.');
      }
      previousFilename = item.photo_filename;
      filename = await writePhoto(directory, upload);
      await transaction.setPhoto(filename);
    });
  } catch (error) {
    await removePhoto(directory, filename);
    throw error;
  }
  await removePhoto(directory, previousFilename);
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
  app.enable('case sensitive routing');
  app.enable('strict routing');
  const parseJson = express.json({ limit: Infinity });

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
  }).patch((request, _response, next) => {
    requireProductCode(request.params.id);
    requireContentType(request, 'application/json');
    next();
  }, parseJson, async (request, response) => {
    const item = await database.updateEquipment(request.params.id, equipmentUpdate(request.body));
    if (!item) {
      throw notFound('Equipment not found.');
    }
    response.json(equipmentJson(item));
  }).delete(async (request, response) => {
    const code = requireProductCode(request.params.id);
    const filename = await database.withEquipmentLock(code, true, async (item, transaction) => {
      if (!item) {
        throw notFound('Equipment not found.');
      }
      await transaction.deleteEquipment();
      return item.photo_filename;
    });
    await removePhoto(photos, filename);
    response.status(204).end();
  }).all(methodNotAllowed(['GET', 'HEAD', 'PATCH', 'DELETE']));

  app.route('/equipment/:id/photo').get(async (request, response) => {
    const code = requireProductCode(request.params.id);
    const photo = await database.withEquipmentLock(code, false, async (item) => {
      if (!item) {
        throw notFound('Equipment not found.');
      }
      return loadPhoto(photos, item.photo_filename);
    });
    response.type(photo.mediaType).send(photo.buffer);
  }).put(async (request, response) => {
    const code = requireProductCode(request.params.id);
    const upload = await readUpload(await readMultipart(request), true);
    await replacePhoto(database, photos, code, upload);
    response.status(204).end();
  }).all(methodNotAllowed(['GET', 'HEAD', 'PUT']));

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

  app.route('/register').get(async (_request, response) => {
    response.type('html').send(await readFile(registerForm, 'utf8'));
  }).post(async (request, response) => {
    const form = await readMultipart(request);
    const code = requireProductCode(formField(form, 'product_code'));
    const name = requireInventoryName(formField(form, 'inventory_name'));
    const description = formField(form, 'description') ?? null;
    if (description !== null && typeof description !== 'string') {
      throw invalidInput('The description must be text.');
    }
    const upload = await readUpload(form);
    const filename = upload ? await writePhoto(photos, upload) : null;
    let item;
    try {
      item = await database.createEquipment({ code, name, description, filename });
    } catch (error) {
      await removePhoto(photos, filename);
      if (error.code === '23505' && error.constraint === 'equipment_product_code_unique') {
        throw new ApiError(409, 'DUPLICATE_CODE', 'Product code already exists');
      }
      throw error;
    }
    response.status(201).location(`/equipment/${code}`).json(equipmentJson(item));
  }).all(methodNotAllowed(['GET', 'HEAD', 'POST']));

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
    if (['entity.parse.failed', 'request.aborted', 'request.size.invalid'].includes(error.type)) {
      error = invalidInput('Invalid JSON request body.');
    }
    if (['charset.unsupported', 'encoding.unsupported'].includes(error.type)) {
      error = unsupportedMedia('Unsupported JSON charset or content encoding.');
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
