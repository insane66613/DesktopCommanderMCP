import os from 'node:os';

/** Runtime diagnostics only; never return process.env or command arguments. */
export interface EnvironmentInfoOptions {
  includeNetwork?: boolean;
  includePaths?: boolean;
  includeHardware?: boolean;
  includeRuntimeVersions?: boolean;
}

export function getEnvironmentInfo(options: EnvironmentInfoOptions = {}) {
  const memory = process.memoryUsage();
  const cpus = os.cpus();
  const regional = Intl.DateTimeFormat().resolvedOptions();
  const hardware = options.includeHardware ? {
    cpuModel: cpus[0]?.model ?? null,
    logicalProcessorCount: cpus.length,
    cpuSpeedMHzAverage: cpus.length
      ? Math.round(cpus.reduce((total, cpu) => total + cpu.speed, 0) / cpus.length)
      : null,
    cpuSample: cpus.slice(0, 32).map(cpu => ({ model: cpu.model, speedMHz: cpu.speed })),
    cpuSampleTruncated: cpus.length > 32,
    loadAverage: { supported: os.platform() !== 'win32', values: os.loadavg() },
  } : undefined;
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
      ...(options.includeRuntimeVersions ? { runtimeVersions: { ...process.versions } } : {}),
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
      cpuCount: cpus.length,
      ...(hardware ? { hardware } : {}),
      totalMemoryBytes: os.totalmem(),
      freeMemoryBytes: os.freemem(),
      uptimeSeconds: Math.floor(os.uptime()),
    },
    ...(interfaces ? { networkInterfaces: interfaces } : {}),
  };
}
