CREATE TABLE IF NOT EXISTS cep_device_stats (
  device_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  user_id BIGINT UNSIGNED NOT NULL,
  state JSON NOT NULL,
  updated_ms BIGINT NOT NULL,
  KEY cep_stats_by_user (user_id),
  KEY cep_stats_by_time (updated_ms)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
