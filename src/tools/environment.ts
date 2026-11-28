import os from 'node:os';

/** Bounded, opt-in process diagnostics; environment values are never included. */
export interface EnvironmentInfoOptions {
  includeNetwork?: boolean;
  includePaths?: boolean;
  includeHardware?: boolean;
  includeRuntimeVersions?: boolean;
  includeProcessArguments?: boolean;
  includeUserInfo?: boolean;
  includeEnvironmentVariableNames?: boolean;
}

export function getEnvironmentInfo(options: EnvironmentInfoOptions = {}) {
  const boundArgs = (values: string[]) => ({
    values: values.slice(0, 16).map(value => value.slice(0, 256)),
    truncated: values.length > 16 || values.some(value => value.length > 256),
  });
  const memory = process.memoryUsage();
  const cpus = os.cpus();
  const regional = Intl.DateTimeFormat().resolvedOptions();
  const variableKeys = options.includeEnvironmentVariableNames ? Object.keys(process.env).sort() : null;
  const processArguments = options.includeProcessArguments ? {
    argv: boundArgs(process.argv), execArgv: boundArgs(process.execArgv),
  } : null;
  let optionalUserInfo: { username: string; uid: number; gid: number; shell: string | null } | { available: false } | null = null;
  if (options.includeUserInfo) {
    try {
      const user = os.userInfo();
      optionalUserInfo = { username: user.username, uid: user.uid, gid: user.gid, shell: user.shell };
    } catch {
      optionalUserInfo = { available: false };
    }
  }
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
      ...(processArguments ? {
        argv: processArguments.argv.values,
        execArgv: processArguments.execArgv.values,
        argumentsTruncated: processArguments.argv.truncated || processArguments.execArgv.truncated,
        title: process.title,
      } : {}),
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
      ...(optionalUserInfo ? { userInfo: optionalUserInfo } : {}),
      totalMemoryBytes: os.totalmem(),
      freeMemoryBytes: os.freemem(),
      uptimeSeconds: Math.floor(os.uptime()),
    },
    ...(interfaces ? { networkInterfaces: interfaces } : {}),
    ...(variableKeys ? {
      environmentVariableNames: variableKeys.slice(0, 128),
      environmentVariableNamesTruncated: variableKeys.length > 128,
    } : {}),
  };
}
