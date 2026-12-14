-- Número de boleta pedido en el registro (único por persona).
ALTER TABLE colaboradores ADD COLUMN boleta TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_colaboradores_boleta ON colaboradores(boleta) WHERE boleta IS NOT NULL;
