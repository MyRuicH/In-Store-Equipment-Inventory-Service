CREATE TABLE IF NOT EXISTS public.equipment (
    product_id serial PRIMARY KEY,
    product_code text NOT NULL,
    inventory_name text NOT NULL,
    description text,
    photo_filename text,
    CONSTRAINT equipment_product_code_unique UNIQUE (product_code),
    CONSTRAINT equipment_product_code_format
        CHECK (product_code COLLATE "C" ~ '^[A-Z][0-9]{2}$'),
    CONSTRAINT equipment_name_not_blank
        CHECK (inventory_name ~ '[^[:space:]]')
);
