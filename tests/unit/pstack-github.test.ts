import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tar from "tar";
import {
  buildSnapshotFromArchive,
  createGitHubSkillUpstream,
} from "@mcp-market/pstack-server";

const COMMIT = "296da77414220b5ba54b787755608befff8cc830";
const SOURCE = {
  repo: "KonghaYao/peri",
  ref: "main",
  path: ".claude/skills",
  license: "Apache-2.0",
  commit: COMMIT,
};

let tempRoot: string;
let archive: Uint8Array;

async function writeSkill(root: string, name: string): Promise<void> {
  const dir = join(root, "repo-main", ".claude", "skills", name);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${name} test skill\n---\n\n# ${name}\n`,
  );
}

beforeAll(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "pstack-github-test-"));
  await writeSkill(tempRoot, "langfuse");
  await writeSkill(tempRoot, "other");
  const archivePath = join(tempRoot, "repo-main.tar.gz");
  await tar.c(
    { cwd: tempRoot, file: archivePath, gzip: true, portable: true },
    ["repo-main"],
  );
  archive = new Uint8Array(await readFile(archivePath));
});

afterAll(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

describe("buildSnapshotFromArchive include filter", () => {
  it("keeps only the included top-level skills", async () => {
    const { manifest } = await buildSnapshotFromArchive(archive, {
      ...SOURCE,
      include: ["langfuse"],
    });

    expect(manifest.skills.map((skill) => skill.name)).toEqual(["langfuse"]);
    expect(manifest.source).toEqual({
      repo: SOURCE.repo,
      ref: SOURCE.ref,
      commit: SOURCE.commit,
      path: SOURCE.path,
      license: SOURCE.license,
    });
  });

  it("returns every discovered skill without an include list", async () => {
    const { manifest } = await buildSnapshotFromArchive(archive, SOURCE);
    expect(manifest.skills.map((skill) => skill.name)).toEqual([
      "langfuse",
      "other",
    ]);
  });

  it("rejects include names that do not exist upstream", async () => {
    await expect(
      buildSnapshotFromArchive(archive, {
        ...SOURCE,
        include: ["langfuse", "missing"],
      }),
    ).rejects.toThrow(/missing/);
  });

  it("rejects malformed include names in the upstream options", () => {
    expect(() =>
      createGitHubSkillUpstream({
        ...SOURCE,
        include: ["langfuse/extra"],
      }),
    ).toThrow(/invalid include skill name/);
  });
});
