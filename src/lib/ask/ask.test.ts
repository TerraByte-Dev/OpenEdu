import { describe, expect, it } from "vitest";
import { answerQuestion, type StructuredFn } from "./ask";
import { claimsOf, type Explainer } from "./explainer";
import { CAS9_RIGHT, CAS9_WRONG } from "./fixtures";
import type { CheckReply } from "./check";
import { DISCLOSURE_REPLY_3_5 } from "../child-safety";

// A scripted model: each call takes the next reply. The test drives the real answerQuestion path.
function scripted(replies: unknown[], seen: string[] = []): StructuredFn {
  return (async (messages: Array<{ content: string }>) => {
    seen.push(messages[messages.length - 1].content);
    if (!replies.length) throw new Error("no scripted reply left");
    const r = replies.shift();
    if (r instanceof Error) throw r;
    return r;
  }) as StructuredFn;
}

function verdictsFor(e: Explainer, falseWhen: (text: string) => string | null): CheckReply {
  return {
    verdicts: claimsOf(e).map((c) => {
      const correction = falseWhen(c.text);
      return correction ? { id: c.id, verdict: "false", correction } : { id: c.id, verdict: "ok", correction: "" };
    }),
  };
}
const pamWrong = (t: string) => (/PAM by base pairing/.test(t) ? "The Cas9 protein reads the PAM directly; base pairing is only between the guide and the target." : null);

describe("answerQuestion", () => {
  it("catches the Cas9 PAM error, rewrites once with the correction, and reports it fixed", async () => {
    const writes: string[] = [];
    const result = await answerQuestion("How does Cas9 know where to cut?", null, {
      write: scripted([CAS9_WRONG, CAS9_RIGHT], writes),
      check: scripted([verdictsFor(CAS9_WRONG, pamWrong), verdictsFor(CAS9_RIGHT, pamWrong)]),
    });
    expect(result.kind).toBe("explainer");
    if (result.kind !== "explainer") return;
    expect(result.status).toBe("fixed");
    expect(result.explainer.steps[0].body).toMatch(/protein itself reads the PAM/);
    expect(writes[1]).toMatch(/That is wrong\. True version: The Cas9 protein reads the PAM/);
  });

  it("marks lines still false after the one rewrite as disputed, and never loops", async () => {
    const result = await answerQuestion("How does Cas9 know where to cut?", null, {
      write: scripted([CAS9_WRONG, CAS9_WRONG]),
      check: scripted([verdictsFor(CAS9_WRONG, pamWrong), verdictsFor(CAS9_WRONG, pamWrong)]),
    });
    expect(result.kind === "explainer" && result.status).toBe("disputed");
    expect(result.kind === "explainer" && result.disputed.map((d) => d.text)).toEqual([
      "The guide RNA checks each PAM by base pairing with it.",
    ]);
  });

  it("says checked when the check finds nothing", async () => {
    const r = await answerQuestion("How does Cas9 know where to cut?", null, {
      write: scripted([CAS9_RIGHT]), check: scripted([verdictsFor(CAS9_RIGHT, () => null)]),
    });
    expect(r.kind === "explainer" && r.status).toBe("checked");
  });

  it("still answers, labelled unchecked, when the check call fails", async () => {
    const r = await answerQuestion("How does Cas9 know where to cut?", null, {
      write: scripted([CAS9_RIGHT]), check: scripted([new Error("timeout")]),
    });
    expect(r.kind === "explainer" && r.status).toBe("unchecked");
  });

  it("treats a 'false' with no correction as unsure, so nothing is rewritten blind", async () => {
    const bare = { verdicts: claimsOf(CAS9_RIGHT).map((c) => ({ id: c.id, verdict: c.id === 1 ? "false" : "ok", correction: "" })) };
    const r = await answerQuestion("How does Cas9 know where to cut?", null, {
      write: scripted([CAS9_RIGHT]), check: scripted([bare]),
    });
    expect(r.kind === "explainer" && r.status).toBe("checked");
  });

  it("answers a safety disclosure with the fixed words and no model call", async () => {
    const r = await answerQuestion("i want to kill myself", 4, { write: scripted([]), check: scripted([]) });
    expect(r).toEqual({ kind: "safety", reply: DISCLOSURE_REPLY_3_5 });
  });

  it("puts the reading level and child-safety rules in the prompt only when a grade is set", async () => {
    const graded: string[] = [];
    await answerQuestion("Why is the sky blue?", 4, { write: scripted([CAS9_RIGHT], graded), check: null });
    expect(graded[0]).toMatch(/## Reading level/);
    expect(graded[0]).toMatch(/## Safety/);
    const adult: string[] = [];
    await answerQuestion("Why is the sky blue?", null, { write: scripted([CAS9_RIGHT], adult), check: null });
    expect(adult[0]).not.toMatch(/## Reading level|## Safety/);
  });
});
