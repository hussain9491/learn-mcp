// Minimal, dependency-free HTML for Better Auth's required `loginPage` and
// `consentPage`. NOT production UI; verify the full OAuth flow in
// Claude/ChatGPT. For a real app, use `@better-auth/oauth-provider/client`
// (`oauthProviderClient`, `authClient.oauth2.consent`) in a small frontend.

function html(body: string): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
      `<meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<title>learn-mcp-step-04</title></head><body>${body}</body></html>`,
    { headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

export function signInPage(): Response {
  return html(`
<h1>Sign in</h1>
<p>Sign in to continue. Claude / ChatGPT will resume once you're signed in.</p>
<form id="f">
  <p><label>Email <input name="email" type="email" required autocomplete="username"></label></p>
  <p><label>Password <input name="password" type="password" required autocomplete="current-password"></label></p>
  <button type="submit">Sign in</button>
  <button type="button" id="signup">Create account</button>
</form>
<hr>
<h2>Sign in with your company</h2>
<p>If your company has registered its own identity provider, use your work email.</p>
<form id="sso">
  <p><label>Work email <input name="ssoEmail" type="email" required autocomplete="username"></label></p>
  <button type="submit">Sign in with SSO</button>
</form>
<pre id="msg"></pre>
<script type="module">
const KEEP=new Set(['sig','ba_param',...new URLSearchParams(location.search).getAll('ba_param')]);
function oauthQuery(){const p=new URLSearchParams(location.search);if(!p.has('sig'))return'';const o=new URLSearchParams();for(const[k,v]of p.entries())if(KEEP.has(k))o.append(k,v);return o.toString();}
const oq=oauthQuery();const msg=document.getElementById('msg');const f=document.getElementById('f');
async function go(path,payload){
  msg.textContent='…';
  const r=await fetch(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...payload,oauth_query:oq||undefined})});
  const data=await r.json().catch(()=>({}));
  if(!r.ok){msg.textContent=data.message||('Error '+r.status);return;}
  // Better Auth continues the authorization request; honor an explicit redirect if returned.
  if(data.url||data.redirect){location.href=data.url||location.href;return;}
  location.href=oq?('/api/auth/oauth2/authorize?'+oq):'/';
}
f.addEventListener('submit',e=>{e.preventDefault();go('/api/auth/sign-in/email',{email:f.email.value,password:f.password.value});});
document.getElementById('signup').addEventListener('click',()=>go('/api/auth/sign-up/email',{name:f.email.value.split('@')[0],email:f.email.value,password:f.password.value}));
// SSO (optional step 4.9): staff sign in with company IdP. Reuses signed oauth_query + go(); Better Auth re-verifies sig + trustedOrigins. We never trust it.
document.getElementById('sso').addEventListener('submit',e=>{e.preventDefault();const s=document.getElementById('sso');go('/api/auth/sign-in/sso',{email:s.ssoEmail.value,callbackURL:oq?('/api/auth/oauth2/authorize?'+oq):'/'});});
</script>`);
}

export function consentPage(): Response {
  return html(`
<h1>Authorize</h1>
<p>Allow this application to access your account?</p>
<ul id="scopes"></ul>
<p><button id="accept">Allow</button> <button id="deny">Deny</button></p>
<pre id="msg"></pre>
<script type="module">
const p=new URLSearchParams(location.search);const KEEP=new Set(['sig','ba_param',...p.getAll('ba_param')]);const o=new URLSearchParams();
for(const[k,v]of p.entries())if(KEEP.has(k))o.append(k,v);const oq=o.toString();
const sc=(p.get('scope')||'').split(' ').filter(Boolean);document.getElementById('scopes').innerHTML=sc.map(s=>'<li>'+s+'</li>').join('');
const msg=document.getElementById('msg');
async function decide(accept){
  msg.textContent='…';
  const r=await fetch('/api/auth/oauth2/consent',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({oauth_query:oq,accept})});
  const data=await r.json().catch(()=>({}));
  if(!r.ok){msg.textContent=data.message||('Error '+r.status);return;}
  location.href=data.url||'/';
}
document.getElementById('accept').addEventListener('click',()=>decide(true));
document.getElementById('deny').addEventListener('click',()=>decide(false));
</script>`);
}

