import test from "node:test";
import assert from "node:assert/strict";

import { terminateProcessTree } from "../plugins/codex/scripts/lib/process.mjs";

test("terminateProcessTree uses taskkill on Windows", () => {
  let captured = null;
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl(command, args) {
      captured = { command, args };
      return {
        command,
        args,
        status: 0,
        signal: null,
        stdout: "",
        stderr: "",
        error: null
      };
    },
    killImpl() {
      throw new Error("kill fallback should not run");
    }
  });

  assert.deepEqual(captured, {
    command: "taskkill",
    args: ["/PID", "1234", "/T", "/F"]
  });
  assert.equal(outcome.delivered, true);
  assert.equal(outcome.method, "taskkill");
});

function taskkillFailure(status, output) {
  return (command, args) => ({
    command,
    args,
    status,
    signal: null,
    stdout: "",
    stderr: output,
    error: null
  });
}

function probeError(code) {
  return Object.assign(new Error(`kill ${code}`), { code });
}

test("terminateProcessTree runs taskkill without a shell so Git Bash cannot rewrite /PID", () => {
  let capturedOptions = null;
  terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl(command, args, options) {
      capturedOptions = options;
      return { command, args, status: 0, signal: null, stdout: "", stderr: "", error: null };
    }
  });

  assert.equal(capturedOptions.shell, false);
});

for (const [language, output] of [
  ["English", 'ERROR: The process "1234" not found.'],
  ["Korean", '오류: 프로세스 "1234"을(를) 찾을 수 없습니다.']
]) {
  test(`terminateProcessTree treats missing Windows processes as already stopped (${language})`, () => {
    const probes = [];
    const outcome = terminateProcessTree(1234, {
      platform: "win32",
      runCommandImpl: taskkillFailure(128, output),
      killImpl(pid, signal) {
        probes.push([pid, signal]);
        throw probeError("ESRCH");
      }
    });

    assert.deepEqual(probes, [[1234, 0]]);
    assert.equal(outcome.attempted, true);
    assert.equal(outcome.delivered, false);
    assert.equal(outcome.method, "taskkill");
    assert.equal(outcome.result.status, 128);
  });
}

test("terminateProcessTree fails when taskkill leaves the Windows process running", () => {
  // A child of the tree can be reported as missing while the root is still alive.
  const runCommandImpl = taskkillFailure(255, "Reason: There is no running instance of the task.");

  assert.throws(
    () => terminateProcessTree(1234, { platform: "win32", runCommandImpl, killImpl: () => true }),
    /taskkill \/PID 1234 \/T \/F: exit=255/
  );
  assert.throws(
    () =>
      terminateProcessTree(1234, {
        platform: "win32",
        runCommandImpl,
        killImpl() {
          throw probeError("EPERM");
        }
      }),
    /taskkill \/PID 1234 \/T \/F: exit=255/
  );
});
