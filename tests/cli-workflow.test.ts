import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const project = resolve(import.meta.dirname, "..");
let compiled: string;
let fixture: string;
let clusterId: string;

function cliEnv() {
  return {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: fixture,
    USERPROFILE: fixture,
    TMP: fixture,
    TEMP: fixture,
    TMPDIR: fixture,
    DSH_HOME: join(fixture, "home"),
    DSH_MODULE_ROOT: join(fixture, "fake-dsh"),
  };
}
function cli(...args: string[]) {
  return spawnSync(process.execPath, [join(compiled, "bin", "seekfleet.js"), ...args], {
    cwd: fixture,
    env: cliEnv(),
    encoding: "utf8",
    timeout: 15_000,
  });
}

beforeAll(() => {
  mkdirSync(join(project, ".cache"), { recursive: true });
  compiled = mkdtempSync(join(project, ".cache", "cli-workflow-"));
  fixture = mkdtempSync(join(tmpdir(), "seekfleet-cli-workflow-"));
  const build = spawnSync(
    process.execPath,
    [
      join(project, "node_modules", "typescript", "bin", "tsc"),
      "-p",
      join(project, "tsconfig.json"),
      "--outDir",
      compiled,
    ],
    { cwd: project, encoding: "utf8", timeout: 30_000 },
  );
  expect(build.status, build.stdout + build.stderr).toBe(0);
  const dsh = join(fixture, "fake-dsh");
  mkdirSync(join(dsh, "lib"), { recursive: true });
  writeFileSync(
    join(dsh, "package.json"),
    JSON.stringify({ name: "@deepseek-ai/dsh", version: "test", type: "module" }),
  );
  writeFileSync(
    join(dsh, "lib", "bin.js"),
    `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const task = process.argv.at(-1);
if (task === "hold-for-session") {
  const marker = join(process.env.HOME, "worker-ready");
  const release = join(process.env.HOME, "worker-release");
  writeFileSync(marker, "ready");
  const deadline = Date.now() + 15000;
  while (!existsSync(release) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}
console.log(JSON.stringify({type:"answer",answer: task === "fail" ? "partial" : task}));
if (task === "fail") process.exitCode = 7;
`,
  );
  const created = cli("cluster", "create", "--replicas", "2", "--persist", "--json");
  expect(created.status, created.stderr).toBe(0);
  clusterId = JSON.parse(created.stdout).clusterId;
}, 40_000);

afterAll(() => {
  if (compiled) rmSync(compiled, { recursive: true, force: true });
  if (fixture) rmSync(fixture, { recursive: true, force: true });
});

describe("compiled CLI workflows using an isolated synthetic worker", () => {
  it("never reports a failed routed task or missing persisted cluster as successful", () => {
    const good = cli("cluster", "route", "--id", clusterId, "--task", "hello", "--json");
    expect(good.status).toBe(0);
    expect(JSON.parse(good.stdout).answer).toBe("hello");

    for (const format of [[], ["--json"]]) {
      const bad = cli("cluster", "route", "--id", clusterId, "--task", "fail", ...format);
      expect(bad.status).toBe(1);
      if (format.length) {
        expect(JSON.parse(bad.stdout).exitCode).toBe(7);
      } else {
        expect(bad.stdout).not.toContain("partial");
        expect(bad.stderr).toMatch(/failed/i);
      }
    }
    const missing = cli("cluster", "route", "--id", "nonexistent-fixture-cluster", "--task", "hello");
    expect(missing.status).toBe(1);
  }, 30_000);

  it("rejects malformed DAG concurrency rather than silently truncating it", () => {
    for (const malformed of ["1.5", "2workers", "0", "9007199254740992"]) {
      const run = cli(
        "cluster",
        "dag-run",
        "--id",
        clusterId,
        "--nodes",
        JSON.stringify([{ id: "a", task: "hello" }]),
        "--concurrency",
        malformed,
      );
      expect(run.status, malformed).toBe(1);
      expect(run.stderr).toMatch(/positive safe integer/i);
      expect(run.stdout).not.toContain('"order"');
    }
  }, 30_000);

  it("executes a diamond DAG and isolates a failed branch with explicit recovery", () => {
    const nodes = [
      { id: "join", task: "joined", dependsOn: ["left", "right"] },
      { id: "left", task: "left", dependsOn: ["root"] },
      { id: "right", task: "right", dependsOn: ["root"] },
      { id: "root", task: "root" },
      { id: "bad", task: "fail" },
      { id: "blocked", task: "never run", dependsOn: ["bad"] },
      { id: "recover", task: "recover", dependsOn: ["blocked"], critical: false },
    ];
    const run = cli(
      "cluster",
      "dag-run",
      "--id",
      clusterId,
      "--nodes",
      JSON.stringify(nodes),
      "--concurrency",
      "2",
      "--no-abort-on-failure",
    );
    expect(run.status, run.stderr).toBe(1);
    const out = JSON.parse(run.stdout);
    expect(out.aborted).toBe(false);
    expect(out.failed).toEqual(["bad"]);
    expect(out.order.every((wave: string[]) => wave.length <= 2)).toBe(true);
    expect(out.nodes).toHaveLength(nodes.length);
    expect(out.nodes.find((node: { id: string }) => node.id === "blocked").status).toBe("skipped");
    expect(out.nodes.find((node: { id: string }) => node.id === "join").answer).toContain("dependency-results");
    expect(out.nodes.find((node: { id: string }) => node.id === "recover").answer).toContain('"status": "skipped"');
  }, 30_000);
  it("separate CLI status does not mark a live session crash-paused or allow a duplicate resume", async () => {
    const created = cli("session", "create", "--task", "hold-for-session");
    expect(created.status, created.stderr).toBe(0);
    const runId = JSON.parse(created.stdout).runId;
    const worker = spawn(
      process.execPath,
      [join(compiled, "bin", "seekfleet.js"), "session", "start", "--run-id", runId],
      {
        cwd: fixture,
        env: cliEnv(),
        stdio: "ignore",
      },
    );
    const done = new Promise<number | null>((resolve, reject) => {
      worker.on("error", reject);
      worker.on("close", resolve);
    });
    try {
      const ready = join(fixture, "worker-ready");
      const deadline = Date.now() + 5000;
      while (!existsSync(ready) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(existsSync(ready)).toBe(true);
      const status = cli("session", "status", "--run-id", runId);
      expect(status.status, status.stderr).toBe(0);
      expect(JSON.parse(status.stdout).status).toBe("running");
      const resume = cli("session", "resume", "--run-id", runId);
      expect(resume.status).toBe(1);
      expect(resume.stderr).toMatch(/paused|running/i);
      const cancel = cli("session", "cancel", "--run-id", runId);
      expect(cancel.status).toBe(1);
      expect(cancel.stderr).toMatch(/owner|running|process/i);
      expect(JSON.parse(cli("session", "status", "--run-id", runId).stdout).status).toBe("running");
    } finally {
      writeFileSync(join(fixture, "worker-release"), "release");
      expect(await done).toBe(0);
    }
    const final = cli("session", "status", "--run-id", runId);
    expect(JSON.parse(final.stdout).status).toBe("succeeded");
    expect(JSON.parse(final.stdout).result.answer).toBe("hold-for-session");
  }, 30_000);
  it("resumes an orphaned legacy running record through a fresh CLI", () => {
    const created = cli("session", "create", "--task", "resumed-synthetic");
    expect(created.status, created.stderr).toBe(0);
    const runId = JSON.parse(created.stdout).runId;
    const path = join(fixture, "home", "sessions", runId + ".json");
    const record = JSON.parse(readFileSync(path, "utf8"));
    // The old runtime persisted running records without an owner PID.
    writeFileSync(path, JSON.stringify({ ...record, status: "running" }));
    const resumed = cli("session", "resume", "--run-id", runId);
    expect(resumed.status, resumed.stderr).toBe(0);
    const final = JSON.parse(cli("session", "status", "--run-id", runId).stdout);
    expect(final.status).toBe("succeeded");
    expect(final.result.answer).toBe("resumed-synthetic");
    expect(final.pid).toBeUndefined();
  }, 30_000);
});
