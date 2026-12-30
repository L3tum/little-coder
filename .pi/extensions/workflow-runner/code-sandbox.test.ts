import { describe, it, expect } from "vitest";
import { runCodeNode, type CodeNodeCtx } from "./code-sandbox.js";

const base: CodeNodeCtx = { inputs: {}, args: {} };

describe("runCodeNode — function expression form", () => {
  it("evaluates a simple arrow returning a string", () => {
    expect(runCodeNode("(ctx) => 'hello'", base)).toEqual({
      ok: true,
      value: "hello",
    });
  });

  it("evaluates a function-expression statement form", () => {
    expect(runCodeNode("function (ctx) { return 'fn'; }", base)).toEqual({
      ok: true,
      value: "fn",
    });
  });

  it("returns a string[] for a map source", () => {
    expect(runCodeNode("(ctx) => ['a', 'b', 'c']", base)).toEqual({
      ok: true,
      value: ["a", "b", "c"],
    });
  });

  it("reads wired inputs", () => {
    const r = runCodeNode("(ctx) => ctx.inputs.upstream.toUpperCase()", {
      inputs: { upstream: "abc" },
      args: {},
    });
    expect(r).toEqual({ ok: true, value: "ABC" });
  });

  it("reads args", () => {
    const r = runCodeNode("(ctx) => 'hi ' + ctx.args.name", {
      inputs: {},
      args: { name: "tom" },
    });
    expect(r).toEqual({ ok: true, value: "hi tom" });
  });

  it("in map mode sees item/index/count", () => {
    const r = runCodeNode("(ctx) => `${ctx.index}:${ctx.item}`", {
      inputs: {},
      args: {},
      item: "x",
      index: 2,
      count: 3,
    });
    expect(r).toEqual({ ok: true, value: "2:x" });
  });

  it("coerces a number return to a string", () => {
    expect(runCodeNode("(ctx) => 42", base)).toEqual({ ok: true, value: "42" });
  });

  it("coerces an object return via JSON", () => {
    expect(runCodeNode("(ctx) => ({ a: 1 })", base)).toEqual({
      ok: true,
      value: '{"a":1}',
    });
  });

  it("coerces an array of mixed values to strings", () => {
    expect(runCodeNode("(ctx) => ['a', 2, null]", base)).toEqual({
      ok: true,
      value: ["a", "2", ""],
    });
  });
});

describe("runCodeNode — module form", () => {
  it("reads module.exports = <function>", () => {
    const code = "module.exports = (ctx) => 'from-module';";
    expect(runCodeNode(code, base)).toEqual({ ok: true, value: "from-module" });
  });

  it("reads module.exports = <value>", () => {
    const code = "module.exports = 'literal';";
    expect(runCodeNode(code, base)).toEqual({ ok: true, value: "literal" });
  });

  it("runs a multi-statement module body", () => {
    const code = "const parts = ['a','b']; module.exports = parts.join('-');";
    expect(runCodeNode(code, base)).toEqual({ ok: true, value: "a-b" });
  });
});

describe("runCodeNode — failures", () => {
  it("reports a runtime throw as a node failure (not a crash)", () => {
    const r = runCodeNode("(ctx) => { throw new Error('boom'); }", base);
    expect(r.ok).toBe(false);
    expect(r.error).toContain("boom");
  });

  it("reports an empty body", () => {
    expect(runCodeNode("   ", base).ok).toBe(false);
    expect(runCodeNode("", base).ok).toBe(false);
  });

  it("reports a syntax error", () => {
    const r = runCodeNode("this is not js at all (((", base);
    expect(r.ok).toBe(false);
    expect(typeof r.error).toBe("string");
  });

  it("times out a CPU-bound infinite loop", () => {
    const r = runCodeNode("(ctx) => { while (true) {} }", base, 50);
    expect(r.ok).toBe(false);
    expect(typeof r.error).toBe("string");
  }, 5000);

  it("rejects a Promise result instead of serializing it as {}", () => {
    const r = runCodeNode("(async () => 'eventual')", base);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Promise/i);
    expect(r.error).toMatch(/async/i);
    expect(r).not.toHaveProperty("value");
  });

  it("rejects Promise-returning module exports", () => {
    const r = runCodeNode(
      "module.exports = async () => 'eventual-module';",
      base,
    );
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Promise/i);
    expect(r).not.toHaveProperty("value");
  });

  it("rejects a directly assigned Promise module value", () => {
    const r = runCodeNode(
      "module.exports = Promise.resolve('eventual-module-value');",
      base,
    );
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Promise/i);
    expect(r).not.toHaveProperty("value");
  });

  it("rejects thenables instead of treating them as JSON objects", () => {
    const r = runCodeNode(
      "(ctx) => ({ then(resolve) { resolve('eventual'); } })",
      base,
    );
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Promise/i);
    expect(r).not.toHaveProperty("value");
  });

  it("times out a CPU-bound infinite loop after an await", () => {
    const r = runCodeNode(
      "(async () => { await Promise.resolve(); while (true) {} })",
      base,
      50,
    );
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/timed out|Promise|async/i);
  }, 5000);

  it("handles a rejected Promise result without leaking it", async () => {
    const r = runCodeNode(
      "(async () => { await Promise.resolve(); throw new Error('async boom'); })",
      base,
    );
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Promise/i);
    // Let the host microtask queue drain; the rejection must already be handled.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});

describe("runCodeNode — host isolation", () => {
  it("cannot reach process / require / globalThis", () => {
    expect(runCodeNode("(ctx) => typeof process", base).value).toBe(
      "undefined",
    );
    expect(runCodeNode("(ctx) => typeof require", base).value).toBe(
      "undefined",
    );
    expect(runCodeNode("(ctx) => typeof globalThis.process", base).value).toBe(
      "undefined",
    );
  });

  it("can use JS builtins (String, Array, JSON, Math)", () => {
    expect(
      runCodeNode(
        "(ctx) => JSON.parse('[1,2]').map(n => n * 2).join(',')",
        base,
      ).value,
    ).toBe("2,4");
    expect(runCodeNode("(ctx) => Math.max(1, 5, 3) + ''", base).value).toBe(
      "5",
    );
  });
});

describe("runCodeNode — untested branches", () => {
  const base = { inputs: {}, args: {} };

  it("a module script that assigns no value is a 'no value' failure", () => {
    // Statement form (not a valid expression) → runs as a module script and
    // leaves module.exports untouched (the empty sandbox exports object) →
    // the "no value" error, not a crash.
    const r = runCodeNode("const x = 5;", base);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBe(
        "code node produced no value (expected a function expression or a module.exports assignment)",
      );
    }
  });

  it("module form resolves a module.exports.default function", () => {
    // Statement form forces the module-script path; the .default function
    // fallback is the LAST resolution (plain-function and plain-value
    // exports are covered in the module-form describe above).
    const code = [
      "const make = (ctx) => 'default:' + ctx.args.n;",
      "module.exports.default = make;",
    ].join("\n");
    const r = runCodeNode(code, { inputs: {}, args: { n: "7" } });
    expect(r).toEqual({ ok: true, value: "default:7" });
  });

  it("coerces null/undefined function returns to ''", () => {
    // (number / object / mixed-array returns are already covered above.)
    expect(runCodeNode("(ctx) => null", base)).toEqual({
      ok: true,
      value: "",
    });
    expect(runCodeNode("(ctx) => undefined", base)).toEqual({
      ok: true,
      value: "",
    });
  });

  it("coerces boolean and bigint function returns to strings", () => {
    expect(runCodeNode("(ctx) => true", base)).toEqual({
      ok: true,
      value: "true",
    });
    expect(runCodeNode("(ctx) => 42n", base)).toEqual({
      ok: true,
      value: "42",
    });
  });
});

describe("runCodeNode — hostile and null-prototype inputs", () => {
  it("accepts null-prototype ctx dictionaries and preserves special own keys", () => {
    const args = Object.assign(
      Object.create(null),
      JSON.parse('{"__proto__":"arg-proto","constructor":"arg-ctor"}'),
    );
    const inputs = Object.assign(
      Object.create(null),
      JSON.parse('{"__proto__":"input-proto","constructor":"input-ctor"}'),
    );
    const result = runCodeNode(
      "(ctx) => [ctx.args['__proto__'], ctx.args.constructor, ctx.inputs['__proto__'], ctx.inputs.constructor].join('|')",
      { args, inputs },
    );
    expect(result).toEqual({
      ok: true,
      value: "arg-proto|arg-ctor|input-proto|input-ctor",
    });
  });

  it("copies only own context keys instead of inherited constructor properties", () => {
    const args = Object.create({ inherited: "not-an-arg" });
    args.own = "yes";
    const result = runCodeNode(
      "(ctx) => [ctx.args.own, typeof ctx.args.inherited, typeof ctx.args.constructor].join('|')",
      { args, inputs: {} },
    );
    expect(result).toEqual({ ok: true, value: "yes|undefined|undefined" });
  });

  it("handles a null ctx and null-prototype arrays without throwing", () => {
    expect(runCodeNode("'ok'", null as unknown as CodeNodeCtx)).toEqual({
      ok: true,
      value: "ok",
    });
    const result = runCodeNode(
      "(ctx) => { const a = ['x']; Object.setPrototypeOf(a, null); return a; }",
      base,
    );
    expect(result).toEqual({ ok: true, value: ["x"] });
  });

  it("reports uncoercible array items and hostile thrown values as failures", () => {
    const badArray = runCodeNode("(ctx) => [Object.create(null)]", base);
    expect(badArray.ok).toBe(false);
    expect(badArray.error).toContain("cannot be serialized");

    const thrown = runCodeNode("(ctx) => { throw Object.create(null); }", base);
    expect(thrown.ok).toBe(false);
    expect(typeof thrown.error).toBe("string");
  });

  it("treats explicit null and undefined module exports as empty values", () => {
    expect(runCodeNode("module.exports = null;", base)).toEqual({
      ok: true,
      value: "",
    });
    expect(runCodeNode("module.exports = undefined;", base)).toEqual({
      ok: true,
      value: "",
    });
  });
});
