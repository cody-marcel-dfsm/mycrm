import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdir,writeFile,rm,realpath} from 'node:fs/promises';
import {join,relative} from 'node:path';
import {verifyPublishedPackage,readPublishedFile,assertPackageOwnedBinding} from '../scripts/marketplace-published-package.mjs';
import {workspace} from './helpers/fake-git.mjs';
// An in-process fake of the Git reads the published-package check makes: one checkout at `root`
// whose commit `commit` holds `files`. Unknown commands fail; every call is recorded. No
// repository is created (owner direction, Cody, 2026-12-10).
function fakeGit(root,commit,files){
 const calls=[];
 const git=async(args,{cwd,encoding}={})=>{
  calls.push(args);
  const inside=rel=>rel===''||(!rel.startsWith('..')&&!rel.startsWith('/'));
  if(!cwd||!inside(relative(root,cwd)))throw new Error('fatal: not a git repository');
  if(args.length===2&&args[0]==='rev-parse'&&args[1]==='--show-toplevel')return {stdout:root+'\n'};
  if(args[0]==='show'&&args.length===2){
   const [at,path]=args[1].split(/:(.*)/s);
   if(at!==commit||!(path in files))throw new Error(`fatal: path '${path}' does not exist in '${at}'`);
   return {stdout:encoding==='buffer'?Buffer.from(files[path]):files[path]};
  }
  if(args.slice(0,4).join(' ')==='ls-tree -r --name-only -z'&&args[5]==='--'){
   if(args[4]!==commit)throw new Error('fatal: not a tree object');
   const prefixes=args.slice(6);
   const listed=Object.keys(files).filter(path=>prefixes.some(prefix=>prefix==='.'||path===prefix||path.startsWith(prefix+'/'))).sort();
   return {stdout:listed.map(path=>path+'\0').join('')};
  }
  throw new Error(`unexpected git ${args.join(' ')}`);
 };
 return {git,calls};
}
const COMMIT='c'.repeat(40);
const written=async(dir,files)=>{for(const [name,text] of Object.entries(files)){await mkdir(join(dir,name,'..'),{recursive:true});await writeFile(join(dir,name),text);}};
const readOnly=calls=>assert.ok(calls.every(args=>['rev-parse','show','ls-tree'].includes(args[0])),'only Git reads');
test('publication evidence rejects ignored additions, altered bytes and untracked package roots',async t=>{
 const dir=await realpath(await workspace(t,'marketplace-publication'));
 // Committed: the package's one skill. On disk beside it: an ignored addition and an ignored package root.
 const {git,calls}=fakeGit(dir,COMMIT,{'.gitignore':'pkg/ignored/\nlocal-package/\n','pkg/skills/example/SKILL.md':'Published skill\n'});
 await written(dir,{'pkg/skills/example/SKILL.md':'Published skill\n'});
 const pkg=join(dir,'pkg');
 assert.match(await verifyPublishedPackage(pkg,COMMIT,{git}),/^[a-f0-9]{64}$/);
 await written(pkg,{'ignored/SKILL.md':'Unpublished addition'});
 await assert.rejects(verifyPublishedPackage(pkg,COMMIT,{git}),error=>error.acceptance_reason==='installed_package_not_published');
 await rm(join(pkg,'ignored'),{recursive:true});
 await writeFile(join(pkg,'skills/example/SKILL.md'),'Changed skill');
 await assert.rejects(readPublishedFile(pkg,COMMIT,'skills/example/SKILL.md',{git}),/Unpublished package bytes/);
 await written(dir,{'local-package/SKILL.md':'Ignored package'});
 await assert.rejects(verifyPublishedPackage(join(dir,'local-package'),COMMIT,{git}),error=>error.acceptance_reason==='installed_package_not_published');
 // A package outside the checkout has no published commit at all.
 await assert.rejects(verifyPublishedPackage(join(dir,'..'),COMMIT,{git}),error=>error.acceptance_reason==='installed_package_not_published');
 readOnly(calls);
});
test('equivalent manual BOS bindings and competing package owners fail provenance',()=>{
 const binding={url:'https://example.test/mcp'},owner='bos@fixture';
 assert.doesNotThrow(()=>assertPackageOwnedBinding({},[owner],owner,binding));
 assert.throws(()=>assertPackageOwnedBinding({'BOS-Platform':binding},[owner],owner,binding));
 assert.throws(()=>assertPackageOwnedBinding({manual:binding},[owner],owner,binding));
 assert.throws(()=>assertPackageOwnedBinding({},[owner,'other@fixture'],owner,binding));
 assert.throws(()=>assertPackageOwnedBinding({},['other@fixture'],owner,binding));
});

for (const withClients of [false, true]) test(`generated My CRM release proves published copy mapping ${withClients ? 'with client distributions' : 'for legacy releases'}`,async t=>{
 const {createHash}=await import('node:crypto');
 const hash=value=>createHash('sha256').update(value).digest('hex');
 const dir=await realpath(await workspace(t,'marketplace-publication'));
 {
  const clientFiles=withClients?['claude/plugins/my-crm','codex/plugins/my-crm','copilot/products/my-crm','gemini/extensions/my-crm','muse/plugins/my-crm'].map(root=>'clients/'+root+'/skills/example/SKILL.md'):[];
  // The committed generated source; dist/ is ignored and holds the built package on disk.
  const committed={'.gitignore':'dist/\n','package.json':JSON.stringify({name:'my-crm',version:'1.0.0'}),
   'plugins/my-crm/skills/example/SKILL.md':'Published skill\n','plugins/my-crm/skills/example-activity/SKILL.md':'Published activity\n'};
  for(const name of clientFiles)committed[name]='Published client skill\n';
  const commit=COMMIT,{git,calls}=fakeGit(dir,commit,committed);
  t.after(()=>readOnly(calls));
  const pkg=join(dir,'dist/my-crm');await mkdir(join(pkg,'skills/example'),{recursive:true});
  await writeFile(join(pkg,'skills/example/SKILL.md'),'Published skill\n');
  await mkdir(join(pkg,'skills/example-activity'),{recursive:true});
  await writeFile(join(pkg,'skills/example-activity/SKILL.md'),'Published activity\n');
  for(const name of clientFiles){await mkdir(join(pkg,name,'..'),{recursive:true});await writeFile(join(pkg,name),'Published client skill\n');}
  const inventory=[...clientFiles.map(path=>({path,sha256:hash('Published client skill\n')})),{path:'skills/example/SKILL.md',sha256:hash('Published skill\n')},{path:'skills/example-activity/SKILL.md',sha256:hash('Published activity\n')}];
  const clientPath='clients/codex/plugins/my-crm/skills/example/SKILL.md';
  const content=hash(inventory.map(row=>row.path+'\0'+row.sha256+'\n').join(''));
  const manifest={schema:'my-crm.release/v1',name:'my-crm',version:'1.0.0',files:inventory,content_sha256:content};
  await writeFile(join(pkg,'release-manifest.json'),JSON.stringify(manifest,null,2)+'\n');
  assert.equal(await verifyPublishedPackage(pkg,commit,{git}),content);
  assert.equal((await readPublishedFile(pkg,commit,'skills/example/SKILL.md',{git})).toString(),'Published skill\n');
  for(const clientPath of clientFiles){
   assert.equal((await readPublishedFile(pkg,commit,clientPath,{git})).toString(),'Published client skill\n');
   await writeFile(join(pkg,clientPath),'Altered client skill');
   await assert.rejects(verifyPublishedPackage(pkg,commit,{git}),error=>error.acceptance_reason==='installed_package_not_published');
   await rm(join(pkg,clientPath));
   await assert.rejects(verifyPublishedPackage(pkg,commit,{git}),error=>error.acceptance_reason==='installed_package_not_published');
   await writeFile(join(pkg,clientPath),'Published client skill\n');
  }
  await writeFile(join(pkg,'release-manifest.json'),JSON.stringify({...manifest,content_sha256:hash('tampered')},null,2)+'\n');
  await assert.rejects(verifyPublishedPackage(pkg,commit,{git}),error=>error.acceptance_reason==='installed_package_not_published');
  await writeFile(join(pkg,'release-manifest.json'),JSON.stringify(manifest,null,2)+'\n');
  await writeFile(join(pkg,'skills/example/extra.md'),'Unpublished');
  await assert.rejects(verifyPublishedPackage(pkg,commit,{git}),error=>error.acceptance_reason==='installed_package_not_published');
  await rm(join(pkg,'skills/example/extra.md'));
  await writeFile(join(pkg,'skills/example/SKILL.md'),'Unpublished mutation');
  await assert.rejects(verifyPublishedPackage(pkg,commit,{git}),error=>error.acceptance_reason==='installed_package_not_published');
 }
});
