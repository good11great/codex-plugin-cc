import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

import { makeTempDir, run, writeExecutable } from "./helpers.mjs";
import {
  listJobs,
  resolveJobFile,
  resolveJobLogFile,
  resolveStateDir,
  resolveStateFile,
  saveState,
  upsertJob
} from "../plugins/codex/scripts/lib/state.mjs";

test("resolveStateDir uses a temp-backed per-workspace directory", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);

  assert.equal(stateDir.startsWith(os.tmpdir()), true);
  assert.match(path.basename(stateDir), /.+-[a-f0-9]{16}$/);
  assert.match(stateDir, new RegExp(`^${os.tmpdir().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
});

test("resolveStateDir uses CLAUDE_PLUGIN_DATA when it is provided", () => {
  const workspace = makeTempDir();
  const pluginDataDir = makeTempDir();
  const previousPluginDataDir = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = pluginDataDir;

  try {
    const stateDir = resolveStateDir(workspace);

    assert.equal(stateDir.startsWith(path.join(pluginDataDir, "state")), true);
    assert.match(path.basename(stateDir), /.+-[a-f0-9]{16}$/);
    assert.match(
      stateDir,
      new RegExp(`^${path.join(pluginDataDir, "state").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`)
    );
  } finally {
    if (previousPluginDataDir == null) {
      delete process.env.CLAUDE_PLUGIN_DATA;
    } else {
      process.env.CLAUDE_PLUGIN_DATA = previousPluginDataDir;
    }
  }
});

test("saveState prunes dropped job artifacts when indexed jobs exceed the cap", () => {
  const workspace = makeTempDir();
  const stateFile = resolveStateFile(workspace);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });

  const jobs = Array.from({ length: 51 }, (_, index) => {
    const jobId = `job-${index}`;
    const updatedAt = new Date(Date.UTC(2026, 0, 1, 0, index, 0)).toISOString();
    const logFile = resolveJobLogFile(workspace, jobId);
    const jobFile = resolveJobFile(workspace, jobId);
    fs.writeFileSync(logFile, `log ${jobId}\n`, "utf8");
    fs.writeFileSync(jobFile, JSON.stringify({ id: jobId, status: "completed" }, null, 2), "utf8");
    return {
      id: jobId,
      status: "completed",
      logFile,
      updatedAt,
      createdAt: updatedAt
    };
  });

  fs.writeFileSync(
    stateFile,
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  saveState(workspace, {
    version: 1,
    config: { stopReviewGate: false },
    jobs
  });

  const prunedJobFile = resolveJobFile(workspace, "job-0");
  const prunedLogFile = resolveJobLogFile(workspace, "job-0");
  const retainedJobFile = resolveJobFile(workspace, "job-50");
  const retainedLogFile = resolveJobLogFile(workspace, "job-50");
  const jobsDir = path.dirname(prunedJobFile);

  assert.equal(fs.existsSync(retainedJobFile), true);
  assert.equal(fs.existsSync(retainedLogFile), true);

  const savedState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.equal(savedState.jobs.length, 50);
  assert.deepEqual(
    savedState.jobs.map((job) => job.id),
    Array.from({ length: 50 }, (_, index) => `job-${50 - index}`)
  );
  assert.deepEqual(
    fs.readdirSync(jobsDir).sort(),
    Array.from({ length: 50 }, (_, index) => `job-${index + 1}`)
      .flatMap((jobId) => [`${jobId}.json`, `${jobId}.log`])
      .sort()
  );
});

test("concurrent processes do not overwrite each other's job updates", async () => {
  const workspace = makeTempDir();
  const stateModule = new URL("../plugins/codex/scripts/lib/state.mjs", import.meta.url).href;
  const worker = `
    const { upsertJob } = await import(${JSON.stringify(stateModule)});
    const [cwd, id] = process.argv.slice(1);
    for (let step = 0; step < 25; step += 1) {
      upsertJob(cwd, { id, status: "running", step });
    }
    upsertJob(cwd, { id, status: "completed" });
  `;
  const ids = Array.from({ length: 6 }, (_, index) => `task-${index}`);

  const exits = await Promise.all(
    ids.map(
      (id) =>
        new Promise((resolve, reject) => {
          const child = spawn(process.execPath, ["--input-type=module", "-e", worker, workspace, id], {
            stdio: ["ignore", "ignore", "inherit"]
          });
          child.on("error", reject);
          child.on("exit", resolve);
        })
    )
  );

  assert.deepEqual(exits, ids.map(() => 0));
  const jobs = listJobs(workspace);
  assert.deepEqual(
    ids.map((id) => jobs.find((job) => job.id === id)?.status),
    ids.map(() => "completed")
  );
});

test("updateState recovers from a lock left by a crashed process", () => {
  const workspace = makeTempDir();
  upsertJob(workspace, { id: "task-1", status: "running" });
  const lockFile = `${resolveStateFile(workspace)}.lock`;
  fs.writeFileSync(lockFile, "", "utf8");
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lockFile, old, old);

  upsertJob(workspace, { id: "task-1", status: "completed" });

  assert.equal(listJobs(workspace)[0].status, "completed");
  assert.equal(fs.existsSync(lockFile), false);
});

test("updateState takes over at once from a lock owner that no longer exists", () => {
  const workspace = makeTempDir();
  upsertJob(workspace, { id: "task-1", status: "running" });
  const lockFile = `${resolveStateFile(workspace)}.lock`;
  fs.writeFileSync(lockFile, String(run(process.execPath, ["-e", ""]).pid), "utf8");

  const startedAt = Date.now();
  upsertJob(workspace, { id: "task-1", status: "completed" });

  assert.equal(listJobs(workspace)[0].status, "completed");
  assert.ok(Date.now() - startedAt < 5000);
});

test(
  "job updates look up the workspace root only once per process",
  { skip: process.platform === "win32" ? "needs a stubbed git" : false },
  () => {
    const workspace = makeTempDir();
    const binDir = makeTempDir();
    const callLog = path.join(binDir, "calls");
    writeExecutable(path.join(binDir, "git"), `#!/bin/sh\necho call >> "${callLog}"\nexit 128\n`);
    const stateModule = new URL("../plugins/codex/scripts/lib/state.mjs", import.meta.url).href;
    const script = `
      const { upsertJob } = await import(${JSON.stringify(stateModule)});
      upsertJob(process.argv[1], { id: "task-1", status: "running" });
      upsertJob(process.argv[1], { id: "task-1", status: "completed" });
    `;

    const result = run(process.execPath, ["--input-type=module", "-e", script, workspace], {
      env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}` }
    });

    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(callLog, "utf8"), "call\n");
  }
);
