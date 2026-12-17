// The slider template's formula: a small arithmetic language, parsed and evaluated by code. The model writes
// the formula as text ("speed * time", "0.5 * m * v^2"); it never runs as code. Anything outside the grammar
// is refused, so a formula can't reach a property, a call the list doesn't name, or the page.
//
//   expr   = term (("+" | "-") term)*
//   term   = unary (("*" | "/") unary)*
//   unary  = "-" unary | power
//   power  = atom ("^" unary)?            (right-associative: 2^3^2 = 2^9)
//   atom   = number | name | name "(" expr ")" | "(" expr ")"
// Names are the slider variables and the constants pi and e. Functions: sqrt, abs, sin, cos, tan (radians),
// log (base 10), ln, exp, round. Pure and tested.

export type Ast =
  | { k: "num"; v: number }
  | { k: "var"; name: string }
  | { k: "neg"; a: Ast }
  | { k: "bin"; op: "+" | "-" | "*" | "/" | "^"; a: Ast; b: Ast }
  | { k: "fn"; name: string; a: Ast };

const FNS: Record<string, (x: number) => number> = {
  sqrt: Math.sqrt, abs: Math.abs, sin: Math.sin, cos: Math.cos, tan: Math.tan,
  log: Math.log10, ln: Math.log, exp: Math.exp, round: Math.round,
};
const CONSTS: Record<string, number> = { pi: Math.PI, e: Math.E };

const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

type Tok = { t: "num"; v: number } | { t: "name"; v: string } | { t: "op"; v: string };

function lex(src: string): Tok[] {
  const out: Tok[] = [];
  const s = src.replace(/×|·/g, "*").replace(/÷/g, "/").replace(/−/g, "-").replace(/π/g, "pi").replace(/\*\*/g, "^");
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    const num = /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i.exec(s.slice(i));
    if (num) { out.push({ t: "num", v: Number(num[0]) }); i += num[0].length; continue; }
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i));
    if (name) { out.push({ t: "name", v: name[0] }); i += name[0].length; continue; }
    if ("+-*/^()".includes(c)) { out.push({ t: "op", v: c }); i++; continue; }
    throw new Error(`"${c}" can't be used in a formula`);
  }
  return out;
}

export function parseFormula(src: string): Ast {
  const toks = lex(src);
  let p = 0;
  const peek = () => toks[p];
  const isOp = (v: string) => peek()?.t === "op" && peek()!.v === v;
  const expect = (v: string) => { if (!isOp(v)) throw new Error(`expected "${v}"`); p++; };

  const expr = (): Ast => {
    let a = term();
    while (isOp("+") || isOp("-")) { const op = (toks[p++] as { v: "+" | "-" }).v; a = { k: "bin", op, a, b: term() }; }
    return a;
  };
  const term = (): Ast => {
    let a = unary();
    while (isOp("*") || isOp("/")) { const op = (toks[p++] as { v: "*" | "/" }).v; a = { k: "bin", op, a, b: unary() }; }
    return a;
  };
  const unary = (): Ast => {
    if (isOp("-")) { p++; return { k: "neg", a: unary() }; }
    if (isOp("+")) { p++; return unary(); }
    return power();
  };
  const power = (): Ast => {
    const a = atom();
    if (isOp("^")) { p++; return { k: "bin", op: "^", a, b: unary() }; }
    return a;
  };
  const atom = (): Ast => {
    const t = peek();
    if (!t) throw new Error("the formula ends too soon");
    if (t.t === "num") { p++; return { k: "num", v: t.v }; }
    if (t.t === "name") {
      p++;
      if (isOp("(")) {
        if (!own(FNS, t.v)) throw new Error(`"${t.v}" is not a function a formula can use`);
        p++; const a = expr(); expect(")");
        return { k: "fn", name: t.v, a };
      }
      return { k: "var", name: t.v };
    }
    if (isOp("(")) { p++; const a = expr(); expect(")"); return a; }
    throw new Error(`unexpected "${t.v}"`);
  };

  const ast = expr();
  if (p !== toks.length) throw new Error(`unexpected "${toks[p].v}"`);
  return ast;
}

/** The variable names a formula uses (constants left out). */
export function formulaNames(ast: Ast, out = new Set<string>()): Set<string> {
  switch (ast.k) {
    case "var": if (!own(CONSTS, ast.name)) out.add(ast.name); break;
    case "neg": case "fn": formulaNames(ast.a, out); break;
    case "bin": formulaNames(ast.a, out); formulaNames(ast.b, out); break;
  }
  return out;
}

export function evaluate(ast: Ast, env: Record<string, number>): number {
  switch (ast.k) {
    case "num": return ast.v;
    case "var": {
      if (own(env, ast.name)) return env[ast.name];
      if (own(CONSTS, ast.name)) return CONSTS[ast.name];
      throw new Error(`"${ast.name}" has no value`);
    }
    case "neg": return -evaluate(ast.a, env);
    case "fn": return FNS[ast.name](evaluate(ast.a, env));
    case "bin": {
      const a = evaluate(ast.a, env), b = evaluate(ast.b, env);
      switch (ast.op) {
        case "+": return a + b;
        case "-": return a - b;
        case "*": return a * b;
        case "/": return a / b;
        case "^": return Math.pow(a, b);
      }
    }
  }
}

/** A result for a person: at most 4 significant figures, no "1e+21" below a trillion, "—" when undefined. */
export function formatResult(x: number): string {
  if (!Number.isFinite(x)) return "—";
  if (x === 0) return "0";
  const abs = Math.abs(x);
  if (abs >= 1e12 || abs < 1e-4) return x.toExponential(3).replace(/\.?0+e/, "e");
  const digits = Math.max(0, 3 - Math.floor(Math.log10(abs)));
  return Number(x.toFixed(Math.min(digits, 6))).toLocaleString("en-US", { maximumFractionDigits: 6 });
}
