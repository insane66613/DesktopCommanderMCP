import { fileURLToPath } from 'node:url';

/** Preserve the historic direct device/bin launch rules under ordinary ESM.
 * A single-file MCP bundle must explicitly identify itself so imported
 * remote-device code never starts an additional device process.
 */
export function shouldStartRemoteDevice(
  moduleUrl: string,
  entryArg: string | undefined,
  bundledMcp: boolean,
): boolean {
  if (bundledMcp || !entryArg) return false;
  return moduleUrl === `file://${entryArg}` ||
    fileURLToPath(moduleUrl) === entryArg ||
    entryArg.endsWith('desktop-commander-device') ||
    entryArg.endsWith('desktop-commander-device.js');
}
