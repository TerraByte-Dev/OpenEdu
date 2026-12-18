// An Explainer as one self-contained, offline web page: inline CSS and a few lines of inline script, no
// network, no fonts, no images fetched. For "Copy as a page" in AskPanel: paste it into a file, a site or a
// post and it works as it does in the app (steps revealed one at a time, the check question answered with
// feedback, terms opened on tap).
//
// Every model-written string is escaped here; the only script is the fixed one below, which reads the
// answer key from a data attribute. Code writes all markup. Pure; page-html.test.ts checks the escaping
// and that nothing in the page reaches the network.

import { shuffledOrder, type Explainer } from "./explainer";
import { formatResult, parseFormula } from "./formula";
import type { CheckStatus } from "./check";
import { checkLabel } from "./check";

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export const EXPLAINER_CSS = `
:root{--ink:#1d2433;--dim:#5b6478;--paper:#fbf8f1;--card:#fff;--rule:#e4ddcc;--accent:#2f5bd3;--ok:#1f7a4a;--bad:#b3362c}
@media (prefers-color-scheme:dark){:root{--ink:#e8ebf2;--dim:#a6aec0;--paper:#141821;--card:#1c2230;--rule:#2c3446;--accent:#7ea2ff;--ok:#5cc48c;--bad:#ff7b6e}}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:17px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:720px;margin:0 auto;padding:32px 20px 48px}
h1{font-size:1.7rem;line-height:1.2;margin:0 0 12px}
.answer{font-size:1.15rem;background:var(--card);border:1px solid var(--rule);border-left:4px solid var(--accent);border-radius:12px;padding:16px 18px;margin:0 0 24px}
h2{font-size:.85rem;letter-spacing:.06em;text-transform:uppercase;color:var(--dim);margin:28px 0 10px}
.step{background:var(--card);border:1px solid var(--rule);border-radius:12px;padding:14px 18px;margin:0 0 10px}
.step h3{margin:0 0 4px;font-size:1.02rem}.step p{margin:0}
.step[hidden]{display:none}
button{font:inherit;cursor:pointer;border-radius:999px;border:1px solid var(--accent);background:transparent;color:var(--accent);padding:8px 16px}
button.primary{background:var(--accent);color:var(--paper)}
details{background:var(--card);border:1px solid var(--rule);border-radius:10px;padding:10px 14px;margin:0 0 8px}
summary{cursor:pointer;font-weight:600}
.choices,.opts{display:grid;gap:8px;margin:10px 0}
.choices button,.opts button{text-align:left;border-radius:10px;border-color:var(--rule);color:var(--ink)}
.choices button.right,.opts button.right{border-color:var(--ok);color:var(--ok)}.choices button.wrong,.opts button.wrong{border-color:var(--bad);color:var(--bad)}
.why{margin-top:8px}.why[hidden]{display:none}
.note{font-size:.85rem;color:var(--dim);margin-top:32px}
ul{padding-left:20px}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--rule);border-radius:12px;overflow:hidden}
th,td{text-align:left;padding:10px 12px;border-bottom:1px solid var(--rule);vertical-align:top}th{font-size:.9rem}
tr[data-row]{cursor:pointer}tr[data-row] td.cell{filter:blur(5px);transition:filter .2s}tr[data-row].open td.cell{filter:none}
.tl{border-left:3px solid var(--accent);margin-left:6px;padding-left:18px}
.tl .ev{position:relative;margin:0 0 14px}.tl .ev:before{content:"";position:absolute;left:-26px;top:6px;width:13px;height:13px;border-radius:50%;background:var(--accent)}
.tl .when{font-weight:700;color:var(--accent)}
.order{display:grid;gap:8px;margin:10px 0}.order button{text-align:left;border-radius:10px;border-color:var(--rule);color:var(--ink)}
.order button.picked{border-color:var(--accent);color:var(--accent)}.order .n{display:inline-block;min-width:1.6em;font-weight:700}
.slider label{display:grid;gap:4px;margin:12px 0}.slider .row{display:flex;justify-content:space-between}
input[type=range]{width:100%;accent-color:var(--accent)}
.out{margin-top:12px;text-align:center;background:var(--card);border:1px solid var(--rule);border-radius:12px;padding:12px}.out b{display:block;font-size:2rem}
.grp{display:flex;flex-wrap:wrap;gap:6px;align-items:center;border:1px solid var(--rule);border-radius:10px;padding:8px;margin:0 0 6px}
.grp span{flex:1;min-width:8rem}.grp button{padding:4px 12px}.grp button.on{background:var(--accent);color:var(--paper)}
.grp.right{border-color:var(--ok)}.grp.bad{border-color:var(--bad)}
.wk li{margin:0 0 10px}.wk .work{font-weight:600}
.result{font-weight:600}.result.good{color:var(--ok)}.result.bad{color:var(--bad)}
.match{display:grid;grid-template-columns:1fr 1fr;gap:10px}.match>div{display:grid;gap:8px;align-content:start}
.match button{text-align:left;border-radius:10px;border-color:var(--rule);color:var(--ink)}
.match button.on{border-color:var(--accent);color:var(--accent)}.match button.done{border-color:var(--ok);color:var(--ok)}.match button.miss{border-color:var(--bad);color:var(--bad)}
.quiz .q[hidden],.quiz .end[hidden]{display:none}.quiz .meta{font-size:.85rem;color:var(--dim)}.quiz .end b{font-size:2rem;display:block}
.cards .card{display:block;width:100%;min-height:140px;margin:10px 0;border:2px solid var(--rule);border-radius:12px;background:var(--card);color:var(--ink);text-align:center;padding:24px}
.cards .card.flip{border-color:var(--accent)}.cards .card small{display:block;color:var(--dim)}.cards .card b{display:block;font-size:1.6rem;margin-top:8px}
.cards .acts{display:flex;gap:8px;justify-content:center}`;

// Fixed script. Reveals the next step; marks a chosen answer against data-key and shows why.
export const EXPLAINER_SCRIPT = `
document.querySelectorAll('[data-next]').forEach(function(b){b.addEventListener('click',function(){
  var s=document.querySelector('.step[hidden]');if(s){s.hidden=false;}
  if(!document.querySelector('.step[hidden]')){b.remove();}
});});
document.querySelectorAll('tr[data-row]').forEach(function(r){r.addEventListener('click',function(){r.classList.toggle('open');});});
document.querySelectorAll('.order').forEach(function(box){
  var picks=[],btns=box.querySelectorAll('button'),out=document.getElementById('order-result');
  btns.forEach(function(b){b.addEventListener('click',function(){
    if(b.classList.contains('picked'))return;
    picks.push(Number(b.getAttribute('data-i')));b.classList.add('picked');
    b.querySelector('.n').textContent=picks.length+'.';
    if(picks.length===btns.length){
      var ok=picks.every(function(v,i){return v===i;});
      out.hidden=false;out.className='result '+(ok?'good':'bad');
      out.textContent=ok?'All in order. Nice.':'Not quite. Tap Try again, or Show me.';
      document.getElementById('order-again').hidden=ok;document.getElementById('order-show').hidden=ok;
    }
  });});
  document.getElementById('order-again').addEventListener('click',function(){picks=[];btns.forEach(function(b){b.classList.remove('picked');b.querySelector('.n').textContent='';});out.hidden=true;});
  document.getElementById('order-show').addEventListener('click',function(){
    var sorted=Array.prototype.slice.call(btns).sort(function(a,b){return a.getAttribute('data-i')-b.getAttribute('data-i');});
    sorted.forEach(function(b,i){box.appendChild(b);b.classList.add('picked');b.disabled=true;b.querySelector('.n').textContent=(i+1)+'.';});
    out.hidden=false;out.className='result';out.textContent='Here is the right order.';
  });
});
function ev(n,env){switch(n.k){case'num':return n.v;case'var':return Object.prototype.hasOwnProperty.call(env,n.name)?env[n.name]:(n.name==='pi'?Math.PI:Math.E);case'neg':return -ev(n.a,env);
case'fn':return ({sqrt:Math.sqrt,abs:Math.abs,sin:Math.sin,cos:Math.cos,tan:Math.tan,log:Math.log10,ln:Math.log,exp:Math.exp,round:Math.round})[n.name](ev(n.a,env));
case'bin':var a=ev(n.a,env),b=ev(n.b,env);return n.op==='+'?a+b:n.op==='-'?a-b:n.op==='*'?a*b:n.op==='/'?a/b:Math.pow(a,b);}}
function fmt(x){if(!isFinite(x))return'—';if(x===0)return'0';var m=Math.abs(x);if(m>=1e12||m<1e-4)return x.toExponential(3).replace(/\.?0+e/,'e');var d=Math.max(0,3-Math.floor(Math.log10(m)));return Number(x.toFixed(Math.min(d,6))).toLocaleString('en-US',{maximumFractionDigits:6});}
document.querySelectorAll('.slider').forEach(function(box){
  var ast=JSON.parse(box.getAttribute('data-ast')),out=box.querySelector('.out b'),unit=box.getAttribute('data-unit');
  function upd(){var env={};box.querySelectorAll('input').forEach(function(i){env[i.name]=Number(i.value);i.parentNode.querySelector('.val').textContent=fmt(Number(i.value))+(i.getAttribute('data-unit')?' '+i.getAttribute('data-unit'):'');});
    var r;try{r=ev(ast,env);}catch(e){r=NaN;}out.textContent=fmt(r)+(unit?' '+unit:'');}
  box.querySelectorAll('input').forEach(function(i){i.addEventListener('input',upd);});upd();
});
document.querySelectorAll('.groups').forEach(function(box){
  box.querySelectorAll('.grp').forEach(function(row){row.querySelectorAll('button').forEach(function(b){b.addEventListener('click',function(){
    row.querySelectorAll('button').forEach(function(x){x.classList.remove('on');});b.classList.add('on');row.classList.remove('right','bad');});});});
  box.querySelector('[data-check]').addEventListener('click',function(){var bad=0,left=0;box.querySelectorAll('.grp').forEach(function(row){
    var on=row.querySelector('button.on');if(!on){left++;return;}var ok=on.getAttribute('data-g')===row.getAttribute('data-g');row.classList.add(ok?'right':'bad');if(!ok)bad++;});
    var r=box.querySelector('.result');r.hidden=false;r.className='result '+(left||bad?'bad':'good');r.textContent=left?'Sort every one first.':bad?bad+' to fix. Move them and check again.':'All sorted. Nice.';});
});
document.querySelectorAll('.wk button').forEach(function(b){b.addEventListener('click',function(){
  var li=b.parentNode;li.querySelector('.work').hidden=false;b.remove();var nx=li.nextElementSibling;if(nx){nx.hidden=false;}else{var a=document.getElementById('wk-answer');if(a)a.hidden=false;}});});
document.querySelectorAll('.match').forEach(function(box){
  var on=null,left=box.querySelectorAll('[data-t]'),right=box.querySelectorAll('[data-m]'),out=box.parentNode.querySelector('.match-result'),n=0,miss=0;
  left.forEach(function(b){b.addEventListener('click',function(){if(b.classList.contains('done'))return;left.forEach(function(x){x.classList.remove('on');});b.classList.add('on');on=b.getAttribute('data-t');});});
  right.forEach(function(b){b.addEventListener('click',function(){if(on===null||b.classList.contains('done'))return;right.forEach(function(x){x.classList.remove('miss');});
    if(b.getAttribute('data-m')===on){b.classList.add('done');box.querySelector('[data-t="'+on+'"]').classList.add('done');on=null;n++;}else{b.classList.add('miss');miss++;}
    out.className='result match-result'+(n===left.length?' good':'');out.textContent=n===left.length?(miss?'All matched, with '+miss+' wrong '+(miss===1?'try':'tries')+' on the way.':'All matched first time. Nice.'):n+' of '+left.length+' matched';});});
});
document.querySelectorAll('.quiz').forEach(function(box){
  var qs=box.querySelectorAll('.q'),score=0,end=box.querySelector('.end');
  qs.forEach(function(q,qi){var key=Number(q.getAttribute('data-key')),bs=q.querySelectorAll('.opts button'),nx=q.querySelector('[data-nextq]'),why=q.querySelector('.why');
    bs.forEach(function(b,i){b.addEventListener('click',function(){bs.forEach(function(x,j){x.disabled=true;if(j===key)x.classList.add('right');});if(i!==key)b.classList.add('wrong');else score++;
      why.hidden=false;why.firstChild.textContent=i===key?'Right. ':'Not quite. ';nx.hidden=false;});});
    nx.addEventListener('click',function(){q.hidden=true;if(qs[qi+1]){qs[qi+1].hidden=false;}else{end.hidden=false;end.querySelector('b').textContent=score+' of '+qs.length;}});});
});
document.querySelectorAll('.cards').forEach(function(box){
  var data=JSON.parse(box.getAttribute('data-cards')),q=data.map(function(_,i){return i;}),flip=false,card=box.querySelector('.card'),meta=box.querySelector('.meta'),acts=box.querySelector('.acts');
  function draw(){if(!q.length){card.hidden=true;acts.hidden=true;meta.className='meta result good';meta.textContent='All '+data.length+' known.';return;}
    var c=data[q[0]];card.classList.toggle('flip',flip);card.querySelector('small').textContent=flip?'Answer':'Say it, then flip';card.querySelector('b').textContent=flip?c[1]:c[0];
    meta.textContent=(data.length-q.length)+' of '+data.length+' known';acts.querySelector('[data-again]').hidden=!flip;acts.querySelector('[data-got]').hidden=!flip;}
  card.addEventListener('click',function(){flip=!flip;draw();});
  acts.querySelector('[data-again]').addEventListener('click',function(){q.push(q.shift());flip=false;draw();});
  acts.querySelector('[data-got]').addEventListener('click',function(){q.shift();flip=false;draw();});draw();
});
document.querySelectorAll('.choices').forEach(function(box){
  var key=Number(box.getAttribute('data-key'));
  box.querySelectorAll('button').forEach(function(b,i){b.addEventListener('click',function(){
    box.querySelectorAll('button').forEach(function(x,j){x.disabled=true;if(j===key){x.classList.add('right');}});
    if(i!==key){b.classList.add('wrong');}
    var w=document.getElementById('why');if(w){w.hidden=false;w.firstChild.textContent=i===key?'Right. ':'Not quite. ';}
  });});
});`;

/**
 * The explainer's markup without the page around it: every string escaped, no script. The saved page wraps
 * it; the in-host app (host-app/) puts it in its view and runs EXPLAINER_SCRIPT over it.
 */
export function explainerBodyHtml(e: Explainer, status: CheckStatus, appName: string): string {
  const x = escapeHtml;
  const steps = e.steps.map((s, i) =>
    `<section class="step"${i === 0 ? "" : " hidden"}><h3>${i + 1}. ${x(s.heading)}</h3><p>${x(s.body)}</p></section>`).join("\n");
  const terms = e.terms.length && e.template !== "match"
    ? `<h2>Words to know</h2>\n${e.terms.map((t) => `<details><summary>${x(t.term)}</summary><p>${x(t.meaning)}</p></details>`).join("\n")}`
    : "";
  const choices = e.check.choices.map((c) => `<button type="button">${x(c)}</button>`).join("\n");
  let block = "";
  if (e.template === "compare" && e.compare.rows.length) {
    block = `<h2>Side by side</h2>
<p class="note" style="margin:0 0 8px">Guess each row, then tap it to check.</p>
<table><thead><tr><th></th><th>${x(e.compare.left)}</th><th>${x(e.compare.right)}</th></tr></thead><tbody>
${e.compare.rows.map((r) => `<tr data-row><th>${x(r.aspect)}</th><td class="cell">${x(r.left)}</td><td class="cell">${x(r.right)}</td></tr>`).join("\n")}
</tbody></table>`;
  } else if (e.template === "timeline" && e.timeline.length) {
    block = `<h2>Timeline</h2>\n<div class="tl">${e.timeline.map((t) => `<div class="ev"><div class="when">${x(t.when)}</div><div>${x(t.what)}</div></div>`).join("")}</div>`;
  } else if (e.template === "order" && e.order.items.length) {
    const shuffled = shuffledOrder(e.order.items);
    block = `<h2>Your turn</h2>
<p>${x(e.order.prompt)} Tap them in order.</p>
<div class="order">
${shuffled.map((i) => `<button type="button" data-i="${i}"><span class="n"></span>${x(e.order.items[i])}</button>`).join("\n")}
</div>
<p class="result" id="order-result" hidden></p>
<button type="button" id="order-again" hidden>Try again</button> <button type="button" id="order-show" hidden>Show me</button>`;
  }
  let first = "";
  if (e.template === "order") first = block;
  if (e.template === "slider" && e.slider.vars.length) {
    let ast = "";
    try { ast = JSON.stringify(parseFormula(e.slider.formula)); } catch { ast = ""; }
    if (ast) {
      first = `<h2>Try it</h2>
<div class="slider" data-ast="${x(ast)}" data-unit="${x(e.slider.result_unit)}">
<p class="note" style="margin:0">${x(e.slider.result_label)} = ${x(e.slider.formula)}</p>
${e.slider.vars.map((v) => `<label><span class="row"><span>${x(v.label)} (${x(v.name)})</span><span class="val"></span></span><input type="range" name="${x(v.name)}" data-unit="${x(v.unit)}" min="${Number(v.min)}" max="${Number(v.max)}" step="${Number(v.step)}" value="${Number(v.value)}"></label>`).join("\n")}
<div class="out">${x(e.slider.result_label)}<b>${x(formatResult(NaN))}</b></div>
</div>`;
    }
  }
  if (e.template === "groups" && e.groups.length) {
    const items = e.groups.flatMap((g, gi) => g.items.map((t) => ({ t, gi })));
    const order = shuffledOrder(items.map((i) => i.t));
    first = `<h2>Your turn</h2>
<p>Sort each one into a group, then check.</p>
<div class="groups">
${order.map((i) => `<div class="grp" data-g="${items[i].gi}"><span>${x(items[i].t)}</span>${e.groups.map((g, gi) => `<button type="button" data-g="${gi}">${x(g.name)}</button>`).join("")}</div>`).join("\n")}
<button type="button" class="primary" data-check>Check</button> <span class="result" hidden></span>
</div>`;
  }
  if (e.template === "worked" && e.worked.steps.length) {
    first = `<h2>Work it through</h2>
<p><strong>${x(e.worked.problem)}</strong></p>
<ol class="wk">
${e.worked.steps.map((w, i) => `<li${i === 0 ? "" : " hidden"}>${x(w.prompt)}<div class="work" hidden>${x(w.work)}</div><button type="button">Try it on paper, then show me</button></li>`).join("\n")}
</ol>
<p class="result good" id="wk-answer" hidden>Answer: ${x(e.worked.answer)}</p>`;
  }
  if (e.template === "match" && e.terms.length >= 3) {
    const order = shuffledOrder(e.terms.map((t) => t.meaning));
    first = `<h2>Your turn</h2>
<p>Pick a word, then the meaning that goes with it.</p>
<div class="match"><div>
${e.terms.map((t, i) => `<button type="button" data-t="${i}">${x(t.term)}</button>`).join("\n")}
</div><div>
${order.map((i) => `<button type="button" data-m="${i}">${x(e.terms[i].meaning)}</button>`).join("\n")}
</div></div>
<p class="result match-result">0 of ${e.terms.length} matched</p>`;
  }
  if (e.template === "quiz" && e.quiz.length) {
    first = `<h2>Quick quiz</h2>
<div class="quiz">
${e.quiz.map((q, i) => `<div class="q" data-key="${Number(q.answer_index)}"${i === 0 ? "" : " hidden"}><p class="meta">Question ${i + 1} of ${e.quiz.length}</p><p>${x(q.question)}</p>
<div class="opts">${q.choices.map((c) => `<button type="button">${x(c)}</button>`).join("")}</div>
<p class="why" hidden><strong></strong>${x(q.why)}</p><button type="button" class="primary" data-nextq hidden>${i + 1 < e.quiz.length ? "Next question" : "See my score"}</button></div>`).join("\n")}
<div class="end out" hidden>Your score<b></b></div>
</div>`;
  }
  if (e.template === "flashcards" && e.cards.length) {
    first = `<h2>Flashcards</h2>
<div class="cards" data-cards="${x(JSON.stringify(e.cards.map((c) => [c.front, c.back])))}">
<p class="meta"></p>
<button type="button" class="card"><small></small><b></b></button>
<div class="acts"><button type="button" data-again hidden>Again</button><button type="button" class="primary" data-got hidden>Got it</button></div>
</div>`;
  }
  const deeper = e.deeper.length ? `<h2>Go deeper</h2>\n<ul>${e.deeper.map((d) => `<li>${x(d)}</li>`).join("")}</ul>` : "";
  return `<h1>${x(e.title)}</h1>
<p class="answer">${x(e.answer)}</p>
${first}
<h2>Step by step</h2>
${steps}
${e.steps.length > 1 ? '<button type="button" class="primary" data-next>Next step</button>' : ""}
${e.template === "order" ? "" : block}
${terms}
<h2>Check yourself</h2>
<p>${x(e.check.question)}</p>
<div class="choices" data-key="${Number(e.check.answer_index)}">
${choices}
</div>
<p class="why" id="why" hidden><strong></strong>${x(e.check.why)}</p>
${deeper}
<p class="note">${x(checkLabel(status))} Made with ${x(appName)}.</p>
`;
}

export function explainerPageHtml(e: Explainer, status: CheckStatus, appName: string): string {
  const x = escapeHtml;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>${x(e.title)}</title>
<style>${EXPLAINER_CSS}</style>
</head>
<body>
<main>
${explainerBodyHtml(e, status, appName)}</main>
<script>${EXPLAINER_SCRIPT}</script>
</body>
</html>
`;
}
