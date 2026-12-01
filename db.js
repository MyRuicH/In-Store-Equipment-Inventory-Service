import pgPromise from 'pg-promise';

export function connectDatabase(env) {
  const required = ['DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD'];
  for (const name of required) {
    if (!env[name]) {
      throw new Error(`Missing environment variable ${name}.`);
    }
  }

  const port = Number(env.DB_PORT);
  if (!/^\d+$/.test(env.DB_PORT) || port < 1 || port > 65535) {
    throw new Error('DB_PORT must be an integer from 1 to 65535.');
  }

  const pgp = pgPromise();
  const db = pgp({
    host: env.DB_HOST,
    port,
    database: env.DB_NAME,
    user: env.DB_USER,
    password: env.DB_PASSWORD,
    connectionTimeoutMillis: 2000,
    query_timeout: 2000,
  });

  return {
    check: () => db.none('SELECT 1 FROM public.equipment LIMIT 0'),
    listEquipment: () => db.any(`
      SELECT product_code, inventory_name, description, photo_filename
      FROM public.equipment
      ORDER BY product_code
    `),
    findEquipment: (code) => db.oneOrNone(`
      SELECT product_code, inventory_name, description, photo_filename
      FROM public.equipment
      WHERE product_code = $1
    `, [code]),
    createEquipment: ({ code, name, description, filename }) => db.one(`
      INSERT INTO public.equipment (product_code, inventory_name, description, photo_filename)
      VALUES ($1, $2, $3, $4)
      RETURNING product_code, inventory_name, description, photo_filename
    `, [code, name, description, filename]),
    close: () => pgp.end(),
  };
}
