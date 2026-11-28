// Runs before the bundled MCP entry; ordinary Node builds remain unaffected.
globalThis.__DESKCOMMAND_BUNDLED_MCP__ = true;
const __seaBundledUrl = require('node:url').pathToFileURL(__filename).href;
if (require('node:sea').isSea()) {
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const crypto = require('node:crypto');
  const asset = Buffer.from(require('node:sea').getAsset('ripgrep.exe'));
  const hash = crypto.createHash('sha256').update(asset).digest('hex');
  // Fresh process-private directory avoids cross-process cache replacements.
  const directory = fs.mkdtempSync(path.join(
    os.tmpdir(), 'deskcommand-sea-rg-' + hash + '-' + process.pid + '-'));
  const destination = path.join(directory, 'rg.exe');
  try {
    fs.writeFileSync(destination, asset, { flag: 'wx', mode: 0o755 });
    const written = crypto.createHash('sha256')
      .update(fs.readFileSync(destination)).digest('hex');
    if (written !== hash) throw new Error('Embedded ripgrep extraction mismatch');
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  process.once('exit', () => {
    try { fs.rmSync(directory, { recursive: true, force: true }); }
    catch { /* a child may still be draining; never hide its exit status */ }
  });
  process.env.PATH = directory + path.delimiter + (process.env.PATH || '');
}
