'use strict';
// Post hook of the `setup-ci/buck2` action: `packcache post` saves the cache and stops the daemons.
const { execFileSync } = require('node:child_process');
const bin = process.env.STATE_packcache_bin;
if (bin) execFileSync(bin, ['post'], { stdio: 'inherit' });
