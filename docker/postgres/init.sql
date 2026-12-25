-- docker/postgres/init.sql
-- Mounted at /docker-entrypoint-initdb.d/01-init-roles.sql in docker-compose.yml.
--
-- NON-PRODUCTION / LOCAL DEV & TEST ONLY:
-- Credentials below are strictly for ephemeral local Docker and CI test databases.
-- Never reuse these passwords in staging or production environments.
--
-- Idempotently provisions the least-privilege PostgreSQL 16 roles and ownership
-- expected by .env.example and server/migrations/001_init.sql:
--   - hariat_owner : DDL owner for database hariat_nav and schema public (MIGRATION_DATABASE_URL)
--   - hariat_app   : least-privilege DML runtime role (DATABASE_URL)

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'hariat_owner') THEN
    CREATE ROLE hariat_owner
      LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION
      PASSWORD 'hariat_owner_dev_only';
  ELSE
    ALTER ROLE hariat_owner
      WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION
      PASSWORD 'hariat_owner_dev_only';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'hariat_app') THEN
    CREATE ROLE hariat_app
      LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION
      PASSWORD 'hariat_app_dev_only';
  ELSE
    ALTER ROLE hariat_app
      WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION
      PASSWORD 'hariat_app_dev_only';
  END IF;
END
$$;

-- Transfer database ownership to hariat_owner and restrict CONNECT to expected roles.
ALTER DATABASE hariat_nav OWNER TO hariat_owner;
REVOKE ALL ON DATABASE hariat_nav FROM PUBLIC;
GRANT ALL ON DATABASE hariat_nav TO hariat_owner;
GRANT CONNECT ON DATABASE hariat_nav TO hariat_app;

-- Transfer public schema ownership to hariat_owner; runtime role gets USAGE only (no CREATE).
ALTER SCHEMA public OWNER TO hariat_owner;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO hariat_owner;
GRANT USAGE ON SCHEMA public TO hariat_app;

-- Grant DML on any existing tables/sequences (safe when re-run after migrations).
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hariat_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO hariat_app;

-- Automatically grant DML on future tables/sequences created by hariat_owner
-- (e.g., when applying server/migrations/001_init.sql via MIGRATION_DATABASE_URL).
ALTER DEFAULT PRIVILEGES FOR ROLE hariat_owner IN SCHEMA public
  REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE hariat_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO hariat_app;

ALTER DEFAULT PRIVILEGES FOR ROLE hariat_owner IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE hariat_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO hariat_app;
