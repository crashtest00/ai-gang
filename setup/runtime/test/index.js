// The runtime's test suite: node --test setup/runtime/test/index.js
//
// support.js, which each file imports, puts the init program's stand-in
// first on PATH, which every turn of every file here runs under.
import './cancel.test.js';
import './launch.test.js';
import './core-client.test.js';
import './thread-dir.test.js';
import './loop.test.js';
import './runtime.test.js';
import './sides.test.js';
import './tool-results.test.js';
import './checkout.test.js';
import './trees.test.js';
import './verifier-user.test.js';
import './engine.test.js';
