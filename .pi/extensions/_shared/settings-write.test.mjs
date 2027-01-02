// Shared settings writer tests — settings-write.mjs (the ONE implementation
// of the atomic + locked settings write protocol, delegated to by both the
// launcher's writeGlobalSettingsJson and the TS updateGlobalSettings).
//
// Vitest (the repo test runner is `vitest run`). The cross-process lock pin
// is the version the delete was pointing at: the shared module's
// lock (sidecar <settings.json>.lock on the settings dir, realpath: false)
// is genuinely cross-process.

import { describe, it, expect } from "vitest";
import { spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error -- proper-lockfile does not ship TypeScript declarations.
import lockfile from "proper-lockfile";
import {
  acquireSettingsLock,
  atomicWriteJson,
  updateSettingsFile,
} from "./settings-write.mjs";

/** @param {string} name @returns {string} */
function mkTmp(name) {
  return mkdtempSync(join(tmpdir(), `sw-${name}-`));
}

describe("settings-write.mjs (shared locked atomic writer)", () => {
  it("missing file → creates it (parents included), 0600, no temp left, lock re-acquirable", async () => {
    const root = mkTmp("w1");
    try {
      const path = join(root, "deep", "nested", "settings.json");
      const res = await updateSettingsFile(path, (doc) => {
        doc.little_coder = { bash_allow: ["make "] };
      });
      expect(res.ok).toBe(true);
      expect(res.path).toBe(path);
      expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({
        little_coder: { bash_allow: ["make "] },
      });
      expect(statSync(path).mode & 0o777).toBe(0o600);
      // Atomic write leaves no temp file behind.
      expect(existsSync(`${path}.tmp-${process.pid}`)).toBe(false);
      // The lock is fully released after the write (re-acquirable; the
      // sidecar itself is removed by proper-lockfile on a clean unlock).
      const release = await acquireSettingsLock(path);
      expect(typeof release).toBe("function");
      await release();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("W1b: existing file is read under the lock, mutated, rewritten (siblings preserved)", async () => {
    const root = mkTmp("w1b");
    try {
      const path = join(root, "settings.json");
      writeFileSync(
        path,
        JSON.stringify({ a: 1, keep: [true] }, null, 2) + "\n",
      );
      const res = await updateSettingsFile(path, (doc) => {
        doc.b = 2;
      });
      expect(res.ok).toBe(true);
      expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({
        a: 1,
        keep: [true],
        b: 2,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("cross-process — a child OS process holding the lock makes updateSettingsFile refuse, naming the lock path", async () => {
    const root = mkTmp("w2");
    try {
      const path = join(root, "settings.json");
      const lockPath = path + ".lock";
      // A real second process holds the SAME lockfile the shared module uses.
      const child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import lockfile from "proper-lockfile";
           const release = await lockfile.lock(${JSON.stringify(root)}, {
             realpath: false,
             lockfilePath: ${JSON.stringify(lockPath)},
           });
           console.log("held");
           for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 100));
           await release();
           process.exit(0);`,
        ],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      const held = await new Promise((resolve) => {
        let buf = "";
        child.stdout.on("data", (d) => {
          buf += d;
          if (buf.includes("held")) resolve(true);
        });
      });
      expect(held).toBe(true);
      try {
        const start = Date.now();
        const res = await updateSettingsFile(path, (doc) => {
          doc.x = 1;
        });
        // Async 10 × ~20 ms ≈ 200 ms — no busy-wait, comfortably under 5 s.
        expect(Date.now() - start).toBeLessThan(5_000);
        expect(res.ok).toBe(false);
        expect(res.error).toContain(lockPath);
        expect(res.error).toMatch(/lock/i);
        // The file was never created/modified by the blocked writer.
        expect(existsSync(path)).toBe(false);
      } finally {
        child.kill();
        await new Promise((r) => child.once("exit", r));
      }
      // After release is gone the write succeeds (proves the failure was
      // the lock, not the module).
      const ok = await updateSettingsFile(path, (doc) => {
        doc.x = 1;
      });
      expect(ok.ok).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("malformed existing file is REFUSED (never clobbered), ok:false with the reconciled message", async () => {
    const root = mkTmp("w5");
    try {
      const path = join(root, "settings.json");
      writeFileSync(path, "{not-json");
      const res = await updateSettingsFile(path, (doc) => {
        doc.x = 1;
      });
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/malformed JSON/);
      expect(readFileSync(path, "utf-8")).toBe("{not-json");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("W5b: non-object root is refused", async () => {
    const root = mkTmp("w5b");
    try {
      const path = join(root, "settings.json");
      writeFileSync(path, "[1, 2]");
      const res = await updateSettingsFile(path, () => {});
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/not a JSON object/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("W5c: malformed pi-better-openai.json is refused, naming THAT file (basename generalized)", async () => {
    const root = mkTmp("w5c");
    try {
      const path = join(root, "pi-better-openai.json");
      writeFileSync(path, "{broken");
      const res = await updateSettingsFile(path, (doc) => {
        doc.footer = { mode: "off" };
      });
      expect(res.ok).toBe(false);
      expect(res.error).toContain("pi-better-openai.json");
      expect(res.error).toMatch(/malformed JSON/);
      expect(readFileSync(path, "utf-8")).toBe("{broken");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("W5d: non-object pi-better-openai.json is refused, naming that file", async () => {
    const root = mkTmp("w5d");
    try {
      const path = join(root, "pi-better-openai.json");
      writeFileSync(path, "[1]");
      const res = await updateSettingsFile(path, () => {});
      expect(res.ok).toBe(false);
      expect(res.error).toContain("pi-better-openai.json");
      expect(res.error).toMatch(/not a JSON object/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("repair: ZERO-LENGTH machine state self-heals (the incident: a truncated slot file must not brick concurrency)", async () => {
    const root = mkTmp("r1");
    try {
      const path = join(root, "little-coder-concurrency.json");
      writeFileSync(path, "");
      const res = await updateSettingsFile(
        path,
        (doc) => {
          doc.slots = [{ pid: 42 }];
        },
        { repair: true },
      );
      expect(res.ok).toBe(true);
      expect(res.repaired).toMatch(/malformed JSON/);
      expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({
        slots: [{ pid: 42 }],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("repair: garbage content is replaced under the same lock, annotated with the reason", async () => {
    const root = mkTmp("r2");
    try {
      const path = join(root, "state.json");
      writeFileSync(path, "{not-json");
      const res = await updateSettingsFile(
        path,
        (doc) => {
          doc.x = 1;
        },
        { repair: true },
      );
      expect(res.ok).toBe(true);
      expect(res.repaired).toMatch(/malformed JSON/);
      expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({ x: 1 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("repair: retains complete live records from a truncated document", async () => {
    const root = mkTmp("r2-live");
    try {
      const path = join(root, "state.json");
      const live = {
        slotId: "live",
        pid: process.pid,
        startedAt: new Date().toISOString(),
      };
      const raw = JSON.stringify(
        {
          slots: [
            live,
            { slotId: "cut", pid: process.pid, startedAt: "2020-01-01" },
          ],
          degraded: [],
        },
        null,
        2,
      );
      const cutAt = raw.indexOf('"slotId": "cut"') + '"slotId": "cut"'.length;
      expect(cutAt).toBeGreaterThan(0);
      // Keep the first complete lease and truncate the second one after its
      // id; the incomplete record must not be resurrected as a partial slot.
      writeFileSync(path, raw.slice(0, cutAt));
      const res = await updateSettingsFile(
        path,
        (doc) => {
          doc.slots.push({ slotId: "new", pid: process.pid });
        },
        { repair: true },
      );
      expect(res.ok).toBe(true);
      expect(res.repaired).toMatch(/malformed JSON/);
      const saved = /** @type {{slots: Array<{slotId: string}>}} */ (
        JSON.parse(readFileSync(path, "utf-8"))
      );
      expect(saved.slots.map((slot) => slot.slotId)).toEqual(["live", "new"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("repair: non-object root also self-heals", async () => {
    const root = mkTmp("r3");
    try {
      const path = join(root, "state.json");
      writeFileSync(path, "[1, 2]");
      const res = await updateSettingsFile(
        path,
        (doc) => {
          doc.ok = true;
        },
        { repair: true },
      );
      expect(res.ok).toBe(true);
      expect(res.repaired).toMatch(/not a JSON object/);
      expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({ ok: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("repair: a no-op mutate (false) skips the write — the bad file survives to be retried next write", async () => {
    const root = mkTmp("r4");
    try {
      const path = join(root, "state.json");
      writeFileSync(path, "");
      const res = await updateSettingsFile(path, () => false, {
        repair: true,
      });
      expect(res.ok).toBe(true);
      expect(readFileSync(path, "utf-8")).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("repair: a VALID document is untouched by the policy (no repaired flag, normal RMW)", async () => {
    const root = mkTmp("r5");
    try {
      const path = join(root, "state.json");
      writeFileSync(path, JSON.stringify({ slots: [1] }));
      const res = await updateSettingsFile(
        path,
        (doc) => {
          doc.slots.push(2);
        },
        { repair: true },
      );
      expect(res.ok).toBe(true);
      expect(res.repaired).toBeUndefined();
      expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({
        slots: [1, 2],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("concurrent updateSettingsFile calls — no lost update (lock + under-lock re-read)", async () => {
    const root = mkTmp("w6");
    try {
      const path = join(root, "settings.json");
      const n = 5;
      // A generous retry budget (200 × 5 ms = 1 s per writer) so the
      // test drives to completion rather than depending on the ~200 ms
      // production budget surviving a slow/loaded CI.
      const opts = { maxRetries: 200, retryDelayMs: 5 };
      const results = await Promise.all(
        Array.from({ length: n }, () =>
          updateSettingsFile(
            path,
            (doc) => {
              doc.count = /** @type {number} */ (doc.count ?? 0) + 1;
            },
            opts,
          ),
        ),
      );
      // Every writer must have won the lock (ok:true) — a starved writer
      // would return ok:false and leave count < n.
      expect(results.every((r) => r.ok)).toBe(true);
      expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({ count: n });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("acquireSettingsLock: resolves to the release function; a nested acquisition while held fails GRACEFULLY (ELOCKED, no deadlock)", async () => {
    const root = mkTmp("lock");
    try {
      const path = join(root, "settings.json");
      const release = await acquireSettingsLock(path);
      expect(typeof release).toBe("function");
      // proper-lockfile 4.x does NOT allow same-PID re-entrancy: while the
      // outer lock is held, an inner updateSettingsFile retries the manual
      // 10 × ~20 ms loop and then REFUSES with ok:false naming the lock
      // path — it never hangs/deadlocks. After release, the write succeeds.
      const start = Date.now();
      const res = await updateSettingsFile(path, (doc) => {
        doc.inner = true;
      });
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/lock/i);
      expect(Date.now() - start).toBeLessThan(5_000);
      await release();
      const ok = await updateSettingsFile(path, (doc) => {
        doc.inner = true;
      });
      expect(ok.ok).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("atomicWriteJson: writes pretty JSON + newline, 0600, temp name is <path>.tmp-<pid>", () => {
    const root = mkTmp("awj");
    try {
      const path = join(root, "settings.json");
      atomicWriteJson(path, { z: [1, 2] });
      expect(readFileSync(path, "utf-8")).toBe(
        JSON.stringify({ z: [1, 2] }, null, 2) + "\n",
      );
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(existsSync(`${path}.tmp-${process.pid}`)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("atomicWriteJson: a stale <path>.tmp-<pid> from a crashed writer is unlinked and the write succeeds (EEXIST retry-once)", () => {
    const root = mkTmp("eexist");
    try {
      const path = join(root, "settings.json");
      // Simulate a crashed writer: the temp exists with junk content.
      writeFileSync(`${path}.tmp-${process.pid}`, "stale junk", {
        mode: 0o600,
      });
      atomicWriteJson(path, { recovered: true });
      expect(readFileSync(path, "utf-8")).toBe(
        JSON.stringify({ recovered: true }, null, 2) + "\n",
      );
      expect(existsSync(`${path}.tmp-${process.pid}`)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("atomicWriteJson: a planted SYMLINK at the temp path is refused (never followed, never replaced, target intact)", () => {
    const root = mkTmp("sym");
    try {
      const path = join(root, "settings.json");
      const target = join(root, "secret.txt");
      writeFileSync(target, "precious");
      // Plant a symlink where the writer will create its temp file.
      const tmp = `${path}.tmp-${process.pid}`;
      symlinkSync(target, tmp);
      // The write is refused — it must not follow the symlink to its target.
      expect(() => atomicWriteJson(path, { x: 1 })).toThrow();
      // The symlink is intact (not replaced with a regular file)...
      expect(lstatSync(tmp).isSymbolicLink()).toBe(true);
      // ...its target is untouched, and the settings file was never written.
      expect(readFileSync(target, "utf-8")).toBe("precious");
      expect(existsSync(path)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("updateSettingsFile: a throwing mutate → ok:false, file untouched, lock released", async () => {
    const root = mkTmp("tmutate");
    try {
      const path = join(root, "settings.json");
      writeFileSync(path, JSON.stringify({ a: 1 }, null, 2) + "\n");
      const before = readFileSync(path, "utf-8");
      const res = await updateSettingsFile(path, () => {
        throw new Error("boom");
      });
      expect(res.ok).toBe(false);
      expect(res.error).toContain("boom");
      // The file is byte-identical (the throw happened before the write).
      expect(readFileSync(path, "utf-8")).toBe(before);
      // The lock was released: a subsequent write succeeds.
      const ok = await updateSettingsFile(path, (doc) => {
        doc.b = 2;
      });
      expect(ok.ok).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("acquireSettingsLock: non-ELOCKED error rejects immediately (not retried 200 ms)", async () => {
    // A settings path whose dirname is a FILE → mkdirSync throws ENOTDIR,
    // which is non-ELOCKED and must surface raw, fast.
    const root = mkTmp("notdir");
    try {
      const notDir = join(root, "notdir");
      writeFileSync(notDir, "i am a file");
      const path = join(notDir, "child", "settings.json");
      const start = Date.now();
      await expect(acquireSettingsLock(path)).rejects.toThrow(/ENOTDIR/);
      expect(Date.now() - start).toBeLessThan(500);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("W7: two DIFFERENT files in the SAME dir locked concurrently in-process do not corrupt the lock registry (regression: updateLock TypeError 'updateTimeout')", async () => {
    // proper-lockfile keeps a module-global `locks` map keyed by the
    // RESOURCE path. With the old dir-keyed resource, settings.json and a
    // little-coder-*.json sidecar in the agent dir shared ONE registry
    // entry: the second in-process lock() overwrote the first's entry, and
    // either release then deleted the still-armed lock's entry — whose
    // mtime-refresh timer (min 1 s) threw `TypeError: Cannot read
    // properties of undefined (reading 'updateTimeout')` from the unref'd
    // setTimeout, killing pi with an uncaughtException.
    const root = mkTmp("w7");
    /** @type {Error[]} */
    const caught = [];
    /** @param {Error} err */
    const onUncaught = (err) => caught.push(err);
    process.on("uncaughtException", onUncaught);
    try {
      const a = join(root, "settings.json");
      const b = join(root, "little-coder-concurrency.json");
      // staleMs: 2000 is proper-lockfile's stale floor and drives the
      // refresh interval to its own 1000 ms floor, so an orphaned refresh
      // timer fires inside the wait budget below.
      const opts = { staleMs: 2000, maxRetries: 50, retryDelayMs: 5 };
      /** @param {number} ms @returns {Promise<void>} */
      const hold = (ms) => new Promise((r) => setTimeout(r, ms));
      // Both RMWs hold the lock long enough (40 ms) that BOTH locks are
      // held concurrently in this process — the overlap that clobbered the
      // shared registry entry under the old dir key.
      const [ra, rb] = await Promise.all([
        updateSettingsFile(
          a,
          async (doc) => {
            await hold(40);
            doc.a = 1;
          },
          opts,
        ),
        updateSettingsFile(
          b,
          async (doc) => {
            await hold(40);
            doc.b = 1;
          },
          opts,
        ),
      ]);
      expect(ra.ok).toBe(true);
      expect(rb.ok).toBe(true);
      // Both sidecars removed by the clean unlocks — a corrupt release
      // leaks the OTHER file's sidecar (the crash's on-disk fingerprint:
      // a stale <...>.json.lock dir left in the agent directory).
      expect(existsSync(`${a}.lock`)).toBe(false);
      expect(existsSync(`${b}.lock`)).toBe(false);
      // Wait past the 1000 ms refresh floor: pre-fix, the orphaned refresh
      // timer fires during this window and throws the TypeError (or the
      // ECOMPROMISED onCompromised throw for the rmdir'd sibling's timer).
      await hold(1400);
      expect(caught).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("W8: a reaped sidecar mid-hold does not throw (no-op onCompromised absorbs ECOMPROMISED)", async () => {
    const root = mkTmp("w8");
    const f = join(root, "settings.json");
    /** @type {Error[]} */
    const caught = [];
    /** @param {Error} err */
    const onUncaught = (err) => caught.push(err);
    process.on("uncaughtException", onUncaught);
    try {
      const release = await acquireSettingsLock(f, {
        staleMs: 2000,
        maxRetries: 50,
        retryDelayMs: 5,
      });
      // Simulate another process's stale reaper (or a manual rm): the
      // sidecar vanishes while we still hold the logical lock.
      rmSync(`${f}.lock`, { recursive: true, force: true });
      // staleMs 2000 → refresh floor 1000 ms: the armed refresh tick
      // fires in this window, stats the gone sidecar (ENOENT) and routes
      // through onCompromised — pre-hardening that throw was an
      // uncaughtException from an unref'd timer (ECOMPROMISED sibling of
      // the W7 crash).
      await new Promise((r) => setTimeout(r, 1400));
      // The compromise already released the lock INSIDE the library
      // (setLockAsCompromised: released=true, refresh timer cleared,
      // registry entry deleted) — the explicit release() therefore
      // settles with the library's ERELEASED marker instead of throwing
      // an uncaughtException; updateSettingsFile's best-effort finally
      // already absorbs exactly that. Production RMWs never see a throw.
      /** @type {{code?: string} | undefined} */
      let releaseErr;
      try {
        await release();
      } catch (err) {
        releaseErr = err;
      }
      expect(releaseErr?.code).toBe("ERELEASED");
      expect(existsSync(`${f}.lock`)).toBe(false);
      expect(caught).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("sanity: lockfile.lockSync on the same sidecar blocks updateSettingsFile (shared lockfile)", async () => {
    const root = mkTmp("sanity");
    try {
      const path = join(root, "settings.json");
      const release = lockfile.lockSync(root, {
        realpath: false,
        lockfilePath: path + ".lock",
      });
      const res = await updateSettingsFile(path, () => {});
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/lock/i);
      release();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
