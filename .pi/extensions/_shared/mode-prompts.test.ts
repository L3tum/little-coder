import { describe, expect, it } from "vitest";
import {
  THEMED_REVIEW_THEMES,
  overallProjectReviewPrompt,
  overallReviewPrompt,
  themedProjectReviewPrompts,
  themedReviewPrompts,
} from "./mode-prompts.js";

function focusAreas(prompt: string): string | undefined {
  return prompt.split("### Focus areas\n")[1]?.split(/\n\n### /)[0];
}

function outputSection(prompt: string): string | undefined {
  return prompt.split("### Output\n")[1];
}

describe("themed review prompt scopes", () => {
  it("derives project prompts without forking focus or output sections", () => {
    for (const theme of THEMED_REVIEW_THEMES) {
      expect(focusAreas(theme.projectPrompt), theme.theme).toBe(
        focusAreas(theme.prompt),
      );
      expect(outputSection(theme.projectPrompt), theme.theme).toBe(
        outputSection(theme.prompt),
      );
      expect(theme.projectPrompt, theme.theme).toContain("entire codebase");
      expect(theme.projectPrompt, theme.theme).not.toContain(
        "Examine the changes",
      );
    }
  });

  it("keeps the Ponytail lazy-ladder scope and exploration rule", () => {
    const theme = THEMED_REVIEW_THEMES.find(
      (candidate) => candidate.theme === "ponytail",
    )!;
    expect(theme.projectPrompt).toContain(
      "### The lazy ladder (applied to project review)",
    );
    expect(theme.projectPrompt).toContain(
      "Use lsp, glob, and grep to explore the full codebase.",
    );
    expect(theme.prompt).toContain(
      "Use lsp and targeted reads to find the relevant code.",
    );
  });

  it("retains theme-specific legacy scope wording", () => {
    const bugs = THEMED_REVIEW_THEMES.find((theme) => theme.theme === "bugs")!;
    expect(bugs.prompt).toContain("Assume everything in the changes");
    expect(bugs.projectPrompt).toContain(
      "Examine the **entire codebase** with the stance",
    );

    const linting = THEMED_REVIEW_THEMES.find(
      (theme) => theme.theme === "linting",
    )!;
    expect(linting.prompt).toContain(
      "Use lsp and targeted reads to understand existing patterns.",
    );
    expect(linting.projectPrompt).toContain(
      "Use lsp, glob, and grep to explore the full codebase.",
    );
  });

  it("keeps derived review catalogs aligned with the canonical table", () => {
    expect(themedReviewPrompts).toEqual(
      Object.fromEntries(
        THEMED_REVIEW_THEMES.map((theme) => [theme.theme, theme.prompt]),
      ),
    );
    expect(themedProjectReviewPrompts).toEqual(
      Object.fromEntries(
        THEMED_REVIEW_THEMES.map((theme) => [theme.theme, theme.projectPrompt]),
      ),
    );
  });

  it("keeps overall review findings in both scope variants", () => {
    const findings = "FINDINGS-MARKER";
    expect(overallReviewPrompt(findings)).toContain(findings);
    expect(overallProjectReviewPrompt(findings)).toContain(findings);
    expect(overallProjectReviewPrompt(findings)).toContain("entire codebase");
    expect(overallReviewPrompt(findings, "memory")).toContain("memory");
    expect(overallProjectReviewPrompt(findings, "memory")).toContain("memory");
  });
});
