'use strict';
if(!process.env.TEST_DATABASE_URL){
  console.error('Set TEST_DATABASE_URL to an isolated PostgreSQL test database. No tests were run.');
  process.exitCode=1;
} else {
  // Loading node:test directly avoids spawning a separate executable and
  // works on hosts where the test runner's child executable is restricted.
  require('../test/postgres-finance.test');
}
