import {createHash} from 'node:crypto';
import {rename} from 'node:fs/promises';
import {join} from 'node:path';
import {ClientError,EXIT} from './errors.mjs';
import {runProtectedHelper} from './credentials.mjs';

const refused=()=>new ClientError('codex_metadata_unsupported','Codex configuration protection could not be verified (different owner, explicit or protected ACL entries, extended attributes, special attributes or flags, or an unavailable native inspection helper). Configure the entry manually in Codex settings; no configuration was changed.',EXIT.remote);
const unsupported=()=>new ClientError('codex_platform_unsupported','Automatic Codex configuration supports Windows and macOS only. On Linux, add the linebridge mcp entry manually in Codex settings; no configuration was changed.',EXIT.remote);
const signature=value=>createHash('sha256').update(value).digest('hex');

// Input paths and descriptors use a private pipe, never shell interpolation.
// Refuse custom ACLs/attributes even though ReplaceFile supports many of them;
// this first integration does not claim native validation of those cases.
// Owner, DACL and attributes are inspected without -Audit: reading audit entries
// needs SeSecurityPrivilege, which standard (non-elevated) users never hold.
// PowerShell turns $null into "" for a [string] argument; pass a real null backup.
const WINDOWS = `$ErrorActionPreference='Stop'; try {
  $i=ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())));
  $acl=Get-Acl -LiteralPath $i.file;
  $owner=$acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value;
  $me=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;
  $attrs=[int][System.IO.File]::GetAttributes($i.file);
  if($owner -ne $me -or $acl.AreAccessRulesProtected -or -not $acl.AreAccessRulesCanonical -or @($acl.Access | Where-Object { -not $_.IsInherited }).Count -gt 0 -or ($attrs -band (-bnot 160)) -ne 0) { exit 2 }
  $descriptor=$acl.Sddl;
  if($i.op -eq 'inspect') { [Console]::Out.Write((@{descriptor=$descriptor;attributes=$attrs} | ConvertTo-Json -Compress)); exit 0 }
  if($descriptor -cne $i.descriptor -or $attrs -ne $i.attributes) { exit 2 }
  if($i.op -eq 'prepare') {
    Set-Acl -LiteralPath $i.temporary -AclObject $acl;
    if((Get-Acl -LiteralPath $i.temporary).Sddl -cne $descriptor) { exit 2 }
    exit 0
  }
  if($i.op -eq 'replace') { [System.IO.File]::Replace($i.temporary,$i.file,[NullString]::Value,$false); exit 0 }
  exit 2
} catch { exit 1 }`;

export function codexFileOps({platform=process.platform,env=process.env,run=runProtectedHelper}={}) {
  // PowerShell 7 exports its own PSModulePath; Windows PowerShell 5.1 then loads
  // incompatible Microsoft.PowerShell.Security, so Get-Acl fails. Let 5.1 rebuild it.
  const helperEnv=Object.fromEntries(Object.entries(env).filter(([key])=>!/^PSModulePath$/i.test(key)));
  const helper=async(file,args,input='')=>{
    try {const result=await run(file,args,{input,env:{...helperEnv,LC_ALL:'C',CLICOLOR:'',CLICOLOR_FORCE:''},timeoutMs:10000});if(result.code!==0)throw refused();return result.stdout;}
    catch {throw refused();}
  };
  const windows=async input=>helper(join(env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-NonInteractive','-Command',WINDOWS],Buffer.from(JSON.stringify(input)).toString('base64'));
  return {
    // Checked before any preview, so Linux gets a clear answer rather than an ACL error.
    supported() { if(!['darwin','win32'].includes(platform))throw unsupported(); },
    async inspect(file) {
      if(platform==='darwin'){
        const listing=await helper('/bin/ls',['-lde@',file]);
        const mode=listing.split('\n')[0].match(/^-[rwxStTs-]{9}([@+ ]|$)/);
        const flags=(await helper('/usr/bin/stat',['-f','%f',file])).trim();
        if(!mode || mode[1]==='+' || flags!=='0')throw refused();
        let provenance='';
        if(mode[1]==='@'){
          // macOS can attach provenance even to freshly created files. Permit
          // only this one opaque OS attribute, without clearing or changing it.
          // An ACL adds listing lines and must still fail closed, including
          // when the first line's @ marker hides its presence.
          const details=listing.trimEnd().split('\n').slice(1);
          if(details.length!==1 || !/^\s+com\.apple\.provenance\s+\d+\s*$/.test(details[0]))throw refused();
          const raw=await helper('/usr/bin/xattr',['-px','com.apple.provenance',file]);
          if(!/^[0-9a-fA-F\s]+$/.test(raw))throw refused();
          provenance=raw.replace(/\s/g,'').toLowerCase();
          if(!provenance || provenance.length%2 || provenance.length>8192)throw refused();
        }else if(listing.trimEnd().split('\n').length!==1)throw refused();
        return {kind:'darwin',signature:signature(mode[0]+':'+flags+':'+provenance)};
      }
      if(platform==='win32'){
        let result;try {result=JSON.parse(await windows({op:'inspect',file}));}catch{throw refused();}
        if(typeof result.descriptor!=='string' || !result.descriptor || !Number.isInteger(result.attributes))throw refused();
        const metadata={descriptor:result.descriptor,attributes:result.attributes};
        return {kind:'win32',...metadata,signature:signature(JSON.stringify(metadata))};
      }
      throw unsupported();
    },
    async prepare(file,temporary,metadata) {
      if(platform==='darwin'){
        // Clear any ACL inherited by the empty temporary before copying bytes
        // from an existing file which the inspection proved has no ACL.
        await helper('/bin/chmod',['-N',temporary]);
      }else if(platform==='win32')await windows({op:'prepare',file,temporary,descriptor:metadata.descriptor,attributes:metadata.attributes});
      else throw unsupported();
    },
    async replace(temporary,file,metadata) {
      if(platform==='darwin')return rename(temporary,file);
      if(platform!=='win32')throw unsupported();
      try {await windows({op:'replace',file,temporary,descriptor:metadata.descriptor,attributes:metadata.attributes});}
      catch {
        // ReplaceFile can fail after moving a file. Retain the protected
        // candidate for local recovery and never retry or silently rename it.
        const error=new ClientError('codex_replace_unconfirmed','Windows could not confirm configuration replacement. Do not retry automatically. Inspect config.toml and the protected .linebridge-codex-*.tmp recovery file locally before another preview.',EXIT.remote);
        error.preserveTemporary=true;throw error;
      }
    }
  };
}
