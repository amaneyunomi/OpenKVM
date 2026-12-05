\set ON_ERROR_STOP on
\getenv app_password OPENKVM_DB_PASSWORD
CREATE ROLE openkvm LOGIN PASSWORD :'app_password';
ALTER DATABASE openkvm OWNER TO openkvm;
SET ROLE openkvm;
\i /opt/openkvm/init.sql
