#!/usr/bin/env node
// Standalone Windows SEA companion installer; never runs without an explicit action.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');

function fail(message) { process.stderr.write('SETUP_ERROR=' + message + '\n'); process.exitCode = 1; }
function parse(args) {
  const flags = new Set(['--install','--remove','--dry-run','--json','--help','--replace-existing']);
  const values = new Set(['--config','--binary']);
  const options = {};
  for (let index=0; index<args.length; index++) {
    const arg=args[index];
    if (!flags.has(arg) && !values.has(arg)) throw new Error('Unknown option: '+arg);
    if (Object.hasOwn(options,arg)) throw new Error('Duplicate option: '+arg);
    if (values.has(arg)) {
      const value=args[++index];
      if (!value || value.startsWith('--')) throw new Error('Missing value: '+arg);
      options[arg]=value;
    } else options[arg]=true;
  }
  if (!options['--help'] && Boolean(options['--install']) === Boolean(options['--remove'])) {
    throw new Error('Specify exactly one of --install or --remove');
  }
  if (options['--remove'] && options['--replace-existing']) {
    throw new Error('--replace-existing applies only to --install');
  }
  return options;
}
function usage() {
  process.stdout.write('Desktop Commander standalone Claude Desktop setup (Windows)\n' +
    'Usage: setup.exe --install|--remove [--replace-existing] [--dry-run] [--config PATH] [--binary EXE] [--json]\n' +
    'The companion desktop-commander.exe must exist; no npm or Node installation required.\n');
}
function resolveConfig(options) {
  const base=process.env.APPDATA;
  if (!options['--config'] && !base) throw new Error('APPDATA missing; pass --config');
  return path.resolve(options['--config'] || path.join(base,'Claude','claude_desktop_config.json'));
}
function resolveBinary(options, mustExist) {
  const expected=options['--binary'] || path.join(path.dirname(process.execPath),'desktop-commander.exe');
  const full=path.resolve(expected);
  if (mustExist && (!fs.existsSync(full) || !fs.statSync(full).isFile())) {
    throw new Error('Companion desktop-commander.exe not found: '+full);
  }
  return full;
}
function loadConfig(filename) {
  const stat=fs.lstatSync(filename,{throwIfNoEntry:false});
  if (!stat) return {value:{},existing:false,raw:null,stat:null};
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('Claude config is a link or nonregular file; pass the real target using --config');
  }
  const raw=fs.readFileSync(filename);
  const value=JSON.parse(raw.toString('utf8'));
  if (!value || typeof value!=='object' || Array.isArray(value)) {
    throw new Error('Claude config must be a JSON object');
  }
  if ('mcpServers' in value && (!value.mcpServers || typeof value.mcpServers!=='object' || Array.isArray(value.mcpServers))) {
    throw new Error('Claude mcpServers must be a JSON object');
  }
  return {value,existing:true,raw,stat};
}
function assertUnchanged(filename,original) {
  const stat=fs.lstatSync(filename,{throwIfNoEntry:false});
  if (!original.existing) {
    if (stat) throw new Error('Claude config created concurrently; refusing to overwrite');
    return;
  }
  if (!stat || stat.isSymbolicLink() || !stat.isFile() ||
      stat.dev!==original.stat.dev || stat.ino!==original.stat.ino ||
      stat.size!==original.stat.size || stat.mtimeMs!==original.stat.mtimeMs ||
      !fs.readFileSync(filename).equals(original.raw)) {
    throw new Error('Claude config changed concurrently; refusing to overwrite');
  }
}
function saveConfig(filename,value,original) {
  fs.mkdirSync(path.dirname(filename),{recursive:true});
  const temp=filename+'.deskcommand-'+crypto.randomUUID()+'.tmp';
  const lock=filename+'.deskcommand-setup.lock';
  let lockFD;
  try {
    // Serialize DeskCommand installer instances across independent processes.
    lockFD=fs.openSync(lock,'wx');
    fs.writeSync(lockFD,'pid='+process.pid+'\n');
    fs.writeFileSync(temp,JSON.stringify(value,null,2)+'\n',{flag:'wx'});
    if (original.existing) {
      fs.chmodSync(temp,original.stat.mode & 0o777);
      const backup=filename+'.deskcommand-backup-'+crypto.randomUUID()+'.json';
      fs.writeFileSync(backup,original.raw,{flag:'wx'});
    }
    // Atomic rename avoids partial JSON; byte/identity check detects prior edits.
    // A noncooperating writer can still race this final check: close other editors.
    assertUnchanged(filename,original);
    fs.renameSync(temp,filename);
  } catch (error) {
    try { fs.rmSync(temp,{force:true}); } catch {}
    if (error.code==='EEXIST' && lockFD===undefined) {
      throw new Error('Another DeskCommand setup instance holds the config lock: '+lock);
    }
    throw error;
  } finally {
    if (lockFD!==undefined) {
      fs.closeSync(lockFD);
      fs.rmSync(lock,{force:true});
    }
  }
}
function run(options) {
  const filename=resolveConfig(options);
  const action=options['--install']?'install':'remove';
  const binary=resolveBinary(options, action==='install');
  const original=loadConfig(filename);
  const config=original.value;
  const servers={...(config.mcpServers||{})};
  const previous=servers['desktop-commander'];
  let changed=false;
  if (action==='install') {
    const desired={command:binary,args:[]};
    if (!isDeepStrictEqual(previous,desired)) {
      if (previous!==undefined && !options['--replace-existing']) {
        throw new Error('Existing desktop-commander configuration differs; use --replace-existing explicitly');
      }
      servers['desktop-commander']=desired;changed=true;
    }
    config.mcpServers=servers;
  } else if(previous!==undefined) {
    // Do not remove another separately configured installation.
    if (!isDeepStrictEqual(previous,{command:binary,args:[]})) {
      throw new Error('Existing desktop-commander entry does not point to companion binary');
    }
    delete servers['desktop-commander'];config.mcpServers=servers;changed=true;
  }
  if (changed && !options['--dry-run']) saveConfig(filename,config,original);
  const result={action,changed,dryRun:Boolean(options['--dry-run']),configPath:filename,
    binaryPath:binary,hadConfig:original.existing};
  if (options['--json']) process.stdout.write(JSON.stringify(result)+'\n');
  else process.stdout.write('SETUP_RESULT='+JSON.stringify(result)+'\n');
}
module.exports={loadConfig,saveConfig,assertUnchanged};
if (require.main===module || require('node:sea').isSea()) {
  try {
    const options=parse(process.argv.slice(2));
    if (options['--help']) usage(); else run(options);
  } catch (error) { fail(error.message); }
}
