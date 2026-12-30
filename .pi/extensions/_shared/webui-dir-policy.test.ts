/**
 * Tests for webui-dir-policy.mjs (spawn whitelist / dir allowlist,
 * requirement 4) — moved verbatim from the former monolithic
 * webui-state.test.ts (the split; behavior unchanged).
 */
import { describe, expect, it, vi } from "vitest";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { ensureSpawnDir, expandHome, isAllowedDir } from "./webui-state.mjs";
import {
  installWebUiStateTestHooks,
  mkTmp,
} from "./webui-state-test-helpers.ts";

installWebUiStateTestHooks();

// Test-local stateful hook over node:fs.realpathSync: the post-mkdir
// re-verify test simulates a TOCTOU swap (the pre-mkdir resolution sees a
// missing path; the post-mkdir resolution sees a symlink planted in the
// window). All other tests delegate to the REAL fs untouched — the mock is
// transparent by default. `fsReal.realpathSync` is the captured real
// implementation (the hook must NOT call the mocked import — that would
// re-enter the hook and recurse).
const fsReal = vi.hoisted(() => ({
  realpathSync: null as null | ((p: string) => string),
  hook: null as null | ((p: string) => string),
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("node:fs");
  fsReal.realpathSync = actual.realpathSync.bind(actual) as unknown as (
    p: string,
  ) => string;
  return {
    ...actual,
    realpathSync: (p: string | Buffer, options?: unknown) => {
      if (fsReal.hook && typeof p === "string") return fsReal.hook(p);
      void options;
      return fsReal.realpathSync!(p as string);
    },
  };
});

describe("expandHome / isAllowedDir (spawn whitelist)", () => {
  it("expands ~ and ~/x; leaves absolute paths; resolves relatives", () => {
    expect(expandHome("~")).toBe(homedir());
    expect(expandHome("~/x/y")).toBe(join(homedir(), "x/y"));
    expect(expandHome("/abs/path")).toBe("/abs/path");
    expect(expandHome("")).toBe("");
    expect(expandHome("   ")).toBe("");
    expect(expandHome("rel/dir").endsWith("rel" + sep + "dir")).toBe(true);
  });

  it("allows exact and subpath matches, blocks sibling-prefix and outside", () => {
    const root = mkTmp("allow");
    const allowed = join(root, "a");
    const outside = join(root, "b");
    const sibling = join(root, "a-evil");
    const sub = join(allowed, "sub");
    mkdirSync(allowed);
    mkdirSync(outside);
    mkdirSync(sibling);
    mkdirSync(sub);

    expect(isAllowedDir(allowed, [allowed])).toBe(true);
    expect(isAllowedDir(sub, [allowed])).toBe(true);
    expect(isAllowedDir(sibling, [allowed])).toBe(false);
    expect(isAllowedDir(outside, [allowed])).toBe(false);
    expect(isAllowedDir(join(root, "nope"), [allowed])).toBe(false);
    expect(isAllowedDir(allowed, [])).toBe(false);
    expect(isAllowedDir("", [allowed])).toBe(false);
  });

  it("allows subpaths when the allowed dir is / (root)", () => {
    // Allowing / must allow every real subpath, not just / itself.
    expect(isAllowedDir("/home", ["/"])).toBe(true);
    expect(isAllowedDir("/etc", ["/"])).toBe(true);
  });

  it("accepts a NON-EXISTENT candidate under an allowed dir (the spawn will mkdir -p it)", () => {
    const root = mkTmp("missing");
    const allowed = join(root, "allowed");
    mkdirSync(allowed);
    // New project dir that does not exist yet — allowed (nearest existing
    // ancestor is `allowed`, which is on the list).
    expect(isAllowedDir(join(allowed, "new-proj"), [allowed])).toBe(true);
    expect(isAllowedDir(join(allowed, "a/b/c"), [allowed])).toBe(true);
    // The allowed root ITSELF, when missing, is allowed (the spawn creates it).
    const missingRoot = join(root, "missing-root");
    expect(isAllowedDir(missingRoot, [missingRoot])).toBe(true);
    // A missing path OUTSIDE the allowed dir is still refused: its nearest
    // existing ancestor resolves to a place that is not under `allowed`.
    expect(isAllowedDir(join(root, "other", "new"), [allowed])).toBe(false);
    // Missing candidate with an empty allowlist allows nothing.
    expect(isAllowedDir(join(allowed, "new-proj"), [])).toBe(false);
    // Root allowlist: a missing path anywhere is under /.
    expect(isAllowedDir("/nonexistent/little-coder-test-dir", ["/"])).toBe(
      true,
    );
  });

  it("allows a MISSING allowed root directly under / (nearest-existing-ancestor walk reaches the root — no double-slash)", () => {
    // The regression: for a missing TOP-LEVEL root, the nearest existing
    // ancestor is "/" itself, and the old join produced "//<tail>" —
    // which matches no prefix and no unresolved root, so a legitimate
    // missing /<dir> (e.g. /projects) was refused even though the spawn's
    // mkdir -p would create it. The root must special-case to "/" + tail.
    const name = `lc-webui-missing-root-${process.pid}-${Date.now()}`;
    const missing = `/${name}`;
    // The allowed root ITSELF, missing, directly under / → allowed.
    expect(isAllowedDir(missing, [missing])).toBe(true);
    // … and a subpath of it (the actual spawn shape: /<root>/<proj>).
    expect(isAllowedDir(`${missing}/proj`, [missing])).toBe(true);
  });

  it("rejects a path NOT under an allowed dir", () => {
    const root = mkTmp("outside");
    const allowed = join(root, "allowed");
    mkdirSync(allowed);
    const notUnder = join(root, "other");
    mkdirSync(notUnder);
    expect(isAllowedDir(notUnder, [allowed])).toBe(false);
  });

  it("expands ~ in both candidate and allowlist entries", () => {
    expect(isAllowedDir(homedir(), ["~"])).toBe(true);
    expect(isAllowedDir(join(homedir(), ".pi"), ["~"])).toBe(true);
  });

  it("closes the symlink escape (realpath on both sides)", () => {
    const root = mkTmp("sym");
    const allowed = join(root, "a");
    const outside = join(root, "b");
    const link = join(allowed, "link");
    mkdirSync(allowed);
    mkdirSync(outside);
    symlinkSync(outside, link);
    // Candidate INSIDE allowed via a symlink that targets outside → refuse.
    expect(isAllowedDir(link, [allowed])).toBe(false);
    // Candidate inside allowed via a symlink targeting inside → allow.
    const innerTarget = join(allowed, "real");
    const innerSub = join(innerTarget, "x");
    const innerLink = join(allowed, "inlink");
    mkdirSync(innerSub, { recursive: true });
    symlinkSync(innerTarget, innerLink);
    expect(isAllowedDir(join(innerLink, "x"), [allowed])).toBe(true);
    // Allowlist entry that is itself a symlink is resolved too.
    const linkAsAllow = join(root, "alink");
    symlinkSync(outside, linkAsAllow);
    expect(isAllowedDir(outside, [linkAsAllow])).toBe(true);
    expect(isAllowedDir(allowed, [linkAsAllow])).toBe(false);
  });

  it("resolves link/.. in kernel order and never creates through the escaped alias", () => {
    const root = mkTmp("kernel-dotdot");
    const repo = join(root, "repo");
    const outside = join(root, "outside");
    const nested = join(outside, "nested");
    mkdirSync(repo);
    mkdirSync(nested, { recursive: true });
    symlinkSync(nested, join(repo, "link"));

    // Keep the raw spelling: path.join(repo, "link", "..") would erase the
    // regression before the policy sees it.
    const escaped = `${repo}/link/..`;
    expect(isAllowedDir(escaped, [repo])).toBe(false);
    expect(isAllowedDir(escaped, [outside])).toBe(true);

    const rawNew = `${repo}/link/../escaped-new`;
    const refused = ensureSpawnDir(rawNew, [repo]);
    expect(refused.ok).toBe(false);
    expect(existsSync(join(outside, "escaped-new"))).toBe(false);
    expect(existsSync(join(repo, "escaped-new"))).toBe(false);

    // The same spelling is valid when its kernel-resolved destination is the
    // allowlisted outside directory; creation must use that destination.
    const accepted = ensureSpawnDir(rawNew, [outside]);
    expect(accepted).toEqual({
      ok: true,
      path: join(outside, "escaped-new"),
    });
    expect(existsSync(join(outside, "escaped-new"))).toBe(true);
  });

  it("refuses dangling links and regular files when .. would hide the invalid component", () => {
    const root = mkTmp("broken-dotdot");
    const repo = join(root, "repo");
    mkdirSync(repo);
    symlinkSync(join(repo, "missing-target"), join(repo, "broken"));
    const raw = `${repo}/broken/../created-through-broken-link`;

    expect(isAllowedDir(raw, [repo])).toBe(false);
    expect(ensureSpawnDir(raw, [repo]).ok).toBe(false);
    expect(existsSync(join(repo, "created-through-broken-link"))).toBe(false);

    writeFileSync(join(repo, "regular-file"), "not a directory");
    const rawFile = `${repo}/regular-file/../created-through-file`;
    expect(isAllowedDir(rawFile, [repo])).toBe(false);
    expect(ensureSpawnDir(rawFile, [repo]).ok).toBe(false);
    expect(existsSync(join(repo, "created-through-file"))).toBe(false);
  });

  it("BROKEN symlink as an intermediate component with a missing tail is refused (the exact PoC shape)", () => {
    const root = mkTmp("poC");
    const allowed = join(root, "allowed");
    mkdirSync(allowed);
    // evil-link2 → /missing-target (the target is ABSENT). The old walk's
    // realpathOrNull returned null for the broken link, silently skipped
    // it, and re-attached the tail to /allowed → the predicate returned
    // TRUE for an out-of-list path. The lstat walk must fail closed: a
    // broken symlink on the path is a broken symlink, not "missing".
    const missingTarget = join(root, "missing-target"); // never created
    const evilLink = join(allowed, "evil-link2");
    symlinkSync(missingTarget, evilLink);
    expect(isAllowedDir(join(evilLink, "x"), [allowed])).toBe(false);
    // …and ensureSpawnDir rejects the same path with a clear error, with
    // NO filesystem side effects (the tail is never created through the
    // broken link).
    const r = ensureSpawnDir(join(evilLink, "x"), [allowed]);
    expect(r.ok).toBe(false);
    if (r.ok === false) {
      expect(r.error).toMatch(/not in the allowed web-UI directory list/);
    }
    expect(existsSync(join(evilLink, "x"))).toBe(false);
  });

  it("a legit symlink INSIDE the allowlist as an intermediate component stays allowed (deep missing tail)", () => {
    const root = mkTmp("innerdeep");
    const allowed = join(root, "allowed");
    const real = join(allowed, "real");
    const link = join(allowed, "inlink");
    mkdirSync(allowed);
    mkdirSync(real);
    symlinkSync(real, link);
    // link → allowed/real (inside): a NEW project dir under the link is a
    // legitimate spawn target — the walk resolves the link to its inside
    // target and the prefix check passes.
    expect(isAllowedDir(join(link, "new-proj"), [allowed])).toBe(true);
    expect(isAllowedDir(join(link, "a", "b", "c"), [allowed])).toBe(true);
  });

  it("a symlink pointing OUTSIDE the allowlist as an intermediate component is refused (missing tail)", () => {
    const root = mkTmp("outerdeep");
    const allowed = join(root, "allowed");
    const outside = join(root, "outside");
    const link = join(allowed, "evil");
    mkdirSync(allowed);
    mkdirSync(outside);
    symlinkSync(outside, link);
    // The link resolves outside → refused, with or without a missing tail.
    expect(isAllowedDir(join(link, "new-proj"), [allowed])).toBe(false);
    expect(isAllowedDir(join(link, "x"), [allowed])).toBe(false);
  });

  it("symlink LOOP fails closed at the hop bound (no hang, no allow)", () => {
    const root = mkTmp("symloop");
    const allowed = join(root, "allowed");
    mkdirSync(allowed);
    // a → b → a: readlinkSync-based resolution cycles forever unless
    // hop-bounded; the bound (MAX_SYMLINK_HOPS) must refuse, and the
    // call must terminate (this test hanging would be the regression).
    const a = join(allowed, "a");
    const b = join(allowed, "b");
    symlinkSync(b, a);
    symlinkSync(a, b);
    expect(isAllowedDir(join(a, "proj"), [allowed])).toBe(false);
    expect(isAllowedDir(join(b, "x"), [allowed])).toBe(false);
    // Self-loop: link → itself.
    const self = join(allowed, "self");
    symlinkSync(self, self);
    expect(isAllowedDir(join(self, "proj"), [allowed])).toBe(false);
    // ensureSpawnDir is fail-closed on the loop too, with no side effects.
    const r = ensureSpawnDir(join(a, "proj"), [allowed]);
    expect(r.ok).toBe(false);
    // lstat (NOT existsSync — that follows the link and would ELOOP):
    // the loop link itself is still present, but nothing was created.
    expect(lstatSync(a).isSymbolicLink()).toBe(true);
    expect(existsSync(join(root, "proj"))).toBe(false);
  });

  it("symlink + MISSING allowed root: refused even when mkdir -p would land inside the root (fail-closed corner)", () => {
    const root = mkTmp("symmissing");
    const real = join(root, "real");
    const link = join(root, "link"); // → real
    mkdirSync(real);
    symlinkSync(real, link);
    // The allowed root, reached THROUGH the symlink, is MISSING.
    const missingRoot = join(link, "proj"); // = real/proj (absent)
    // The candidate's nearest existing ancestor is the symlink; the
    // strict target branch checks the EXISTING target against RESOLVED
    // prefixes only — the missing root is unresolved, so the candidate
    // is refused even though mkdir -p would create it inside the root's
    // real location. (Rare corner; fail-closed is the right answer.)
    expect(isAllowedDir(join(missingRoot, "app"), [missingRoot])).toBe(false);
    // Contrast 1: the SAME candidate with the root EXISTING is allowed
    // (the walk stops at the existing proj dir — the symlink is no
    // longer the deciding component).
    mkdirSync(join(real, "proj"));
    expect(isAllowedDir(join(missingRoot, "app"), [missingRoot])).toBe(true);
    // Contrast 2: a link that resolves to the (existing) root ITSELF is
    // allowed by the strict target branch (target == resolved entry).
    const linkToRoot = join(root, "link-to-root");
    symlinkSync(join(real, "proj"), linkToRoot);
    expect(isAllowedDir(join(linkToRoot, "app"), [missingRoot])).toBe(true);
  });
});

describe("ensureSpawnDir post-mkdir re-verify (TOCTOU guard)", () => {
  it("rejects a path that resolves OUTSIDE after creation (a symlink swapped in during the check→create window)", () => {
    const root = mkTmp("swap");
    const allowed = join(root, "allowed");
    const outsideTarget = join(root, "outside-swap");
    mkdirSync(allowed);
    mkdirSync(outsideTarget);
    const proj = join(allowed, "swap-proj");
    const calls: string[] = [];
    fsReal.hook = (p) => {
      calls.push(p);
      if (p === proj) {
        // 1st resolution (the pre-mkdir isAllowedDir walk): the path is
        // absent → ENOENT, exactly as the real fs says.
        // 2nd (the post-mkdir re-verify): the swapped symlink's outside
        // target — the re-verify must catch it.
        if (calls.filter((c) => c === p).length < 2) {
          const e = new Error(
            `ENOENT: no such file or directory, realpath '${p}'`,
          ) as NodeJS.ErrnoException;
          e.code = "ENOENT";
          throw e;
        }
        return outsideTarget;
      }
      return fsReal.realpathSync!(p);
    };
    try {
      const r = ensureSpawnDir(proj, [allowed]);
      expect(r.ok).toBe(false);
      if (r.ok === false) {
        expect(r.error).toMatch(/resolved outside/);
      }
    } finally {
      fsReal.hook = null;
    }
  });
});
