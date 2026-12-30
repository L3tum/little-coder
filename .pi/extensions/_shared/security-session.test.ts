// Shared per-session security state tests — security-session.mjs
// (the file-backed override store + the gate-approval marker protocol that
// the double-prompt fix depends on).
//
// Hermeticity: getAgentDir() honors $PI_CODING_AGENT_DIR, so each test
// points it at a fresh scratch dir and restores the env in finally.

import { describe, it, expect } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import {
  clearSecuritySessionOverrides,
  consumeGateApproval,
  markGateApproval,
  readSecuritySessionOverrides,
  sanitizeSecurityId,
  sweepSecurityApprovalDir,
  writeSecuritySessionOverrides,
} from "./security-session.mjs";

function withAgentDir(fn: any) {
  const dir = mkdtempSync(join(tmpdir(), "ss-agent-"));
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    return fn(dir);
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withAgentDirAsync(fn: any) {
  const dir = mkdtempSync(join(tmpdir(), "ss-agent-async-"));
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    return await fn(dir);
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  }
}

function deferred<T = any>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: any) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Eval workers keep the regression self-contained in this focused test file.
// They start together on a SharedArrayBuffer barrier, then perform disjoint
// read-modify-write updates in separate module isolates.
const concurrentWorkerSource = `
const { parentPort, workerData } = require("node:worker_threads");
(async () => {
  process.env.PI_CODING_AGENT_DIR = workerData.agentDir;
  const store = await import(workerData.moduleUrl);
  parentPort.postMessage({ type: "ready" });
  Atomics.wait(workerData.gate, 1, 0);
  const results = [];
  for (let index = 0; index < workerData.writesPerWorker; index++) {
    const command = "worker-" + workerData.workerId + "-" + index;
    results.push(store.writeSecuritySessionOverrides(workerData.sessionId, {
      prefixes: { [command]: "allow" },
      exactPrefixes: { [command]: true },
    }));
  }
  parentPort.postMessage({ type: "done", results });
})().catch((error) => {
  parentPort.postMessage({ type: "error", error: String(error) });
});
`;

async function runConcurrentWorkerWrites(
  agentDir: any,
  sessionId: any,
  workerCount: any,
  writesPerWorker: any,
) {
  const gate = new Int32Array(new SharedArrayBuffer(8));
  const moduleUrl = new URL("./security-session.mjs", import.meta.url).href;
  const handles = [];
  try {
    for (let workerId = 0; workerId < workerCount; workerId++) {
      const ready = deferred();
      const done = deferred();
      const worker = new Worker(concurrentWorkerSource, {
        eval: true,
        workerData: {
          agentDir,
          sessionId,
          workerId,
          writesPerWorker,
          moduleUrl,
          gate,
        },
      });
      handles.push({ worker, ready, done });
      worker.on("message", (message) => {
        if (message.type === "ready") ready.resolve!(undefined);
        else if (message.type === "done") done.resolve!(message.results);
        else if (message.type === "error") {
          const error = new Error(message.error);
          ready.reject!(error);
          done.reject!(error);
        }
      });
      worker.on("error", (error) => {
        ready.reject!(error);
        done.reject!(error);
      });
    }
    await Promise.all(handles.map((handle) => handle.ready.promise));
    Atomics.store(gate, 1, 1);
    Atomics.notify(gate, 1);
    const batches = await Promise.all(
      handles.map((handle) => handle.done.promise),
    );
    return batches.flat();
  } finally {
    await Promise.all(handles.map((handle) => handle.worker.terminate()));
  }
}

const overrideFile = (agentDir: any, id: any) =>
  join(agentDir, "security-session", `${sanitizeSecurityId(id)}.json`);
const approvalFile = (agentDir: any, id: any) =>
  join(agentDir, "security-approval", `${sanitizeSecurityId(id)}.json`);

describe("sanitizeSecurityId", () => {
  it("keeps safe ids verbatim and hashes ids whose characters were replaced", () => {
    expect(sanitizeSecurityId("abc-123_XY.z")).toBe("abc-123_XY.z");
    expect(sanitizeSecurityId("a/b c$d")).toMatch(/^a-b-c-d-h-[0-9a-f]{16}$/);
  });

  it("does not collide when different ids sanitize to the same string", () => {
    const ids = ["a/b", "a\\b", "a?b", "\uD800", "\uDC00"];
    const names = ids.map((id) => sanitizeSecurityId(id));
    expect(new Set(names).size).toBe(ids.length);
    for (const name of names) expect(name).toMatch(/-h-[0-9a-f]{16}$/);

    // A safe id deliberately equal to a generated name is reserved too.
    const generated = sanitizeSecurityId("a/b");
    expect(generated).not.toBeNull();
    expect(sanitizeSecurityId(generated!)).not.toBe(generated);
  });

  it("falls back to a sha256-based name for overlong ids (distinct ids stay distinct)", () => {
    // Every character maps to itself or '-', so a non-empty id always
    // sanitizes to something; the hashed fallback is the OVERLONG case.
    const a = sanitizeSecurityId("x".repeat(65));
    const b = sanitizeSecurityId("y".repeat(65));
    expect(a).toMatch(/^h-[0-9a-f]{16}$/);
    expect(b).toMatch(/^h-[0-9a-f]{16}$/);
    expect(a).not.toBe(b); // distinct overlong ids stay distinct
    // 64 chars is the boundary — kept verbatim.
    expect(sanitizeSecurityId("x".repeat(64))).toBe("x".repeat(64));
  });

  it("returns null for non-strings and the empty string", () => {
    expect(sanitizeSecurityId(null as any)).toBeNull();
    expect(sanitizeSecurityId(5 as any)).toBeNull();
    expect(sanitizeSecurityId("")).toBeNull();
  });
});

describe("session override store (read/write/clear)", () => {
  it("round-trips all five fields and a partial field set", () => {
    withAgentDir((agentDir: any) => {
      const full = {
        python: "allow",
        typescript: "deny",
        dangerous: "ask",
        paths: "deny",
        prefixes: "ask",
      };
      expect(writeSecuritySessionOverrides("s1", full as any)).toBe(true);
      expect(readSecuritySessionOverrides("s1")).toEqual(full);
      // Partial round-trip.
      expect(writeSecuritySessionOverrides("s1", { paths: "allow" })).toBe(
        true,
      );
      expect(readSecuritySessionOverrides("s1")).toEqual({
        ...full,
        paths: "allow",
      });
      expect(statSync(overrideFile(agentDir, "s1")).mode & 0o777).toBe(0o600);
    });
  });

  it("round-trips exact command markers and clears them on prefix updates", () => {
    withAgentDir(() => {
      const command = "curl -s https://api.example.com";
      expect(
        writeSecuritySessionOverrides("exact-1", {
          prefixes: { [command]: "allow", "mkdir ": "allow" },
          exactPrefixes: { [command]: true },
        }),
      ).toBe(true);
      expect(readSecuritySessionOverrides("exact-1")).toEqual({
        prefixes: { [command]: "allow", "mkdir ": "allow" },
        exactPrefixes: { [command]: true },
      });

      // A user prefix update without an exact marker turns the entry back
      // into an ordinary word-boundary prefix; unrelated entries survive.
      expect(
        writeSecuritySessionOverrides("exact-1", {
          prefixes: { [command]: "allow" },
        }),
      ).toBe(true);
      expect(readSecuritySessionOverrides("exact-1")).toEqual({
        prefixes: { [command]: "allow", "mkdir ": "allow" },
      });
    });
  });

  it("keeps unrelated exact approvals during partial and per-entry writes", () => {
    withAgentDir(() => {
      const first = "sleep 0";
      const second = "mkdir ";
      expect(
        writeSecuritySessionOverrides("exact-2", {
          prefixes: { [first]: "allow", [second]: "allow" },
          exactPrefixes: { [first]: true, [second]: true },
        }),
      ).toBe(true);
      // An unrelated policy update must not turn either approval back into
      // an ordinary prefix.
      expect(writeSecuritySessionOverrides("exact-2", { python: "deny" })).toBe(
        true,
      );
      expect(readSecuritySessionOverrides("exact-2")).toEqual({
        python: "deny",
        prefixes: { [first]: "allow", [second]: "allow" },
        exactPrefixes: { [first]: true, [second]: true },
      });
      // Updating one prefix clears only that command's marker.
      expect(
        writeSecuritySessionOverrides("exact-2", {
          prefixes: { [first]: "allow" },
        }),
      ).toBe(true);
      expect(readSecuritySessionOverrides("exact-2")).toEqual({
        python: "deny",
        prefixes: { [first]: "allow", [second]: "allow" },
        exactPrefixes: { [second]: true },
      });
    });
  });

  it("preserves exact overlays across ask/deny entries and blanket prefix writes", () => {
    withAgentDir(() => {
      const command = "printf exact-overlay";
      expect(
        writeSecuritySessionOverrides("exact-overlay", {
          prefixes: { [command]: "allow" },
          exactPrefixes: { [command]: true },
        }),
      ).toBe(true);

      for (const policy of ["ask", "deny"] as const) {
        expect(
          writeSecuritySessionOverrides("exact-overlay", {
            prefixes: { [command]: policy },
          }),
        ).toBe(true);
        expect(readSecuritySessionOverrides("exact-overlay")).toEqual({
          prefixes: { [command]: policy },
          exactPrefixes: { [command]: true },
        });
      }

      // Blanket strings do not erase overlays, and replacing that blanket
      // with an ask/deny entry preserves them as well.
      expect(
        writeSecuritySessionOverrides("exact-overlay", { prefixes: "deny" }),
      ).toBe(true);
      expect(
        readSecuritySessionOverrides("exact-overlay")?.exactPrefixes,
      ).toEqual({ [command]: true });
      expect(
        writeSecuritySessionOverrides("exact-overlay", {
          prefixes: { [command]: "ask" },
        }),
      ).toBe(true);
      expect(readSecuritySessionOverrides("exact-overlay")).toEqual({
        prefixes: { [command]: "ask" },
        exactPrefixes: { [command]: true },
      });
    });
  });

  it("applies same-call exact markers on blanket and ask/deny prefix writes", () => {
    withAgentDir(() => {
      const command = "printf same-call-overlay";
      const session = "exact-same-call";
      expect(
        writeSecuritySessionOverrides(session, {
          prefixes: { [command]: "ask" },
          exactPrefixes: { [command]: true },
        }),
      ).toBe(true);
      expect(readSecuritySessionOverrides(session)).toEqual({
        prefixes: { [command]: "ask" },
        exactPrefixes: { [command]: true },
      });

      // Clear only the overlay, then supply it together with a blanket.
      expect(
        writeSecuritySessionOverrides(session, { exactPrefixes: null }),
      ).toBe(true);
      expect(
        writeSecuritySessionOverrides(session, {
          prefixes: "deny",
          exactPrefixes: { [command]: true },
        }),
      ).toBe(true);
      expect(readSecuritySessionOverrides(session)).toEqual({
        prefixes: "deny",
        exactPrefixes: { [command]: true },
      });

      // And together with a per-entry deny update.
      expect(
        writeSecuritySessionOverrides(session, { exactPrefixes: null }),
      ).toBe(true);
      expect(
        writeSecuritySessionOverrides(session, {
          prefixes: { [command]: "deny" },
          exactPrefixes: { [command]: true },
        }),
      ).toBe(true);
      expect(readSecuritySessionOverrides(session)).toEqual({
        prefixes: { [command]: "deny" },
        exactPrefixes: { [command]: true },
      });
    });
  });

  it("round-trips a standalone exact marker map across unrelated writes", () => {
    withAgentDir(() => {
      const command = "sleep 0";
      expect(
        writeSecuritySessionOverrides("exact-3", {
          exactPrefixes: { [command]: true },
        }),
      ).toBe(true);
      expect(readSecuritySessionOverrides("exact-3")).toEqual({
        exactPrefixes: { [command]: true },
      });
      expect(writeSecuritySessionOverrides("exact-3", { python: "deny" })).toBe(
        true,
      );
      expect(readSecuritySessionOverrides("exact-3")).toEqual({
        python: "deny",
        exactPrefixes: { [command]: true },
      });
      // Invalid per-entry values become an explicit deny without discarding
      // the standalone exact marker.
      expect(
        writeSecuritySessionOverrides("exact-3", {
          prefixes: { invalid: "ALWAYS" } as any,
        }),
      ).toBe(true);
      expect(readSecuritySessionOverrides("exact-3")).toEqual({
        python: "deny",
        prefixes: { invalid: "deny" },
        exactPrefixes: { [command]: true },
      });
    });
  });

  it("merges read-modify-write: later writes keep untouched fields", () => {
    withAgentDir(() => {
      expect(writeSecuritySessionOverrides("s2", { python: "deny" })).toBe(
        true,
      );
      expect(writeSecuritySessionOverrides("s2", { prefixes: "allow" })).toBe(
        true,
      );
      // The store is a flat read-modify-write object: the second write sees
      // the first and the union is what a reader gets.
      expect(readSecuritySessionOverrides("s2")).toEqual({
        python: "deny",
        prefixes: "allow",
      });
    });
  });

  it("loses no disjoint entries during concurrent worker-thread RMW", async () => {
    await withAgentDirAsync(async (agentDir: any) => {
      const sessionId = "worker-rmw";
      const workerCount = 6;
      const writesPerWorker = 5;
      const results = await runConcurrentWorkerWrites(
        agentDir,
        sessionId,
        workerCount,
        writesPerWorker,
      );
      expect(results).toHaveLength(workerCount * writesPerWorker);
      expect(results.every((result) => result === true)).toBe(true);

      const prefixes: Record<string, string> = {};
      const exactPrefixes: Record<string, boolean> = {};
      for (let workerId = 0; workerId < workerCount; workerId++) {
        for (let index = 0; index < writesPerWorker; index++) {
          const command = `worker-${workerId}-${index}`;
          prefixes[command] = "allow";
          exactPrefixes[command] = true;
        }
      }
      expect(readSecuritySessionOverrides(sessionId)).toEqual({
        prefixes,
        exactPrefixes,
      });
      expect(existsSync(`${overrideFile(agentDir, sessionId)}.lock`)).toBe(
        false,
      );
    });
  }, 20_000);

  it("null/undefined values remove a key; an empty result deletes the file", () => {
    withAgentDir((agentDir: any) => {
      writeSecuritySessionOverrides("s3", {
        python: "allow",
        paths: "deny",
      });
      expect(writeSecuritySessionOverrides("s3", { python: null })).toBe(true);
      expect(readSecuritySessionOverrides("s3")).toEqual({ paths: "deny" });
      expect(writeSecuritySessionOverrides("s3", { paths: undefined })).toBe(
        true,
      );
      // Nothing left → file deleted.
      expect(readSecuritySessionOverrides("s3")).toBeNull();
      expect(existsSync(overrideFile(agentDir, "s3"))).toBe(false);
    });
  });

  it("keeps repeated removals as clean no-ops and malformed partials deny", () => {
    withAgentDir((agentDir: any) => {
      const key = "/tmp/.env";
      writeSecuritySessionOverrides("remove-noop", {
        paths: { [key]: "allow" },
      });
      writeSecuritySessionOverrides("remove-noop", {
        paths: { [key]: null },
      });
      expect(existsSync(overrideFile(agentDir, "remove-noop"))).toBe(false);
      writeSecuritySessionOverrides("remove-noop", {
        paths: { [key]: null },
      });
      expect(readSecuritySessionOverrides("remove-noop")).toBeNull();
      expect(existsSync(overrideFile(agentDir, "remove-noop"))).toBe(false);
      expect(writeSecuritySessionOverrides("remove-noop", 5 as any)).toBe(true);
      expect(readSecuritySessionOverrides("remove-noop")).toEqual({
        python: "deny",
        typescript: "deny",
        dangerous: "deny",
        paths: "deny",
        prefixes: "deny",
      });
    });
  });

  it("ignores unknown keys and turns invalid policy values into deny", () => {
    withAgentDir(() => {
      expect(
        writeSecuritySessionOverrides("s4", { bash: "allow" } as any),
      ).toBe(true);
      expect(
        writeSecuritySessionOverrides("s4", { python: "ALWAYS" } as any),
      ).toBe(true);
      expect(
        writeSecuritySessionOverrides("s4", { typescript: 5 } as any),
      ).toBe(true);
      expect(readSecuritySessionOverrides("s4")).toEqual({
        python: "deny",
        typescript: "deny",
      });
    });
  });

  it("unknown session id → null (never throws); bad id → false, no crash", () => {
    withAgentDir(() => {
      expect(readSecuritySessionOverrides("never-written")).toBeNull();
      expect(readSecuritySessionOverrides("")).toBeNull();
      expect(readSecuritySessionOverrides(null)).toBeNull();
      expect(writeSecuritySessionOverrides("", { paths: "deny" })).toBe(false);
      expect(writeSecuritySessionOverrides(null, { paths: "deny" })).toBe(
        false,
      );
      // Distinct ids never collide.
      writeSecuritySessionOverrides("id-a", { paths: "deny" });
      writeSecuritySessionOverrides("id-b", { paths: "allow" });
      expect(readSecuritySessionOverrides("id-a")).toEqual({ paths: "deny" });
      expect(readSecuritySessionOverrides("id-b")).toEqual({ paths: "allow" });
    });
  });

  it("exotic ids round-trip without sharing files after sanitization", () => {
    withAgentDir((agentDir: any) => {
      const ids = ["a/b", "a\\b", "café☕", "###"];
      const policies = ["allow", "deny", "ask", "deny"] as const;
      for (const [index, id] of ids.entries()) {
        expect(
          writeSecuritySessionOverrides(id, { prefixes: policies[index] }),
        ).toBe(true);
      }
      for (const [index, id] of ids.entries())
        expect(readSecuritySessionOverrides(id)).toEqual({
          prefixes: policies[index],
        });
      expect(
        readdirSync(join(agentDir, "security-session")).filter((entry) =>
          entry.endsWith(".json"),
        ),
      ).toHaveLength(ids.length);
    });
  });

  it("malformed store files fail closed while preserving valid fields", () => {
    withAgentDir((agentDir: any) => {
      const file = overrideFile(agentDir, "bad");
      const denyAll = {
        python: "deny",
        typescript: "deny",
        dangerous: "deny",
        paths: "deny",
        prefixes: "deny",
      };
      mkdirSync(join(agentDir, "security-session"), { recursive: true });
      writeFileSync(file, "not json{{{");
      expect(readSecuritySessionOverrides("bad")).toEqual(denyAll);
      // A valid field is retained; its invalid sibling becomes deny.
      writeFileSync(file, JSON.stringify({ python: 5, typescript: "ask" }));
      expect(readSecuritySessionOverrides("bad")).toEqual({
        python: "deny",
        typescript: "ask",
      });
      writeFileSync(file, JSON.stringify([1, 2]));
      expect(readSecuritySessionOverrides("bad")).toEqual(denyAll);
      // Unknown keys do not invalidate a separately valid field.
      writeFileSync(file, JSON.stringify({ python: "ask", junk: 1 }));
      expect(readSecuritySessionOverrides("bad")).toEqual({ python: "ask" });
    });
  });

  it("clearSecuritySessionOverrides is idempotent and removes the file", () => {
    withAgentDir((agentDir: any) => {
      writeSecuritySessionOverrides("s5", { dangerous: "deny" });
      expect(clearSecuritySessionOverrides("s5")).toBe(true);
      expect(readSecuritySessionOverrides("s5")).toBeNull();
      expect(existsSync(overrideFile(agentDir, "s5"))).toBe(false);
      // Idempotent (never did either).
      expect(clearSecuritySessionOverrides("s5")).toBe(true);
      expect(clearSecuritySessionOverrides("never-was")).toBe(true);
    });
  });

  it("per-entry objects round-trip on paths/prefixes alongside blanket strings", () => {
    withAgentDir((agentDir: any) => {
      const full = {
        python: "allow",
        typescript: "deny",
        paths: { "/abs/.env": "allow", "/abs/key.pem": "deny" },
        prefixes: { "git ": "ask", make: "allow" },
      };
      expect(writeSecuritySessionOverrides("pe1", full as any)).toBe(true);
      expect(readSecuritySessionOverrides("pe1")).toEqual(full);
      // 0600 kept for per-entry docs too.
      expect(statSync(overrideFile(agentDir, "pe1")).mode & 0o777).toBe(0o600);
    });
  });

  it("merges per-entry writes: set/update listed keys, keep the rest", () => {
    withAgentDir(() => {
      writeSecuritySessionOverrides("pe2", {
        paths: { "/a": "allow", "/b": "deny" },
      });
      // Update one, add one — the third key survives.
      expect(
        writeSecuritySessionOverrides("pe2", {
          paths: { "/a": "ask", "/c": "allow" },
        }),
      ).toBe(true);
      expect(readSecuritySessionOverrides("pe2")).toEqual({
        paths: { "/a": "ask", "/b": "deny", "/c": "allow" },
      });
      // prefixes entries are independent of paths entries.
      writeSecuritySessionOverrides("pe2", {
        prefixes: { make: "deny" },
      });
      expect(readSecuritySessionOverrides("pe2")).toEqual({
        paths: { "/a": "ask", "/b": "deny", "/c": "allow" },
        prefixes: { make: "deny" },
      });
    });
  });

  it("round-trips __proto__ keys in per-entry and exact-prefix dictionaries", () => {
    withAgentDir(() => {
      const id = "proto-keys";
      expect(
        writeSecuritySessionOverrides(id, {
          prefixes: { safe: "deny" },
          exactPrefixes: { safe: true },
        }),
      ).toBe(true);
      const update = JSON.parse(
        '{"prefixes":{"__proto__":"allow","other":"ask"},"exactPrefixes":{"__proto__":true,"other":true}}',
      );
      expect(writeSecuritySessionOverrides(id, update)).toBe(true);

      const loaded = readSecuritySessionOverrides(id);
      expect(loaded).not.toBeNull();
      const prefixes = loaded!.prefixes as Record<string, unknown>;
      const exact = loaded!.exactPrefixes as Record<string, unknown>;
      expect(Object.prototype.hasOwnProperty.call(prefixes, "__proto__")).toBe(
        true,
      );
      expect(prefixes.__proto__).toBe("allow");
      expect(prefixes.safe).toBe("deny");
      expect(prefixes.other).toBe("ask");
      expect(Object.prototype.hasOwnProperty.call(exact, "__proto__")).toBe(
        true,
      );
      expect(exact.__proto__).toBe(true);
      expect(exact.safe).toBe(true);
      expect(exact.other).toBe(true);
    });
  });

  it("per-entry removal via null deletes ONE entry; an emptied map removes the field", () => {
    withAgentDir((agentDir: any) => {
      writeSecuritySessionOverrides("pe3", {
        paths: { "/a": "allow", "/b": "deny" },
        prefixes: { make: "ask" },
      });
      expect(
        writeSecuritySessionOverrides("pe3", { paths: { "/b": null } }),
      ).toBe(true);
      expect(readSecuritySessionOverrides("pe3")).toEqual({
        paths: { "/a": "allow" },
        prefixes: { make: "ask" },
      });
      // Emptying the last entry of paths removes the field…
      expect(
        writeSecuritySessionOverrides("pe3", { paths: { "/a": undefined } }),
      ).toBe(true);
      expect(readSecuritySessionOverrides("pe3")).toEqual({
        prefixes: { make: "ask" },
      });
      // …and emptying the last field deletes the file.
      expect(
        writeSecuritySessionOverrides("pe3", { prefixes: { make: null } }),
      ).toBe(true);
      expect(readSecuritySessionOverrides("pe3")).toBeNull();
      expect(existsSync(overrideFile(agentDir, "pe3"))).toBe(false);
    });
  });

  it("a blanket string and a per-entry object replace each other (one value per key)", () => {
    withAgentDir(() => {
      // blanket → entries replaces the blanket
      writeSecuritySessionOverrides("pe4", { paths: "deny" });
      writeSecuritySessionOverrides("pe4", { paths: { "/a": "allow" } });
      expect(readSecuritySessionOverrides("pe4")).toEqual({
        paths: { "/a": "allow" },
      });
      // entries → blanket wipes the entry map
      writeSecuritySessionOverrides("pe4", { prefixes: { make: "ask" } });
      writeSecuritySessionOverrides("pe4", { prefixes: "allow" });
      expect(readSecuritySessionOverrides("pe4")).toEqual({
        paths: { "/a": "allow" },
        prefixes: "allow",
      });
    });
  });

  it("malformed per-entry values become deny without losing valid siblings", () => {
    withAgentDir((agentDir: any) => {
      // READ side: a hand-written doc with a bad value keeps the good ones.
      const file = overrideFile(agentDir, "pe5");
      mkdirSync(join(agentDir, "security-session"), { recursive: true });
      writeFileSync(
        file,
        JSON.stringify({
          paths: { "/a": "allow", "/bad": "ALWAYS", "/num": 5 },
          prefixes: [{ not: "an object" }],
          python: "ask",
        }),
      );
      expect(readSecuritySessionOverrides("pe5")).toEqual({
        paths: { "/a": "allow", "/bad": "deny", "/num": "deny" },
        prefixes: "deny",
        python: "ask",
      });
      // An object whose values are ALL invalid still produces deny entries.
      writeFileSync(
        file,
        JSON.stringify({ paths: { "/a": "nope" }, prefixes: "deny" }),
      );
      expect(readSecuritySessionOverrides("pe5")).toEqual({
        paths: { "/a": "deny" },
        prefixes: "deny",
      });
      // An empty per-entry object is malformed state, not a base allow.
      writeFileSync(file, JSON.stringify({ paths: {}, python: "deny" }));
      expect(readSecuritySessionOverrides("pe5")).toEqual({
        paths: "deny",
        python: "deny",
      });
      // WRITE side: invalid entries persist as deny; valid ones do too.
      expect(
        writeSecuritySessionOverrides("pe6", {
          paths: { "/ok": "allow", "/bad": "ALWAYS", "/num": 5 } as any,
        }),
      ).toBe(true);
      expect(readSecuritySessionOverrides("pe6")).toEqual({
        paths: { "/ok": "allow", "/bad": "deny", "/num": "deny" },
      });
    });
  });

  it("string-only keys turn malformed objects/arrays into deny", () => {
    withAgentDir(() => {
      writeSecuritySessionOverrides("pe7", { python: { a: "allow" } } as any);
      expect(readSecuritySessionOverrides("pe7")).toEqual({ python: "deny" });
      writeSecuritySessionOverrides("pe7", {
        python: "allow",
        dangerous: ["deny"],
      } as any);
      expect(readSecuritySessionOverrides("pe7")).toEqual({
        python: "allow",
        dangerous: "deny",
      });
    });
  });

  it("preserves restrictive prefix entries when the exact marker map is malformed", () => {
    withAgentDir((agentDir: any) => {
      const file = overrideFile(agentDir, "bad-exact");
      mkdirSync(join(agentDir, "security-session"), { recursive: true });
      writeFileSync(
        file,
        JSON.stringify({
          prefixes: { "make ": "deny", other: "ask" },
          exactPrefixes: "bad",
        }),
      );
      expect(readSecuritySessionOverrides("bad-exact")).toEqual({
        prefixes: { "make ": "deny", other: "ask", "": "deny" },
        exactPrefixes: { "": false },
      });
      expect(
        writeSecuritySessionOverrides("bad-exact", { exactPrefixes: null }),
      ).toBe(true);
      expect(readSecuritySessionOverrides("bad-exact")).toEqual({
        prefixes: { "make ": "deny", other: "ask" },
      });
    });
  });

  it("string-form files stay backward-compatible (blanket-only docs read unchanged)", () => {
    withAgentDir((agentDir: any) => {
      // A doc written BEFORE per-entry support: flat policy strings.
      const file = overrideFile(agentDir, "legacy");
      mkdirSync(join(agentDir, "security-session"), { recursive: true });
      writeFileSync(
        file,
        JSON.stringify({ paths: "deny", prefixes: "ask", python: "allow" }),
      );
      expect(readSecuritySessionOverrides("legacy")).toEqual({
        paths: "deny",
        prefixes: "ask",
        python: "allow",
      });
      // And the new writer can merge a per-entry update into it, keeping
      // the other fields.
      writeSecuritySessionOverrides("legacy", { paths: { "/a": "allow" } });
      expect(readSecuritySessionOverrides("legacy")).toEqual({
        paths: { "/a": "allow" },
        prefixes: "ask",
        python: "allow",
      });
    });
  });
});

describe("gate-approval markers (the double-prompt protocol)", () => {
  it("mark → consume exactly once; second consume is false", () => {
    withAgentDir((agentDir: any) => {
      expect(markGateApproval("tc-1")).toBe(true);
      expect(existsSync(approvalFile(agentDir, "tc-1"))).toBe(true);
      expect(
        JSON.parse(readFileSync(approvalFile(agentDir, "tc-1"), "utf-8")),
      ).toMatchObject({ toolCallId: "tc-1" });
      expect(consumeGateApproval("tc-1")).toBe(true);
      // Consumed (read + unlinked) — a second consume finds nothing.
      expect(existsSync(approvalFile(agentDir, "tc-1"))).toBe(false);
      expect(consumeGateApproval("tc-1")).toBe(false);
    });
  });

  it("markers are per-id: one call's approval never matches another", () => {
    withAgentDir((agentDir: any) => {
      markGateApproval("tc-a");
      expect(consumeGateApproval("tc-b")).toBe(false);
      // Consuming a foreign id leaves the real marker intact.
      expect(existsSync(approvalFile(agentDir, "tc-a"))).toBe(true);
      expect(consumeGateApproval("tc-a")).toBe(true);
    });
  });

  it("rejects missing and mismatched toolCallId metadata", () => {
    withAgentDir((agentDir: any) => {
      const file = approvalFile(agentDir, "tc-metadata");
      mkdirSync(join(agentDir, "security-approval"), { recursive: true });
      for (const marker of [
        { at: Date.now() }, // legacy marker: no binding
        { toolCallId: "a-different-call", at: Date.now() },
        {},
      ]) {
        writeFileSync(file, JSON.stringify(marker));
        expect(consumeGateApproval("tc-metadata")).toBe(false);
      }
      // A fresh mark replaces the bad metadata and remains consumable.
      expect(markGateApproval("tc-metadata")).toBe(true);
      expect(consumeGateApproval("tc-metadata")).toBe(true);
    });
  });

  it("missing / malformed markers → false (fail-safe: the confirm still fires)", () => {
    withAgentDir((agentDir: any) => {
      expect(consumeGateApproval("no-such-id")).toBe(false);
      const file = approvalFile(agentDir, "tc-bad");
      mkdirSync(join(agentDir, "security-approval"), { recursive: true });
      writeFileSync(file, "{{{ not json");
      expect(consumeGateApproval("tc-bad")).toBe(false);
      writeFileSync(file, JSON.stringify([1, 2]));
      expect(consumeGateApproval("tc-bad")).toBe(false);
      expect(markGateApproval("")).toBe(false);
      expect(markGateApproval(null)).toBe(false);
    });
  });

  it("sweepSecurityApprovalDir removes every marker (idempotent)", () => {
    withAgentDir((agentDir: any) => {
      markGateApproval("l1");
      markGateApproval("l2");
      markGateApproval("l3");
      expect(readdirSync(join(agentDir, "security-approval")).length).toBe(3);
      sweepSecurityApprovalDir();
      expect(readdirSync(join(agentDir, "security-approval"))).toEqual([]);
      // Missing dir → no-op, never throws.
      rmSync(join(agentDir, "security-approval"), { recursive: true });
      expect(() => sweepSecurityApprovalDir()).not.toThrow();
    });
  });
});
