// `linebridge login`: the password comes from a hidden terminal prompt or stdin, never argv,
// and goes only to the loopback admin API of this data directory's service.
const MAX_PASSWORD=128;

export async function readPassword({stdin=process.stdin,stderr=process.stderr,fromStdin=false}={}) {
  if(fromStdin){
    let text='';stdin.setEncoding('utf8');
    for await(const chunk of stdin){text+=chunk;if(text.length>MAX_PASSWORD+2)throw new Error('The password from stdin is too long.');}
    return text.replace(/\r?\n$/,'');
  }
  if(!stdin.isTTY||typeof stdin.setRawMode!=='function')throw new Error('No terminal for a hidden password prompt. Pipe the password with --password-stdin instead.');
  stderr.write('LINE password: ');
  return new Promise((resolve,reject)=>{
    let value='';
    const done=(error)=>{stdin.setRawMode(false);stdin.pause();stdin.off('data',onData);stderr.write('\n');error?reject(error):resolve(value);};
    const onData=chunk=>{
      for(const c of String(chunk)){
        if(c==='\r'||c==='\n')return done();
        if(c==='\u0003'||c==='\u0004')return done(new Error('Login cancelled.'));
        if(c==='\u007f'||c==='\b')value=value.slice(0,-1);
        else if(c>=' '&&value.length<=MAX_PASSWORD)value+=c;
      }
    };
    stdin.setRawMode(true);stdin.setEncoding('utf8');stdin.on('data',onData);stdin.resume();
  });
}

// Starts the login, shows the phone PIN on stderr and waits for the outcome. Resolves to one JSON-ready value.
export async function emailLogin({post,get,account,email,password,stderr=process.stderr,intervalMs=1500,timeoutMs=300000,sleep=ms=>new Promise(r=>setTimeout(r,ms))}) {
  const started=await post(`/admin/accounts/${encodeURIComponent(account)}/login`,{method:'email',email,password});
  if(!started.ok)return {status:'error',error:started.body?.error??'login_failed',message:started.body?.message??'The login could not start.'};
  let shown=null;
  for(const end=Date.now()+timeoutMs;Date.now()<end;){
    const state=await get(`/admin/accounts/${encodeURIComponent(account)}/login`);
    if(!state.ok)return {status:'error',error:state.body?.error??'login_failed',message:state.body?.message??'The login state is unavailable.'};
    const {status,pin,error}=state.body;
    if(pin&&pin!==shown){shown=pin;stderr.write(`Enter PIN ${pin} in LINE on your phone to approve this device.\n`);}
    if(status==='connected')return {status:'connected',accountId:account};
    if(status==='error'||status==='disconnected')return {status:'error',error:error??'line_login_failed',accountId:account};
    await sleep(intervalMs);
  }
  await post(`/admin/accounts/${encodeURIComponent(account)}/disconnect`,{}).catch(()=>{});
  return {status:'error',error:'login_timeout',accountId:account,message:'No phone approval within 5 minutes; the login was cancelled.'};
}
