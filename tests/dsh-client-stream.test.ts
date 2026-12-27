import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DshClient } from "../src/dsh-client.js";
import { DagExecutor } from "../src/task-dag.js";

let root: string;
let dshHome: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "fake-dsh-"));
  dshHome = join(root, "home");
  mkdirSync(join(root, "lib"), { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "@deepseek-ai/dsh", version: "test", type: "module" }),
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("DshClient streaming", () => {
  it("yields output before the child process exits", async () => {
    writeFileSync(
      join(root, "lib", "bin.js"),
      "console.log(JSON.stringify({type:'log',message:'first'})); await new Promise(r=>setTimeout(r,600)); console.log(JSON.stringify({type:'answer',answer:'done'}));",
    );
    const client = new DshClient({ dshModuleRoot: root, dshHome });
    let firstAt = 0;
    let exitAt = 0;
    const events = [];
    for await (const event of client.stream({ task: "x", timeoutMs: 3000 })) {
      if (!firstAt) firstAt = Date.now();
      if (event.kind === "exit" || event.kind === "error") exitAt = Date.now();
      events.push(event);
    }
    // The child writes its first line immediately and then stays alive for
    // 600ms. A client that buffered until exit would therefore surface the
    // first event at almost the same instant as the exit event, so the gap
    // between the two is the property under test. An absolute "first event
    // within 250ms" bound measured process-spawn cost instead of streaming
    // behaviour, and spawning node on Windows alone exceeds that budget.
    expect(exitAt - firstAt).toBeGreaterThanOrEqual(400);
    expect(events.some((event) => event.kind === "answer")).toBe(true);
    expect(events.at(-1)?.kind).toBe("exit");
  });


  // POSIX reports the terminating signal separately from a numeric exit code.
  // Use a self-terminating synthetic child, not an actual model or service.
  it.skipIf(process.platform === "win32")("does not pass a signal-terminated partial answer to dependent DAG nodes", async () => {
    writeFileSync(
      join(root, "lib", "bin.js"),
      "process.stdout.write(JSON.stringify({type:'answer',answer:'synthetic partial'})+'\\n',()=>process.kill(process.pid,'SIGTERM'));",
    );
    const client = new DshClient({ dshModuleRoot: root, dshHome });
    const calls: string[] = [];
    const executor = new DagExecutor(async (task) => {
      calls.push(task.task);
      return { result: await client.run({ ...task, timeoutMs: 3000 }) };
    });
    const result = await executor.run({
      nodes: [
        { id: "interrupted", task: "synthetic worker" },
        { id: "dependent", task: "must not run", dependsOn: ["interrupted"] },
      ],
      abortOnFailure: false,
    });
    const interrupted = result.nodes.find((node) => node.id === "interrupted");
    expect(interrupted?.status).toBe("failed");
    expect(interrupted?.result?.answer).toBe("synthetic partial");
    expect(interrupted?.result?.exitCode).toBeNull();
    expect(interrupted?.result?.error?.code).toBe("ABORTED");
    expect(interrupted?.result?.error?.message).toContain("SIGTERM");
    expect(result.nodes.find((node) => node.id === "dependent")?.status).toBe("skipped");
    expect(result.failed).toEqual(["interrupted"]);
    expect(result.aborted).toBe(false);
    expect(calls).toEqual(["synthetic worker"]);
  });

  it("keeps event sequence numbers unique across stdout and stderr", async () => {
    writeFileSync(join(root, "lib", "bin.js"), "console.log('one'); console.error('two'); console.log('three');");
    const client = new DshClient({ dshModuleRoot: root, dshHome });
    const events = [];
    for await (const event of client.stream({ task: "x", timeoutMs: 2000 })) events.push(event);
    const seqs = events.map((event) => event.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
  });
});
