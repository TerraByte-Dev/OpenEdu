// An Explainer as one self-contained, offline web page: inline CSS and a few lines of inline script, no
// network, no fonts, no images fetched. For "Copy as a page" in AskPanel: paste it into a file, a site or a
// post and it works as it does in the app (steps revealed one at a time, the check question answered with
// feedback, terms opened on tap).
//
// Every model-written string is escaped here; the only script is the fixed one below, which reads the
// answer key from a data attribute. Code writes all markup. Pure; page-html.test.ts checks the escaping
// and that nothing in the page reaches the network.

import { shuffledOrder, type Explainer } from "./explainer";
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

const CSS = `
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
.choices{display:grid;gap:8px;margin:10px 0}
.choices button{text-align:left;border-radius:10px;border-color:var(--rule);color:var(--ink)}
.choices button.right{border-color:var(--ok);color:var(--ok)}.choices button.wrong{border-color:var(--bad);color:var(--bad)}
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
.result{font-weight:600}.result.good{color:var(--ok)}.result.bad{color:var(--bad)}`;

// Fixed script. Reveals the next step; marks a chosen answer against data-key and shows why.
const JS = `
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
document.querySelectorAll('.choices').forEach(function(box){
  var key=Number(box.getAttribute('data-key'));
  box.querySelectorAll('button').forEach(function(b,i){b.addEventListener('click',function(){
    box.querySelectorAll('button').forEach(function(x,j){x.disabled=true;if(j===key){x.classList.add('right');}});
    if(i!==key){b.classList.add('wrong');}
    var w=document.getElementById('why');if(w){w.hidden=false;w.firstChild.textContent=i===key?'Right. ':'Not quite. ';}
  });});
});`;

export function explainerPageHtml(e: Explainer, status: CheckStatus, appName: string): string {
  const x = escapeHtml;
  const steps = e.steps.map((s, i) =>
    `<section class="step"${i === 0 ? "" : " hidden"}><h3>${i + 1}. ${x(s.heading)}</h3><p>${x(s.body)}</p></section>`).join("\n");
  const terms = e.terms.length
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
  const deeper = e.deeper.length ? `<h2>Go deeper</h2>\n<ul>${e.deeper.map((d) => `<li>${x(d)}</li>`).join("")}</ul>` : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>${x(e.title)}</title>
<style>${CSS}</style>
</head>
<body>
<main>
<h1>${x(e.title)}</h1>
<p class="answer">${x(e.answer)}</p>
${e.template === "order" ? block : ""}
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
</main>
<script>${JS}</script>
</body>
</html>
`;
}
