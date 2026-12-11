// Task 23: databases. The clients are split by server (db-postgres.ts, db-mysql.ts, db-redis.ts) around the shared db-state.ts.
import { register } from '../shell/registry';
import { mysqlMain, secureInstallMain } from './db-mysql';
import { pgToolMain, psqlMain } from './db-postgres';
import { redisCliMain } from './db-redis';

const PG = 'postgresql-client-16';
register('psql', psqlMain, { pkg: PG });
for (const t of ['createdb', 'createuser', 'dropdb', 'dropuser'] as const) register(t, (ctx) => pgToolMain(ctx, t), { pkg: PG });
register('mysql', mysqlMain, { pkg: 'mysql-client-core-8.0' });
register('mysql_secure_installation', secureInstallMain, { pkg: 'mysql-server-core-8.0' });
register('redis-cli', redisCliMain, { pkg: 'redis-tools' });

// The listeners 5432, 3306 and 6379 are derived from the units wherever they are read (ss, docker port checks): see syncDbListeners.
