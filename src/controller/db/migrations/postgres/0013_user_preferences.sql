ALTER TABLE users ADD COLUMN network_unit text NOT NULL DEFAULT 'bits' CHECK (network_unit IN ('bits', 'bytes'));
ALTER TABLE users ADD COLUMN theme text NOT NULL DEFAULT 'system' CHECK (theme IN ('system', 'light', 'dark'));
ALTER TABLE users ADD COLUMN time_zone text;
ALTER TABLE users ADD COLUMN size_unit text NOT NULL DEFAULT 'binary' CHECK (size_unit IN ('binary', 'iec', 'decimal'));
ALTER TABLE users ADD COLUMN clock text NOT NULL DEFAULT '24h' CHECK (clock IN ('24h', '12h'));
ALTER TABLE users ADD COLUMN chart_range text NOT NULL DEFAULT '1h';
