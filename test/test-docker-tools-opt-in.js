/** Opt-in Docker tooling must not change the default stdio image. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const text = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
assert.match(text, /FROM node:lts-alpine/);
assert.match(text, /^ARG INSTALL_DOCKER_CLI=false$/m);
assert.match(text, /^RUN if \[ "\$INSTALL_DOCKER_CLI" = "true" \]; then apk add --no-cache docker-cli docker-cli-compose; fi$/m);
assert.match(text, /^WORKDIR \/usr\/src\/app$/m);
assert.match(text, /^RUN npm rebuild @vscode\/ripgrep$/m);
assert.match(text, /^RUN npm run build$/m);
assert.match(text, /^CMD \[ "node", "dist\/index.js" \]$/m);
assert.doesNotMatch(text, /\/Users\/|\/var\/run\/docker\.sock|LABEL io\.docker\.server\.metadata/);
assert.equal((text.match(/^ARG INSTALL_DOCKER_CLI=/gm) || []).length, 1);
console.log('PASS: Docker tooling is opt-in, default stdio image preserved');
