import { describe, expect, it } from "vitest";
import { checkReply, plainReplyText, replyCheckPlan, replyClaims, MAX_CLAIMS } from "./reply-check";
import type { StructuredFn } from "./ask";

// The reply the 2026-12-17 demo actually got, in chat, on Claude Sonnet 5.5 (shortened).
const CAS9_CHAT = `Great question! Cas9 finds its target in two steps.

**First**, the guide RNA recognizes the PAM sequence (NGG) by base pairing with it.
Then the guide RNA pairs with the 20 letters next to the PAM, and Cas9 cuts both strands.

Can you guess what happens if there is no PAM nearby?`;

/** A checker that marks any sentence containing `bad` false, with a correction. */
const checker = (bad: string, calls: string[] = []): StructuredFn =>
  (async (messages: { content: string }[]) => {
    const prompt = messages[0].content;
    calls.push(prompt);
    const lines = prompt.split("\n").filter((l) => /^\d+\. /.test(l));
    return {
      verdicts: lines.map((l) => {
        const id = Number(l.split(".")[0]);
        return l.includes(bad)
          ? { id, verdict: "false", correction: "The Cas9 protein reads the PAM itself; base pairing is the guide RNA with the target." }
          : { id, verdict: "ok", correction: "" };
      }),
    };
  }) as unknown as StructuredFn;

describe("replyClaims", () => {
  it("keeps the reply's statements and drops reactions, questions and instructions", () => {
    const texts = replyClaims(CAS9_CHAT).map((c) => c.text);
    expect(texts).toEqual([
      "Cas9 finds its target in two steps.",
      "First, the guide RNA recognizes the PAM sequence (NGG) by base pairing with it.",
      "Then the guide RNA pairs with the 20 letters next to the PAM, and Cas9 cuts both strands.",
    ]);
  });

  it("takes code, math and tables out, keeps link words and list items", () => {
    const text = plainReplyText("See [the docs](https://x.y) for more.\n\n```python\nprint(1)\n```\n\n$$E=mc^2$$\n\n| a | b |\n|---|---|\n\n- Water boils at 100 degrees Celsius at sea level");
    expect(text).not.toMatch(/print|E=mc|\|/);
    expect(text).toContain("See the docs for more.");
    expect(text).toContain("Water boils at 100 degrees Celsius at sea level.");
  });

  it("caps a long reply", () => {
    const long = Array.from({ length: 40 }, (_, i) => `Fact number ${i} is a plain statement here.`).join(" ");
    expect(replyClaims(long)).toHaveLength(MAX_CLAIMS);
  });
});

describe("replyCheckPlan", () => {
  it("checks a finished reply that states facts", () => {
    expect(replyCheckPlan({ reply: CAS9_CHAT, complete: true, sensitive: false })).toHaveLength(3);
  });
  it("never checks a stopped or cut-off reply, or a sensitive turn", () => {
    expect(replyCheckPlan({ reply: CAS9_CHAT, complete: false, sensitive: false })).toBeNull();
    expect(replyCheckPlan({ reply: CAS9_CHAT, complete: true, sensitive: true })).toBeNull();
  });
  it("skips a Socratic reply with no statements to check", () => {
    const socratic = "Good thinking! What do you think the enzyme needs to see before it cuts? Take a guess.";
    expect(replyCheckPlan({ reply: socratic, complete: true, sensitive: false })).toBeNull();
  });
});

describe("checkReply", () => {
  it("catches the Cas9 PAM error and carries the correction", async () => {
    const calls: string[] = [];
    const claims = replyClaims(CAS9_CHAT);
    const note = await checkReply("how does Cas9 find where to cut?", claims, checker("base pairing with it", calls));
    expect(note?.findings).toHaveLength(1);
    expect(note!.findings[0].text).toContain("recognizes the PAM");
    expect(note!.findings[0].correction).toContain("protein reads the PAM");
    // A fresh context: the question and the numbered statements, nothing of the tutor's persona or history.
    expect(calls[0]).toContain('A student asked: "how does Cas9 find where to cut?"');
    expect(calls[0]).not.toContain("Great question");
  });

  it("says nothing when the reply is right, the check fails, or it was stopped", async () => {
    const claims = replyClaims(CAS9_CHAT);
    expect(await checkReply("q", claims, checker("no such text"))).toBeNull();
    const failing = (async () => { throw new Error("timeout"); }) as unknown as StructuredFn;
    expect(await checkReply("q", claims, failing)).toBeNull();
    const ctl = new AbortController(); ctl.abort();
    expect(await checkReply("q", claims, checker("base pairing with it"), ctl.signal)).toBeNull();
  });
});
