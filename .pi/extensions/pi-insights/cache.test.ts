import { beforeEach, describe, expect, it, vi } from "vitest";

import { mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

vi.mock("node:fs/promises", () => ({
  mkdir: vi.fn(),
  readFile: vi.fn(),
  readdir: vi.fn(),
  unlink: vi.fn(),
  writeFile: vi.fn(),
}));
vi.mock("node:os", () => ({
  homedir: vi.fn(() => "/tmp/pi-insights-cache-home"),
}));

import {
  DATA_DIR,
  FACETS_DIR,
  META_DIR,
  REPORT_MD_PATH,
  REPORT_PATH,
  deleteCachedFacets,
  ensureDirs,
  gatherUserContext,
  loadCachedFacets,
  loadCachedMeta,
  saveFacets,
  saveMeta,
} from "./cache.ts";

const HOME = "/tmp/pi-insights-cache-home";
const AGENT_DIR = join(HOME, ".pi", "agent");
const mkdirMock = mkdir as any;
const readFileMock = readFile as any;
const readdirMock = readdir as any;
const unlinkMock = unlink as any;
const writeFileMock = writeFile as any;
const homedirMock = homedir as any;

beforeEach(() => {
  for (const mock of [
    mkdirMock,
    readFileMock,
    readdirMock,
    unlinkMock,
    writeFileMock,
    homedirMock,
  ])
    mock.mockReset();
  homedirMock.mockReturnValue(HOME);
});

describe("pi-insights cache paths and persistence", () => {
  it("derives all report and cache paths from the Pi agent home", () => {
    expect(DATA_DIR).toBe(join(HOME, ".pi", "agent", "usage-data"));
    expect(FACETS_DIR).toBe(join(DATA_DIR, "facets"));
    expect(META_DIR).toBe(join(DATA_DIR, "session-meta"));
    expect(REPORT_PATH).toBe(join(DATA_DIR, "report.html"));
    expect(REPORT_MD_PATH).toBe(join(DATA_DIR, "report.md"));
  });

  it("creates metadata and facet directories recursively", async () => {
    await ensureDirs();
    expect(mkdirMock).toHaveBeenNthCalledWith(1, META_DIR, {
      recursive: true,
    });
    expect(mkdirMock).toHaveBeenNthCalledWith(2, FACETS_DIR, {
      recursive: true,
    });
  });

  it("loads and saves session metadata with private file permissions", async () => {
    const meta = { session_id: "session-1", first_prompt: "hello" } as any;
    readFileMock.mockResolvedValueOnce(JSON.stringify(meta));
    await expect(loadCachedMeta("session-1")).resolves.toEqual(meta);
    expect(readFileMock).toHaveBeenCalledWith(
      join(META_DIR, "session-1.json"),
      "utf-8",
    );

    await saveMeta(meta);
    expect(writeFileMock).toHaveBeenCalledWith(
      join(META_DIR, "session-1.json"),
      JSON.stringify(meta, null, 2),
      { encoding: "utf-8", mode: 0o600 },
    );
  });

  it("returns null for missing or malformed metadata", async () => {
    readFileMock.mockRejectedValueOnce(new Error("missing"));
    await expect(loadCachedMeta("missing")).resolves.toBeNull();
    readFileMock.mockResolvedValueOnce("not json");
    await expect(loadCachedMeta("broken")).resolves.toBeNull();
  });

  it("validates, loads, and saves facet caches", async () => {
    const facets = {
      session_id: "session-2",
      brief_summary: "Fixed the bug",
      outcome: "fully_achieved",
    } as any;
    readFileMock.mockResolvedValueOnce(JSON.stringify(facets));
    await expect(loadCachedFacets("session-2")).resolves.toEqual(facets);
    expect(readFileMock).toHaveBeenCalledWith(
      join(FACETS_DIR, "session-2.json"),
      "utf-8",
    );

    await saveFacets(facets);
    expect(writeFileMock).toHaveBeenCalledWith(
      join(FACETS_DIR, "session-2.json"),
      JSON.stringify(facets, null, 2),
      { encoding: "utf-8", mode: 0o600 },
    );

    readFileMock.mockResolvedValueOnce(
      JSON.stringify({ session_id: "incomplete" }),
    );
    await expect(loadCachedFacets("incomplete")).resolves.toBeNull();
    readFileMock.mockResolvedValueOnce("not json");
    await expect(loadCachedFacets("broken")).resolves.toBeNull();
    readFileMock.mockRejectedValueOnce(new Error("missing"));
    await expect(loadCachedFacets("missing")).resolves.toBeNull();
  });

  it("deletes facet caches without throwing when deletion fails", async () => {
    await deleteCachedFacets("session-3");
    expect(unlinkMock).toHaveBeenCalledWith(join(FACETS_DIR, "session-3.json"));
    unlinkMock.mockRejectedValueOnce(new Error("already absent"));
    await expect(deleteCachedFacets("session-3")).resolves.toBeUndefined();
  });
});

describe("pi-insights user context discovery", () => {
  it("collects agent rules, model settings, packages, skills, and extensions", async () => {
    const longRule = `always ${"x".repeat(180)}`;
    readFileMock.mockImplementation(async (path: string) => {
      if (path === join(AGENT_DIR, "AGENTS.md"))
        return [
          "short always",
          "This is ordinary prose without a rule.",
          longRule,
          "never edit generated files",
          `${"x".repeat(201)} must not be included`,
        ].join("\n");
      if (path === join(AGENT_DIR, "settings.json"))
        return JSON.stringify({
          defaultModel: "test-model",
          packages: ["@scope/pkg", "plain-package"],
        });
      throw new Error(`unexpected read: ${path}`);
    });
    readdirMock.mockImplementation(async (path: string) => {
      if (path === join(AGENT_DIR, "skills"))
        return [
          { name: "skill-one", isDirectory: () => true },
          { name: "not-a-skill", isDirectory: () => false },
        ];
      if (path === join(AGENT_DIR, "extensions"))
        return ["one.ts", "two.js", "ignored.json", "README.md"];
      throw new Error(`unexpected directory: ${path}`);
    });

    await expect(gatherUserContext()).resolves.toEqual({
      existing_agents_md_rules: [
        longRule.slice(0, 150),
        "never edit generated files",
      ],
      installed_skills: ["skill-one"],
      installed_extensions: ["one", "two"],
      installed_packages: ["pkg", "plain-package"],
      default_model: "test-model",
    });
    expect(readdirMock).toHaveBeenCalledWith(join(AGENT_DIR, "skills"), {
      withFileTypes: true,
    });
  });

  it("returns an empty context when optional Pi files are unavailable", async () => {
    readFileMock.mockRejectedValue(new Error("not installed"));
    readdirMock.mockRejectedValue(new Error("not installed"));

    await expect(gatherUserContext()).resolves.toEqual({
      existing_agents_md_rules: [],
      installed_skills: [],
      installed_extensions: [],
      installed_packages: [],
      default_model: "",
    });
  });
});
