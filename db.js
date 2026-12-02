import pgPromise from 'pg-promise';

// Створює пул PostgreSQL із перевіреними параметрами середовища.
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
    // Перевіряє доступ до таблиці без читання її записів.
    check: () => db.none('SELECT 1 FROM public.equipment LIMIT 0'),
    // Повертає всі позиції за кодом у стабільному порядку.
    listEquipment: () => db.any(`
      SELECT product_code, inventory_name, description, photo_filename
      FROM public.equipment
      ORDER BY product_code
    `),
    // Шукає одну позицію за публічним кодом.
    findEquipment: (code) => db.oneOrNone(`
      SELECT product_code, inventory_name, description, photo_filename
      FROM public.equipment
      WHERE product_code = $1
    `, [code]),
    // Додає позицію та повертає запис для відповіді 201.
    createEquipment: ({ code, name, description, filename }) => db.one(`
      INSERT INTO public.equipment (product_code, inventory_name, description, photo_filename)
      VALUES ($1, $2, $3, $4)
      RETURNING product_code, inventory_name, description, photo_filename
    `, [code, name, description, filename]),
    // Змінює передані поля й підтримує очищення опису через null.
    updateEquipment: (code, fields) => db.oneOrNone(`
      UPDATE public.equipment
      SET inventory_name = COALESCE($2, inventory_name),
          description = CASE WHEN $3::boolean THEN $4::text ELSE description END
      WHERE product_code = $1
      RETURNING product_code, inventory_name, description, photo_filename
    `, [code, fields.inventory_name ?? null, Object.hasOwn(fields, 'description'), fields.description ?? null]),
    // Утримує блокування рядка протягом операції з фото.
    withEquipmentLock: (code, exclusive, operation) => db.tx(async (transaction) => {
      const lock = exclusive ? 'FOR UPDATE' : 'FOR SHARE';
      const item = await transaction.oneOrNone(`
        SELECT photo_filename FROM public.equipment WHERE product_code = $1 ${lock}
      `, [code]);
      return operation(item, {
        // Оновлює назву файла в межах поточної транзакції.
        setPhoto: (filename) => transaction.none(`
          UPDATE public.equipment SET photo_filename = $2 WHERE product_code = $1
        `, [code, filename]),
        // Видаляє заблокований запис у межах транзакції.
        deleteEquipment: () => transaction.none('DELETE FROM public.equipment WHERE product_code = $1', [code]),
      });
    }),
    // Закриває пул з’єднань.
    close: () => pgp.end(),
  };
}
