// The one page a person sees on this server: type the 6-digit code from TODOPOP.
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const STYLE = `
@font-face{font-family:'Unbounded';font-weight:300;font-display:swap;src:url(https://todopop.app/fonts/unbounded-latin-300-normal.woff2) format('woff2')}
@font-face{font-family:'Unbounded';font-weight:400;font-display:swap;src:url(https://todopop.app/fonts/unbounded-latin-400-normal.woff2) format('woff2')}
:root{--ink:#1A419E; --soft:#728AC1; --paper:#F7F7F5; --tint:#E6EAF4}
*{box-sizing:border-box}
html,body{height:100%}
body{margin:0; background:var(--paper) radial-gradient(circle,#D6D6D0 1.2px,transparent 1.5px) 0 0/22px 22px; color:var(--ink);
  font-family:'Unbounded',system-ui,sans-serif; font-weight:300; line-height:1.6; display:flex; align-items:center; justify-content:center; padding:24px 16px}
main{width:100%; max-width:420px}
.logo{display:inline-block; font-weight:400; font-size:16px; letter-spacing:.03em; border:2.5px solid var(--ink); border-radius:999px; padding:4px 14px; background:#fff; color:var(--ink); text-decoration:none}
.card{background:#fff; border:1.5px solid var(--ink); border-radius:24px; padding:26px 24px 24px; margin-top:18px}
h1{font-weight:400; font-size:20px; line-height:1.3; margin:0 0 8px; overflow-wrap:anywhere; text-wrap:balance}
p{margin:0; font-size:13px; text-wrap:pretty}
.soft{color:var(--soft)}
.label{display:block; font-size:10.5px; letter-spacing:.12em; text-transform:uppercase; color:var(--soft); margin:22px 0 8px}
.code{width:100%; font:inherit; font-weight:400; font-size:30px; letter-spacing:.42em; text-indent:.42em; text-align:center; color:var(--ink);
  border:1.5px solid var(--tint); border-radius:16px; padding:12px 0; background:var(--paper); outline:none}
.code:focus{border-color:var(--ink)}
.code::placeholder{color:var(--tint)}
.err{margin-top:10px; font-size:12.5px; color:#B3261E}
.where{margin-top:10px; font-size:12px; color:var(--soft)}
.row{display:flex; gap:10px; margin-top:22px}
.btn{flex:1; font:inherit; font-weight:400; font-size:13px; border-radius:999px; padding:11px 14px; border:1.5px solid var(--ink); background:#fff; color:var(--ink); cursor:pointer}
.btn.solid{background:var(--ink); color:#fff}
.btn:active{transform:scale(.96)}
.btn:focus-visible{outline:2px solid var(--ink); outline-offset:3px}
.foot{margin-top:14px; font-size:11.5px; color:var(--soft); text-align:center}
.foot a{color:var(--soft); display:inline-block; margin-top:2px}
`;

export function authorizePage({ client, keep, redirectHost, error, fatal }){
  const head = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Connect to TODOPOP</title><style>${STYLE}</style></head><body><main>
<a class="logo" href="https://todopop.app/">TODOPOP</a>`;
  if(fatal) return head + `<div class="card"><h1>Can’t connect</h1><p>${esc(fatal)}</p></div></main></body></html>`;
  const hidden = Object.entries(keep).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');
  return head + `
<form class="card" method="post" action="/authorize" autocomplete="off">
  ${hidden}
  <h1>${esc(client.client_name)} would like to reach your bubbles</h1>
  <p class="soft">${redirectHost ? `You’ll go back to ${esc(redirectHost)} afterwards.` : 'You’ll go back to the app afterwards.'}</p>
  <label class="label" for="pair_code">Code from TODOPOP</label>
  <input class="code" id="pair_code" name="pair_code" inputmode="numeric" pattern="[0-9 ]*" maxlength="7" autocomplete="one-time-code" placeholder="000000" required autofocus aria-describedby="where${error ? ' err' : ''}">
  ${error ? `<p class="err" id="err" role="alert">${esc(error)}</p>` : ''}
  <p class="where" id="where">In TODOPOP: the third&nbsp;O, then Connect&nbsp;an&nbsp;agent.</p>
  <div class="row"><button class="btn" type="submit" name="deny" value="1" formnovalidate>Cancel</button><button class="btn solid" type="submit">Connect</button></div>
</form>
<p class="foot">You can remove it any time in the same&nbsp;place.<br><a href="https://todopop.app/agents">How this works</a></p>
</main></body></html>`;
}
