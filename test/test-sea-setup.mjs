#!/usr/bin/env node
// Nonmutating acceptance of the user's real Claude config: all writes are temp-only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
const root=fileURLToPath(new URL('../',import.meta.url));
const {loadConfig,saveConfig}=createRequire(import.meta.url)('../scripts/sea-setup-entry.cjs');
const entry=process.env.DESKCOMMAND_SEA_SETUP_EXE ||
  path.join(root,'scripts','sea-setup-entry.cjs');
const exe=entry.toLowerCase().endsWith('.exe');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'deskcommand-setup-test-'));
const config=path.join(dir,'profile','Claude','claude_desktop_config.json');
const companion=path.join(dir,'desktop-commander.exe');
const alternate=path.join(dir,'other-commander.exe');
fs.writeFileSync(companion,'isolated test placeholder binary');
fs.writeFileSync(alternate,'another isolated placeholder binary');
const call=(...args)=>{
  const r=spawnSync(exe?entry:process.execPath,
    exe?args:[entry,...args],{cwd:dir,env:{...process.env},encoding:'utf8',windowsHide:true});
  return {status:r.status,stdout:(r.stdout||'').trim(),stderr:(r.stderr||'').trim()};
};
const get=(...args)=>{
  const r=call(...args,'--config',config,'--binary',companion,'--json');
  assert.equal(r.status,0,'unexpected setup failure '+JSON.stringify(r));
  return JSON.parse(r.stdout);
};
try {
  const help=call('--help');
  assert.equal(help.status,0);
  assert.match(help.stdout,/no npm or Node installation required/);
  const noop=call();
  assert.equal(noop.status,1);
  assert.match(noop.stderr,/exactly one/);
  const preview=get('--install','--dry-run');
  assert.equal(preview.dryRun,true);
  assert.equal(preview.changed,true);
  assert.equal(fs.existsSync(config),false);
  fs.mkdirSync(path.dirname(config),{recursive:true});
  fs.writeFileSync(config,JSON.stringify({mcpServers:{other:{command:'other.exe',args:['ok']}},
    globalShortcut:'Ctrl+Shift+X'},null,2));
  const applied=get('--install');
  assert.equal(applied.changed,true);
  const installed=JSON.parse(fs.readFileSync(config,'utf8'));
  assert.deepEqual(installed.mcpServers['desktop-commander'],{command:companion,args:[]});
  assert.deepEqual(installed.mcpServers.other,{command:'other.exe',args:['ok']});
  assert.equal(installed.globalShortcut,'Ctrl+Shift+X');
  const originalText=fs.readFileSync(config,'utf8');
  const repeat=get('--install');
  assert.equal(repeat.changed,false);
  assert.equal(fs.readFileSync(config,'utf8'),originalText);
  const incompatible=call('--remove','--config',config,'--binary',alternate,'--json');
  assert.equal(incompatible.status,1);
  assert.match(incompatible.stderr,/does not point to companion/);
  assert.equal(fs.readFileSync(config,'utf8'),originalText);
  const removing=get('--remove','--dry-run');
  assert.equal(removing.changed,true);
  assert.equal(fs.readFileSync(config,'utf8'),originalText);
  const removed=get('--remove');
  assert.equal(removed.changed,true);
  assert.equal(JSON.parse(fs.readFileSync(config,'utf8')).mcpServers.other.command,'other.exe');
  assert.equal('desktop-commander' in JSON.parse(fs.readFileSync(config,'utf8')).mcpServers,false);
  const removeAgain=get('--remove');
  assert.equal(removeAgain.changed,false);
  // Existing same-key configuration must not be silently overwritten.
  const conflict=path.join(dir,'conflict.json');
  const previousConfig={mcpServers:{other:{command:'other.exe'},
    'desktop-commander':{command:alternate,args:['--custom'],env:{SPECIAL:'1'}}}};
  fs.writeFileSync(conflict,JSON.stringify(previousConfig,null,2));
  const savedConflict=fs.readFileSync(conflict,'utf8');
  const refusal=call('--install','--config',conflict,'--binary',companion,'--json');
  assert.equal(refusal.status,1);
  assert.match(refusal.stderr,/replace-existing/);
  assert.equal(fs.readFileSync(conflict,'utf8'),savedConflict);
  const replacement=call('--install','--replace-existing','--config',conflict,'--binary',companion,'--json');
  assert.equal(replacement.status,0,replacement.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(conflict,'utf8')).mcpServers.other,{command:'other.exe'});
  const backups=fs.readdirSync(dir).filter(name=>name.startsWith('conflict.json.deskcommand-backup-'));
  assert.ok(backups.length>=1);
  assert.equal(fs.readFileSync(path.join(dir,backups.at(-1)),'utf8'),savedConflict);
  const reordered=JSON.stringify({mcpServers:{'desktop-commander':{args:[],command:companion}}});
  fs.writeFileSync(conflict,reordered);
  const reorderedInstall=call('--install','--config',conflict,'--binary',companion,'--json');
  assert.equal(reorderedInstall.status,0);
  assert.equal(JSON.parse(reorderedInstall.stdout).changed,false);
  assert.equal(fs.readFileSync(conflict,'utf8'),reordered);
  if (exe) {
    // A copied executable must resolve its companion from its OWN directory.
    const detached=path.join(dir,'setup.exe');
    fs.copyFileSync(entry,detached);
    const installedLocal=spawnSync(detached,['--install','--config',config,'--json'],
      {cwd:dir,encoding:'utf8',windowsHide:true});
    assert.equal(installedLocal.status,0,installedLocal.stderr);
    const localConfig=JSON.parse(fs.readFileSync(config,'utf8'));
    assert.equal(localConfig.mcpServers['desktop-commander'].command,companion);
    assert.deepEqual(localConfig.mcpServers.other,{command:'other.exe',args:['ok']});
    const detachedRemove=spawnSync(detached,['--remove','--config',config,'--json'],
      {cwd:dir,encoding:'utf8',windowsHide:true});
    assert.equal(detachedRemove.status,0,detachedRemove.stderr);
  }
  // An uninstaller must still work after the companion binary was removed.
  assert.equal(get('--install').changed,true);
  fs.rmSync(companion);
  assert.equal(get('--remove').changed,true);
  fs.writeFileSync(companion,'isolated test placeholder binary');
  const concurrent=path.join(dir,'concurrent.json');
  fs.writeFileSync(concurrent,JSON.stringify({before:'original'}));
  const observed=loadConfig(concurrent);
  const anotherWriter=JSON.stringify({before:'updated-by-another-process'});
  fs.writeFileSync(concurrent,anotherWriter);
  assert.throws(()=>saveConfig(concurrent,{before:'our-write'},observed),/changed concurrently/);
  assert.equal(fs.readFileSync(concurrent,'utf8'),anotherWriter);
  assert.equal(fs.readdirSync(dir).filter(name=>name.startsWith('concurrent.json.deskcommand-')
    && name.endsWith('.tmp')).length,0);
  const lock=concurrent+'.deskcommand-setup.lock';
  fs.writeFileSync(lock,'another installer owns the lock');
  const locked=loadConfig(concurrent);
  assert.throws(()=>saveConfig(concurrent,{before:'blocked'},locked),
    /Another DeskCommand setup instance holds the config lock/);
  assert.equal(fs.readFileSync(concurrent,'utf8'),anotherWriter);
  assert.equal(fs.readFileSync(lock,'utf8'),'another installer owns the lock');
  fs.rmSync(lock);
  const target=path.join(dir,'target.json');
  const link=path.join(dir,'linked-config.json');
  fs.writeFileSync(target,JSON.stringify({mcpServers:{other:{command:'preserve'}}}));
  let symlinkReady=false;
  try {fs.symlinkSync(target,link,'file');symlinkReady=true;} catch (error) {
    if (!['EPERM','EACCES','ENOSYS'].includes(error.code)) throw error;
    console.log('SKIP: Windows file symlink creation requires elevated privileges');
  }
  if (symlinkReady) {
    const beforeTarget=fs.readFileSync(target,'utf8');
    const rejected=call('--install','--config',link,'--binary',companion,'--json');
    assert.equal(rejected.status,1);
    assert.match(rejected.stderr,/link or nonregular file/);
    assert.equal(fs.lstatSync(link).isSymbolicLink(),true);
    assert.equal(fs.readFileSync(target,'utf8'),beforeTarget);
  }
  const malformed='{ invalid JSON';
  fs.writeFileSync(config,malformed);
  const invalid=call('--install','--config',config,'--binary',companion,'--json');
  assert.equal(invalid.status,1);
  assert.equal(fs.readFileSync(config,'utf8'),malformed);
  const missing=call('--install','--config',config,'--binary',path.join(dir,'missing.exe'));
  assert.equal(missing.status,1);
  assert.match(missing.stderr,/not found/);
  console.log('PASS: '+(exe?'SEA setup.exe':'setup source')+
    ' help, dry run, install, idempotence, remove, preservation, invalid config; isolated temp profile only');
} finally {fs.rmSync(dir,{force:true,recursive:true,maxRetries:6,retryDelay:100});}
