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
// Сигнатури JPEG і PNG визначають тип незалежно від розширення файла.
const photoFormats = [
  { signature: Buffer.from([0xff, 0xd8, 0xff]), extension: 'jpg', mediaType: 'image/jpeg' },
  { signature: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), extension: 'png', mediaType: 'image/png' },
];

class ApiError extends Error {
  // Зберігає HTTP-статус і код помилки для відповіді API.
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// Створює помилку для некоректних вхідних даних.
function invalidInput(message) {
  return new ApiError(400, 'INVALID_INPUT', message);
}

// Створює помилку для відсутнього ресурсу.
function notFound(message = 'Resource not found') {
  return new ApiError(404, 'NOT_FOUND', message);
}

// Створює помилку для непідтримуваного формату.
function unsupportedMedia(message = 'Unsupported request or photo format') {
  return new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', message);
}

// Перевіряє формат коду позиції.
function requireProductCode(code) {
  if (typeof code !== 'string' || !productCodePattern.test(code)) {
    throw invalidInput('Use a product code such as L01.');
  }
  return code;
}

// Обрізає пробіли і відхиляє порожню назву.
function requireInventoryName(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw invalidInput('Inventory name is required.');
  }
  return value.trim();
}

// Порівнює тип запиту без параметрів заголовка.
function requireContentType(request, expected) {
  const contentType = request.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== expected) {
    throw unsupportedMedia(`Use ${expected}.`);
  }
}

// Перевіряє поля PATCH і зберігає різницю між пропущеним описом та null.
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

// Перетворює потік Express на FormData засобами Node.js.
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

// Повертає одне значення поля і відхиляє дублікати.
function formField(form, name) {
  const fields = form.getAll(name);
  if (fields.length > 1) {
    throw invalidInput(`Send only one ${name} field.`);
  }
  return fields[0];
}

// Визначає формат за сигнатурою байтів.
function photoFormat(buffer) {
  return photoFormats.find(({ signature }) => buffer.subarray(0, signature.length).equals(signature));
}

// Перевіряє наявність, розмір і формат фото та повертає Buffer.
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

// Прибирає файл, якщо його назва записана в БД.
async function removePhoto(directory, filename) {
  if (filename) {
    await rm(join(directory, filename), { force: true });
  }
}

// Записує фото під унікальною назвою без перезапису наявного файла.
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

// Читає збережене фото та визначає тип відповіді за його вмістом.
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

// Змінює посилання в транзакції й видаляє старий файл після її успіху.
async function replacePhoto(database, directory, code, upload) {
  let filename;
  let previousFilename;
  try {
    await database.withEquipmentLock(code, true, async (item, transaction) => {
      previousFilename = requireEquipment(item).photo_filename;
      filename = await writePhoto(directory, upload);
      await transaction.setPhoto(filename);
    });
  } catch (error) {
    await removePhoto(directory, filename);
    throw error;
  }
  await removePhoto(directory, previousFilename);
}

// Перетворює рядок БД на публічний JSON позиції.
function equipmentJson({ product_code, inventory_name, description, photo_filename }) {
  return {
    product_code,
    inventory_name,
    description,
    photo_url: photo_filename ? `/equipment/${product_code}/photo` : null,
  };
}

// Повертає знайдену позицію або формує 404.
function requireEquipment(equipment) {
  if (!equipment) {
    throw notFound('Equipment not found.');
  }
  return equipment;
}

// Створює обробник 405 із заголовком Allow.
function methodNotAllowed(methods) {
  return (_request, response) => {
    response.set('Allow', methods.join(', '));
    throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not supported for this path');
  };
}

// Екранує символи, що мають спеціальне значення в HTML.
function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (character) => htmlEntities[character]);
}

// Формує HTML результату пошуку з посиланням на фото за запитом.
async function searchResult(database, { id, includePhoto }) {
  if (id === undefined && includePhoto === undefined) {
    return '';
  }
  if (includePhoto !== undefined && includePhoto !== 'on') {
    throw invalidInput('Use includePhoto=on or omit it.');
  }

  const code = requireProductCode(id);
  const item = equipmentJson(requireEquipment(await database.findEquipment(code)));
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

// Збирає автономну сторінку Swagger UI зі специфікації та встановлених ресурсів.
async function buildDocumentation() {
  const directory = new URL('.', import.meta.resolve('swagger-ui-dist/package.json'));
  const [spec, css, bundle, icon] = await Promise.all([
    readFile(new URL('./openapi.yaml', import.meta.url), 'utf8'),
    readFile(new URL('swagger-ui.css', directory), 'utf8'),
    readFile(new URL('swagger-ui-bundle.js', directory), 'utf8'),
    readFile(new URL('favicon-32x32.png', directory)),
  ]);
  const style = css.replace(/\/\*# sourceMappingURL=.*?\*\//g, '');
  const script = bundle.replace(/<\/script/gi, '<\\/script');
  const yaml = JSON.stringify(spec).replaceAll('<', '\\u003c');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Inventory Service API</title>
  <link rel="icon" href="data:image/png;base64,${icon.toString('base64')}">
  <style>body { margin: 0; } ${style}</style>
</head>
<body>
  <div id="swagger-ui"></div>
  <script>${script}</script>
  <script>
    const ui = SwaggerUIBundle({ dom_id: '#swagger-ui', validatorUrl: null });
    // Swagger UI використовує URL документа як базу для відносних адрес API.
    ui.specActions.updateUrl(window.location.href);
    ui.specActions.updateSpec(${yaml});
    ui.specActions.updateLoadingStatus('success');
  </script>
</body>
</html>`;
}

// Commander перевіряє адресу, порт і шлях до каталогу img.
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

  // Створюємо сервер після перевірки каталогу і підключення до БД.
  const app = express();
  app.enable('case sensitive routing');
  app.enable('strict routing');
  // JSON розбирається лише для PATCH після перевірки Content-Type.
  const parseJson = express.json({ limit: Infinity });

  // Перевірка доступності таблиці виконується для кожного запиту.
  app.route('/health').get(async (_request, response) => {
    response.set('Cache-Control', 'no-store');
    try {
      await database.check();
      response.status(200).json({ status: 'ok' });
    } catch {
      response.status(503).json({ status: 'unavailable' });
    }
  }).all(methodNotAllowed(['GET', 'HEAD']));

  // Повертаємо список позицій у форматі API.
  app.route('/equipment').get(async (_request, response) => {
    const equipment = await database.listEquipment();
    response.json(equipment.map(equipmentJson));
  }).all(methodNotAllowed(['GET', 'HEAD']));

  // Читання, часткове оновлення та видалення окремої позиції.
  const equipmentRoute = app.route('/equipment/:id');
  equipmentRoute.get(async (request, response) => {
    const code = requireProductCode(request.params.id);
    response.json(equipmentJson(requireEquipment(await database.findEquipment(code))));
  }).patch((request, _response, next) => {
    requireProductCode(request.params.id);
    requireContentType(request, 'application/json');
    next();
  }, parseJson, async (request, response) => {
    const item = await database.updateEquipment(request.params.id, equipmentUpdate(request.body));
    response.json(equipmentJson(requireEquipment(item)));
  }).delete(async (request, response) => {
    const code = requireProductCode(request.params.id);
    // Файл можна видалити після підтвердження транзакції видалення позиції.
    const filename = await database.withEquipmentLock(code, true, async (item, transaction) => {
      const { photo_filename } = requireEquipment(item);
      await transaction.deleteEquipment();
      return photo_filename;
    });
    await removePhoto(photos, filename);
    response.status(204).end();
  }).all(methodNotAllowed(['GET', 'HEAD', 'PATCH', 'DELETE']));

  // Блокування рядка захищає читання фото під час його заміни або видалення.
  app.route('/equipment/:id/photo').get(async (request, response) => {
    const code = requireProductCode(request.params.id);
    const photo = await database.withEquipmentLock(code, false, (item) =>
      loadPhoto(photos, requireEquipment(item).photo_filename));
    response.type(photo.mediaType).send(photo.buffer);
  }).put(async (request, response) => {
    const code = requireProductCode(request.params.id);
    const upload = await readUpload(await readMultipart(request), true);
    await replacePhoto(database, photos, code, upload);
    response.status(204).end();
  }).all(methodNotAllowed(['GET', 'HEAD', 'PUT']));

  // Вставляємо результат або повідомлення про помилку у форму пошуку.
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

  // Віддаємо форму і приймаємо multipart-запит для створення позиції.
  app.route('/register').get(async (_request, response) => {
    const form = await readFile(registerForm, 'utf8');
    response.type('html').send(form);
  }).post(async (request, response) => {
    const form = await readMultipart(request);
    const code = requireProductCode(formField(form, 'product_code'));
    const name = requireInventoryName(formField(form, 'inventory_name'));
    const description = formField(form, 'description') ?? null;
    if (description !== null && typeof description !== 'string') {
      throw invalidInput('The description must be text.');
    }
    // Якщо INSERT не вдасться, видаляємо щойно записаний файл.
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

  // Express використовує GET для HEAD і прибирає тіло відповіді.
  let documentation;
  app.route('/docs').get(async (_request, response) => {
    documentation ??= await buildDocumentation();
    response.type('html').send(documentation);
  }).all(methodNotAllowed(['GET', 'HEAD']));

  // Невідомі шляхи потрапляють сюди після всіх оголошених маршрутів.
  app.use(() => {
    throw notFound();
  });

  // Відображаємо помилки маршрутизації, парсингу та API в узгодженому JSON.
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

  // Починаємо приймати запити та закриваємо пул у разі помилки запуску.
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
