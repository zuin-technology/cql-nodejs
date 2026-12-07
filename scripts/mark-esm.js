'use strict';

/**
 * lib/esm/ holds ES modules but the package is CommonJS ("type": "commonjs"),
 * so mark that directory as ESM for Node and TypeScript. Bundlers read
 * sideEffects from the nearest package.json, so repeat it here.
 */
const fs = require('fs');
const path = require('path');

fs.writeFileSync(path.join(__dirname, '..', 'lib', 'esm', 'package.json'), '{\n  "type": "module",\n  "sideEffects": false\n}\n');
