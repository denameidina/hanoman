import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REVERSE_STANDARD } from "../src/reverse-standard";

// Prompt sesi reverse berdiri di atas konstanta ini: yang diuji adalah kelengkapan
// unsur standarnya, bukan redaksinya.
describe("REVERSE_STANDARD", () => {
  it("memuat semua unsur standar: struktur, format, EARS, index, konvensi, hook", () => {
    for (const t of [
      "internal/docs/", "entrypoints/", "architecture/", "requirements/", "adr/",
      "product/", "business/", "brand/", "research/", "operations/", "security/", "qa/",
      "ADR-NNNN", "Status:", "Date:",
      "Ubiquitous", "Event-driven", "State-driven", "Optional", "Unwanted",
      "README.md", "Reading Order", "Naming Standard",
      "CLAUDE.md", "AGENTS.md", "Definition of Done",
      "ensure-docs-updated.py", "IMPLEMENTATION_PREFIXES",
      "reverse-engineered",
    ]) expect(REVERSE_STANDARD, t).toContain(t);
  });

  it("tanpa backtick dan tanpa interpolasi liar — aman di dalam prompt & argv tmux", () => {
    expect(REVERSE_STANDARD).not.toContain("`");
  });
});

// Template hook dijalankan sungguhan: ia disalin apa adanya ke repo target.
describe("Stop hook di REVERSE_STANDARD", () => {
  const start = REVERSE_STANDARD.indexOf("  #!/usr/bin/env python3");
  const script = REVERSE_STANDARD.slice(start).replace(/^ {2}/gm, "");
  const run = (files: string[], stdin: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "hanoman-stop-hook-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    for (const f of files) {
      mkdirSync(join(dir, f, ".."), { recursive: true });
      writeFileSync(join(dir, f), "x\n");
      execFileSync("git", ["add", f], { cwd: dir });
    }
    return execFileSync("python3", ["-c", script], { cwd: dir, input: stdin, encoding: "utf8" });
  };

  it("memblokir implementasi ter-stage tanpa docs, juga bila stdin kosong", () => {
    for (const stdin of ['{"stop_hook_active": false}', ""])
      expect(JSON.parse(run(["src/a.ts"], stdin)).decision).toBe("block");
  });
  it("meloloskan Stop kedua supaya 'no docs update needed' bukan jalan buntu", () => {
    expect(run(["src/a.ts"], '{"stop_hook_active": true}')).toBe("");
  });
  it("meloloskan implementasi yang disertai docs", () => {
    expect(run(["src/a.ts", "internal/docs/x.md"], "{}")).toBe("");
  });
});
