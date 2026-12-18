// The view the host draws in its sandboxed frame: the same explainer markup and script as the desktop
// app's saved page (src/lib/ask/page-html.ts), fed by the tool result instead of a file.

import { App } from "@modelcontextprotocol/ext-apps";
import { explainerBodyHtml, EXPLAINER_SCRIPT } from "../../src/lib/ask/page-html";
import type { Explainer } from "../../src/lib/ask/explainer";

const APP_NAME = "OpenEdu";
const main = document.querySelector("main")!;
const app = new App({ name: "openedu-explainer", version: "0.1.0" });

app.ontoolinput = () => {
  if (!main.dataset.drawn) main.innerHTML = '<p class="note">Drawing your explainer…</p>';
};

app.ontoolresult = (params) => {
  const sc = params.structuredContent as { explainer?: Explainer } | undefined;
  if (params.isError || !sc?.explainer) {
    if (!main.dataset.drawn) main.innerHTML = '<p class="note">Fixing a problem with this explainer…</p>';
    return;
  }
  draw(sc.explainer);
};

function draw(e: Explainer): void {
  // Every string in the markup is escaped by explainerBodyHtml; the only script is the fixed one below.
  main.innerHTML = explainerBodyHtml(e, "unchecked", APP_NAME);
  main.dataset.drawn = "1";
  const s = document.createElement("script");
  s.textContent = EXPLAINER_SCRIPT;
  document.body.appendChild(s);
  // "Go deeper" items ask the follow-up in the chat, as the learner's own message.
  main.querySelectorAll("h2").forEach((h) => {
    if (h.textContent !== "Go deeper") return;
    h.nextElementSibling?.querySelectorAll("li").forEach((li) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = li.textContent ?? "";
      b.addEventListener("click", () => { void app.sendMessage({ role: "user", content: [{ type: "text", text: b.textContent ?? "" }] }); });
      li.replaceChildren(b);
    });
  });
}

void app.connect();
