import os from 'node:os';

/** Runtime diagnostics only; never return process.env or command arguments. */
export interface EnvironmentInfoOptions {
  includeNetwork?: boolean;
  includePaths?: boolean;
}

export function getEnvironmentInfo(options: EnvironmentInfoOptions = {}) {
  const memory = process.memoryUsage();
  const regional = Intl.DateTimeFormat().resolvedOptions();
  const interfaces = options.includeNetwork
    ? Object.entries(os.networkInterfaces()).slice(0, 32).flatMap(([name, addresses]) =>
        (addresses ?? []).slice(0, 8).map(address => ({
          name, family: address.family, address: address.address,
          internal: address.internal,
        })))
    : undefined;

  return {
    capturedAt: new Date().toISOString(),
    runtime: {
      locale: regional.locale,
      timeZone: regional.timeZone ?? null,
    },
    process: {
      pid: process.pid,
      parentPid: process.ppid,
      ...(options.includePaths ? { executablePath: process.execPath } : {}),
      uptimeSeconds: Math.floor(process.uptime()),
      cwd: process.cwd(),
      nodeVersion: process.version,
      memoryBytes: {
        rss: memory.rss, heapUsed: memory.heapUsed,
        heapTotal: memory.heapTotal, external: memory.external,
      },
    },
    system: {
      platform: os.platform(),
      architecture: os.arch(),
      osType: os.type(),
      endianness: os.endianness(),
      ...(options.includePaths ? {
        temporaryDirectory: os.tmpdir(),
        homeDirectory: os.homedir(),
      } : {}),
      release: os.release(),
      hostname: os.hostname(),
      cpuCount: os.cpus().length,
      totalMemoryBytes: os.totalmem(),
      freeMemoryBytes: os.freemem(),
      uptimeSeconds: Math.floor(os.uptime()),
    },
    ...(interfaces ? { networkInterfaces: interfaces } : {}),
  };
}
