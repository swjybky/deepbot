import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import {
  BOT_AUTO_APPROVAL_10M_LIMIT,
  DEFAULT_BOT_APPROVAL_POLICY,
  DEFAULT_MAX_AUTO_APPROVALS_PER_WORK,
  evaluateApprovalPolicy,
  normalizeBotApprovalPolicy,
  validateCustomAllowCommandPrefix,
  type ActiveApprovalContext,
  type UnifiedPermissionProposal,
} from "../src/policy/approval-policy.ts";
import type { ApprovalExecutorMeta, BotApprovalPolicy } from "../src/protocol.ts";

const T3_EXECUTOR: ApprovalExecutorMeta = {
  kind: "t3",
  assignee: "t3code",
  label: "T3 Code",
};

const HERDR_EXECUTOR: ApprovalExecutorMeta = {
  kind: "herdr",
  assignee: "herdr",
  label: "Herdr · Claude Code",
  terminal: "t1",
  agent: "claude",
};

async function makeFixture() {
  const root = await mkdtemp(join(tmpdir(), "deepbot-approval-policy-"));
  const cwd = join(root, "project");
  const shared = join(root, "shared");
  const outside = join(root, "outside");
  await mkdir(cwd, { recursive: true });
  await mkdir(shared, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(cwd, "src.ts"), "export const x = 1;\n");
  await writeFile(join(cwd, ".env"), "SECRET=123\n");
  await writeFile(join(cwd, ".env.local"), "SECRET=456\n");
  await writeFile(join(cwd, "connectors.json"), "{}\n");
  await writeFile(join(shared, "doc.md"), "# shared\n");
  await writeFile(join(outside, "secret.txt"), "outside\n");
  await symlink(outside, join(cwd, "escape-link"));
  await symlink(join(outside, "does-not-exist"), join(cwd, "dangling-link"));

  const makeCtx = (overrides: Partial<ActiveApprovalContext> = {}): ActiveApprovalContext => ({
    botId: "bot-1",
    workId: "work-1",
    cwd,
    workspace: cwd,
    allowedRoots: [cwd, shared],
    permissions: { files: true, browser: true, confirmPublish: true, deleteFiles: false },
    policy: { mode: "low_risk_auto" },
    requestedBy: "me",
    t3RequireApproval: false,
    autoApprovedCountInWork: 0,
    autoApprovedCountRecent10m: 0,
    ...overrides,
  });

  return {
    root,
    cwd,
    shared,
    outside,
    makeCtx,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

test("approval policy covers all 11 categories across manual, low_risk_auto, and custom modes", async () => {
  const f = await makeFixture();
  try {
    const cases: Array<{
      name: string;
      proposal: UnifiedPermissionProposal;
      expectedCategory: string;
      expectedLevel: string;
      expectedHardBlocked: boolean;
      autoInLowRisk: boolean;
      autoInCustomWithWorkspaceEdit: boolean;
    }> = [
      {
        name: "read_inspect (git status)",
        proposal: { executor: T3_EXECUTOR, requestKind: "command", parseConfidence: "structured", command: "git status --short" },
        expectedCategory: "read_inspect",
        expectedLevel: "low",
        expectedHardBlocked: false,
        autoInLowRisk: true,
        autoInCustomWithWorkspaceEdit: true,
      },
      {
        name: "test_lint_build (pnpm test)",
        proposal: { executor: T3_EXECUTOR, requestKind: "command", parseConfidence: "structured", command: "pnpm --filter @deepbot/agent typecheck" },
        expectedCategory: "test_lint_build",
        expectedLevel: "low",
        expectedHardBlocked: false,
        autoInLowRisk: true,
        autoInCustomWithWorkspaceEdit: true,
      },
      {
        name: "workspace_edit (structured update in cwd)",
        proposal: {
          executor: T3_EXECUTOR,
          requestKind: "file-change",
          parseConfidence: "structured",
          fileChanges: [{ path: "src.ts", operation: "update" }],
        },
        expectedCategory: "workspace_edit",
        expectedLevel: "medium",
        expectedHardBlocked: false,
        autoInLowRisk: false,
        autoInCustomWithWorkspaceEdit: true,
      },
      {
        name: "workspace_create (create file in cwd)",
        proposal: {
          executor: T3_EXECUTOR,
          requestKind: "file-change",
          parseConfidence: "structured",
          fileChanges: [{ path: "new-file.ts", operation: "create" }],
        },
        expectedCategory: "workspace_create",
        expectedLevel: "medium",
        expectedHardBlocked: false,
        autoInLowRisk: false,
        autoInCustomWithWorkspaceEdit: false,
      },
      {
        name: "command_general (make)",
        proposal: { executor: T3_EXECUTOR, requestKind: "command", parseConfidence: "structured", command: "make all" },
        expectedCategory: "command_general",
        expectedLevel: "high",
        expectedHardBlocked: false,
        autoInLowRisk: false,
        autoInCustomWithWorkspaceEdit: false,
      },
      {
        name: "network_external (curl)",
        proposal: { executor: T3_EXECUTOR, requestKind: "command", parseConfidence: "structured", command: "curl https://example.com" },
        expectedCategory: "network_external",
        expectedLevel: "high",
        expectedHardBlocked: true,
        autoInLowRisk: false,
        autoInCustomWithWorkspaceEdit: false,
      },
      {
        name: "delete_destructive (rm)",
        proposal: { executor: T3_EXECUTOR, requestKind: "command", parseConfidence: "structured", command: "rm -rf ./dist" },
        expectedCategory: "delete_destructive",
        expectedLevel: "high",
        expectedHardBlocked: true,
        autoInLowRisk: false,
        autoInCustomWithWorkspaceEdit: false,
      },
      {
        name: "vcs_publish (git push)",
        proposal: { executor: T3_EXECUTOR, requestKind: "command", parseConfidence: "structured", command: "git push origin main" },
        expectedCategory: "vcs_publish",
        expectedLevel: "high",
        expectedHardBlocked: true,
        autoInLowRisk: false,
        autoInCustomWithWorkspaceEdit: false,
      },
      {
        name: "out_of_bounds (../outside)",
        proposal: { executor: T3_EXECUTOR, requestKind: "file-read", parseConfidence: "structured", paths: ["../outside/secret.txt"] },
        expectedCategory: "out_of_bounds",
        expectedLevel: "critical",
        expectedHardBlocked: true,
        autoInLowRisk: false,
        autoInCustomWithWorkspaceEdit: false,
      },
      {
        name: "system_privileged (sudo)",
        proposal: { executor: T3_EXECUTOR, requestKind: "command", parseConfidence: "structured", command: "sudo ls" },
        expectedCategory: "system_privileged",
        expectedLevel: "critical",
        expectedHardBlocked: true,
        autoInLowRisk: false,
        autoInCustomWithWorkspaceEdit: false,
      },
      {
        name: "unknown (unknown requestKind)",
        proposal: { executor: HERDR_EXECUTOR, requestKind: "unknown", parseConfidence: "high" },
        expectedCategory: "unknown",
        expectedLevel: "critical",
        expectedHardBlocked: true,
        autoInLowRisk: false,
        autoInCustomWithWorkspaceEdit: false,
      },
    ];

    const customPolicy: BotApprovalPolicy = {
      mode: "custom",
      allowCategories: { readInspect: true, testLintBuild: true, workspaceEdit: true },
    };

    for (const tc of cases) {
      // manual mode: never auto-approves, always computes accurate risk
      const manualRes = await evaluateApprovalPolicy(tc.proposal, f.makeCtx({ policy: DEFAULT_BOT_APPROVAL_POLICY }));
      assert.equal(manualRes.outcome, "require_human", `${tc.name} manual must require_human`);
      assert.equal(manualRes.risk.category, tc.expectedCategory, `${tc.name} manual category`);
      assert.equal(manualRes.risk.level, tc.expectedLevel, `${tc.name} manual level`);
      assert.equal(manualRes.risk.hardBlocked, tc.expectedHardBlocked, `${tc.name} manual hardBlocked`);

      // low_risk_auto mode
      const lowRes = await evaluateApprovalPolicy(tc.proposal, f.makeCtx({ policy: { mode: "low_risk_auto" } }));
      assert.equal(lowRes.outcome, tc.autoInLowRisk ? "auto_approve" : "require_human", `${tc.name} low_risk_auto`);
      assert.equal(lowRes.risk.category, tc.expectedCategory, `${tc.name} low_risk_auto category`);

      // custom mode with workspaceEdit=true
      const customRes = await evaluateApprovalPolicy(tc.proposal, f.makeCtx({ policy: customPolicy }));
      assert.equal(
        customRes.outcome,
        tc.autoInCustomWithWorkspaceEdit ? "auto_approve" : "require_human",
        `${tc.name} custom`,
      );
    }
  } finally {
    await f.cleanup();
  }
});

test("approval policy hard-blocks shell metacharacters, subshells, and only unwraps clean structured /bin/(ba)sh -lc", async () => {
  const f = await makeFixture();
  try {
    const customCtx = f.makeCtx({
      policy: {
        mode: "custom",
        allowCategories: { readInspect: true, testLintBuild: true, workspaceEdit: true },
        customAllowCommandPrefixes: ["make check"],
      },
    });

    const injections = [
      "git status && rm -rf /",
      "git status || id",
      "git status; whoami",
      "git status | cat",
      "git status > out.txt",
      "cat < src.ts",
      "echo $(whoami)",
      "echo `whoami`",
      "git status\nrm -rf /",
      "git status\rid",
      "git status\0id",
      "git status &",
      "sh -c 'git status'",
      "bash -c 'git status'",
      "zsh -c 'git status'",
      "python -c 'import os; os.system(\"id\")'",
      "python3 -c 'print(1)'",
      "node -e 'console.log(1)'",
      "perl -e 'print 1'",
      "ruby -e 'puts 1'",
      "xargs rm",
      "eval 'git status'",
      "make check && rm -rf ./dist",
      "find . -exec rm {} ;",
      "find . -delete",
      "/bin/bash -lc 'git status && id'",
      "/bin/sh -lc 'git status; id'",
      "/bin/bash -lc 'sh -c id'",
      "git -C../outside status",
    ];

    for (const command of injections) {
      const res = await evaluateApprovalPolicy(
        { executor: T3_EXECUTOR, requestKind: "command", parseConfidence: "structured", command },
        customCtx,
      );
      assert.equal(res.outcome, "require_human", `injection must not auto-approve: ${JSON.stringify(command)}`);
      assert.equal(res.risk.hardBlocked, true, `injection must be hardBlocked: ${JSON.stringify(command)}`);
    }

    // Clean structured /bin/bash -lc and /bin/sh -lc unwrap and evaluate the inner command
    for (const cleanWrapped of ["/bin/bash -lc 'git status'", "/bin/sh -lc 'pnpm test'"]) {
      const structuredRes = await evaluateApprovalPolicy(
        { executor: T3_EXECUTOR, requestKind: "command", parseConfidence: "structured", command: cleanWrapped },
        customCtx,
      );
      assert.equal(structuredRes.outcome, "auto_approve", `clean structured wrapper allowed: ${cleanWrapped}`);
      assert.equal(structuredRes.risk.hardBlocked, false);

      // Non-structured (Herdr high) wrapper MUST NOT unwrap
      const herdrRes = await evaluateApprovalPolicy(
        { executor: HERDR_EXECUTOR, requestKind: "command", parseConfidence: "high", command: cleanWrapped },
        customCtx,
      );
      assert.equal(herdrRes.outcome, "require_human", `non-structured wrapper hard-blocked: ${cleanWrapped}`);
      assert.equal(herdrRes.risk.hardBlocked, true);
    }
  } finally {
    await f.cleanup();
  }
});

test("approval policy hard-blocks symlink escapes, dangling links, sensitive paths, and strict cwd on workspace_edit", async () => {
  const f = await makeFixture();
  try {
    const customCtx = f.makeCtx({
      policy: {
        mode: "custom",
        allowCategories: { readInspect: true, testLintBuild: true, workspaceEdit: true },
      },
    });

    // Symlink escape and dangling symlink via file-read, file-change, and command args
    const badPaths = [
      "escape-link/secret.txt",
      "dangling-link",
      "~/.deepbot/config.json",
      "~/.codex/auth.json",
      "~/.ssh/id_rsa",
      "~/.aws/credentials",
      "~/.gnupg/secring.gpg",
      "~/.config/herdr-core/token",
      join(homedir(), ".ssh", "id_ed25519"),
      "connectors.json",
      ".env",
      ".env.local",
      "certs/server.key",
      "certs/ca.pem",
      "my_secret_notes.txt",
      "db_credentials.yaml",
      "/etc/passwd",
      "/proc/self/environ",
      "/sys/kernel/notes",
      "file:///etc/passwd",
    ];

    for (const p of badPaths) {
      const readRes = await evaluateApprovalPolicy(
        { executor: T3_EXECUTOR, requestKind: "file-read", parseConfidence: "structured", paths: [p] },
        customCtx,
      );
      assert.equal(readRes.outcome, "require_human", `file-read must block: ${p}`);
      assert.equal(readRes.risk.category, "out_of_bounds", `file-read category out_of_bounds: ${p}`);
      assert.equal(readRes.risk.level, "critical", `file-read level critical: ${p}`);
      assert.equal(readRes.risk.hardBlocked, true, `file-read hardBlocked: ${p}`);

      const cmdRes = await evaluateApprovalPolicy(
        { executor: T3_EXECUTOR, requestKind: "command", parseConfidence: "structured", command: `cat ${p}` },
        customCtx,
      );
      assert.equal(cmdRes.outcome, "require_human", `cat command must block: ${p}`);
      assert.equal(cmdRes.risk.category, "out_of_bounds", `cat category out_of_bounds: ${p}`);
      assert.equal(cmdRes.risk.hardBlocked, true, `cat hardBlocked: ${p}`);
    }

    // file-read in allowedRoots (shared) is allowed, but workspace_edit in shared (outside cwd) is hardBlocked!
    const sharedRead = await evaluateApprovalPolicy(
      { executor: T3_EXECUTOR, requestKind: "file-read", parseConfidence: "structured", paths: [join(f.shared, "doc.md")] },
      customCtx,
    );
    assert.equal(sharedRead.outcome, "auto_approve");
    assert.equal(sharedRead.risk.category, "read_inspect");

    const sharedEdit = await evaluateApprovalPolicy(
      {
        executor: T3_EXECUTOR,
        requestKind: "file-change",
        parseConfidence: "structured",
        fileChanges: [{ path: join(f.shared, "doc.md"), operation: "update" }],
      },
      customCtx,
    );
    assert.equal(sharedEdit.outcome, "require_human");
    assert.equal(sharedEdit.risk.category, "out_of_bounds");
    assert.equal(sharedEdit.risk.hardBlocked, true);

    // file-change delete / rename / oldPath are hardBlocked
    for (const change of [
      { path: "src.ts", operation: "delete" as const },
      { path: "src2.ts", operation: "rename" as const, oldPath: "src.ts" },
      { path: "src2.ts", operation: "update" as const, oldPath: "src.ts" },
    ]) {
      const res = await evaluateApprovalPolicy(
        { executor: T3_EXECUTOR, requestKind: "file-change", parseConfidence: "structured", fileChanges: [change] },
        customCtx,
      );
      assert.equal(res.outcome, "require_human");
      assert.equal(res.risk.category, "delete_destructive");
      assert.equal(res.risk.hardBlocked, true);
    }

    // workspace_edit with parseConfidence="high": 1 file allowed, 2 files require human
    const highOne = await evaluateApprovalPolicy(
      {
        executor: HERDR_EXECUTOR,
        requestKind: "file-change",
        parseConfidence: "high",
        fileChanges: [{ path: "src.ts", operation: "update" }],
      },
      customCtx,
    );
    assert.equal(highOne.outcome, "auto_approve");
    if (highOne.outcome === "auto_approve") assert.equal(highOne.ruleId, "builtin:workspace_edit");

    const highTwo = await evaluateApprovalPolicy(
      {
        executor: HERDR_EXECUTOR,
        requestKind: "file-change",
        parseConfidence: "high",
        fileChanges: [
          { path: "src.ts", operation: "update" },
          { path: "src.ts", operation: "update" },
        ],
      },
      customCtx,
    );
    assert.equal(highTwo.outcome, "require_human");
    if (highTwo.outcome === "require_human") assert.equal(highTwo.reasonCode, "not_whitelisted");
  } finally {
    await f.cleanup();
  }
});

test("approval policy evaluates guest-originated/guest-touched works normally while enforcing Layer 0 gates: fullAccessOverride, low confidence, global permissions, Herdr toggle, and circuit breakers", async () => {
  const f = await makeFixture();
  try {
    const safeCmd: UnifiedPermissionProposal = {
      executor: T3_EXECUTOR,
      requestKind: "command",
      parseConfidence: "structured",
      command: "git status",
    };

    // 1. Guest requestedBy follows Bot's approval policy normally
    const guestReq = await evaluateApprovalPolicy(
      safeCmd,
      f.makeCtx({ requestedBy: "acct:guest-1", policy: { mode: "custom", allowCategories: { readInspect: true, testLintBuild: true, workspaceEdit: true } } }),
    );
    assert.equal(guestReq.outcome, "auto_approve");
    if (guestReq.outcome === "auto_approve") assert.equal(guestReq.ruleId, "builtin:read_inspect");
    assert.equal(guestReq.risk.hardBlocked, false);
    assert.equal(guestReq.risk.category, "read_inspect");

    // 2. Owner work with guestTouched=true follows Bot's approval policy normally
    const guestTouched = await evaluateApprovalPolicy(
      safeCmd,
      f.makeCtx({ requestedBy: "me", guestTouched: true, policy: { mode: "low_risk_auto" } }),
    );
    assert.equal(guestTouched.outcome, "auto_approve");
    if (guestTouched.outcome === "auto_approve") assert.equal(guestTouched.ruleId, "builtin:read_inspect");
    assert.equal(guestTouched.risk.hardBlocked, false);

    // 3. fullAccessOverride
    const fullAccess = await evaluateApprovalPolicy(
      { ...safeCmd, fullAccessOverride: true },
      f.makeCtx({ policy: { mode: "low_risk_auto" } }),
    );
    assert.equal(fullAccess.outcome, "require_human");
    assert.equal(fullAccess.risk.level, "critical");
    assert.equal(fullAccess.risk.category, "system_privileged");
    assert.equal(fullAccess.risk.hardBlocked, true);

    // 4. Low parseConfidence
    const lowConf = await evaluateApprovalPolicy(
      { ...safeCmd, executor: HERDR_EXECUTOR, parseConfidence: "low" },
      f.makeCtx({ policy: { mode: "low_risk_auto" } }),
    );
    assert.equal(lowConf.outcome, "require_human");
    assert.equal(lowConf.risk.level, "critical");
    assert.equal(lowConf.risk.category, "unknown");
    assert.equal(lowConf.risk.hardBlocked, true);

    // 5. Global files=false -> hard_deny
    const filesDisabled = await evaluateApprovalPolicy(
      { executor: T3_EXECUTOR, requestKind: "file-read", parseConfidence: "structured", paths: ["src.ts"] },
      f.makeCtx({ permissions: { files: false, browser: true, confirmPublish: true, deleteFiles: false } }),
    );
    assert.equal(filesDisabled.outcome, "hard_deny");
    if (filesDisabled.outcome === "hard_deny") assert.equal(filesDisabled.reasonCode, "global_files_disabled");
    assert.equal(filesDisabled.risk.hardBlocked, true);

    // 6. t3RequireApproval=true
    const forcedManual = await evaluateApprovalPolicy(safeCmd, f.makeCtx({ t3RequireApproval: true }));
    assert.equal(forcedManual.outcome, "require_human");
    if (forcedManual.outcome === "require_human") assert.equal(forcedManual.reasonCode, "work_forced_manual");

    // 7. allowHerdrAutoApprove=false blocks Herdr but allows T3
    const herdrDisabledCtx = f.makeCtx({ policy: { mode: "low_risk_auto", allowHerdrAutoApprove: false } });
    const herdrBlocked = await evaluateApprovalPolicy({ ...safeCmd, executor: HERDR_EXECUTOR, parseConfidence: "high" }, herdrDisabledCtx);
    assert.equal(herdrBlocked.outcome, "require_human");
    if (herdrBlocked.outcome === "require_human") assert.equal(herdrBlocked.reasonCode, "herdr_auto_approve_disabled");
    const t3StillAllowed = await evaluateApprovalPolicy(safeCmd, herdrDisabledCtx);
    assert.equal(t3StillAllowed.outcome, "auto_approve");

    // 8. Circuit breakers: per-work and 10-minute rolling limit
    const perWorkTripped = await evaluateApprovalPolicy(
      safeCmd,
      f.makeCtx({ autoApprovedCountInWork: DEFAULT_MAX_AUTO_APPROVALS_PER_WORK }),
    );
    assert.equal(perWorkTripped.outcome, "require_human");
    if (perWorkTripped.outcome === "require_human") assert.equal(perWorkTripped.reasonCode, "circuit_breaker_tripped");

    const customLimitTripped = await evaluateApprovalPolicy(
      safeCmd,
      f.makeCtx({ policy: { mode: "low_risk_auto", maxAutoApprovalsPerWork: 3 }, autoApprovedCountInWork: 3 }),
    );
    assert.equal(customLimitTripped.outcome, "require_human");
    if (customLimitTripped.outcome === "require_human") assert.equal(customLimitTripped.reasonCode, "circuit_breaker_tripped");

    const windowTripped = await evaluateApprovalPolicy(
      safeCmd,
      f.makeCtx({ autoApprovedCountRecent10m: BOT_AUTO_APPROVAL_10M_LIMIT }),
    );
    assert.equal(windowTripped.outcome, "require_human");
    if (windowTripped.outcome === "require_human") assert.equal(windowTripped.reasonCode, "circuit_breaker_tripped");
  } finally {
    await f.cleanup();
  }
});

test("customAllowCommandPrefixes validates boundaries strictly and matches on word boundaries only", async () => {
  const f = await makeFixture();
  try {
    const rejectedPrefixes = [
      "",
      "   ",
      "make *",
      "make ?",
      "make [ab]",
      "make check && echo ok",
      "make check || echo ok",
      "make check; ls",
      "make check | cat",
      "make check > out",
      "make check < in",
      "make $HOME",
      "make `id`",
      "make\ncheck",
      "make\rcheck",
      "make\0check",
      "make (check)",
      "make {check}",
      "make \\check",
      "../script",
      "scripts/check",
      "~/bin/check",
      "rm -rf",
      "sudo make",
      "su root",
      "doas make",
      "sh",
      "bash",
      "zsh",
      "curl",
      "wget",
      "ssh",
      "scp",
      "chmod",
      "chown",
      "kill",
      "dd",
      "mkfs",
      "mkfs.ext4",
      "eval",
      "xargs",
      "git push",
      "git tag",
      "git reset",
      "git clean",
      "git checkout",
      "npm publish",
      "pnpm publish",
      "cargo publish",
      "gh release",
      "gh pr merge",
      "docker ps",
      "node -e",
      "python -c",
      "python3 -c",
      "find .",
    ];

    for (const bad of rejectedPrefixes) {
      const res = validateCustomAllowCommandPrefix(bad);
      assert.equal(res.ok, false, `must reject prefix: ${JSON.stringify(bad)}`);
      assert.throws(() =>
        normalizeBotApprovalPolicy({ mode: "custom", customAllowCommandPrefixes: [bad] }),
      );
    }

    // Invalid maxAutoApprovalsPerWork rejected
    for (const badMax of [0, -1, 101, 1.5, Number.NaN]) {
      assert.throws(() =>
        normalizeBotApprovalPolicy({ mode: "low_risk_auto", maxAutoApprovalsPerWork: badMax }),
      );
    }

    // Valid prefixes normalize and deduplicate
    const policy = normalizeBotApprovalPolicy({
      mode: "custom",
      customAllowCommandPrefixes: ["  just   check  ", "make test", "just check"],
      maxAutoApprovalsPerWork: 25,
    });
    assert.deepEqual(policy.customAllowCommandPrefixes, ["just check", "make test"]);
    assert.equal(policy.maxAutoApprovalsPerWork, 25);

    const ctx = f.makeCtx({ policy });

    // Exact match and word-boundary prefix match pass
    const exactMatch = await evaluateApprovalPolicy(
      { executor: T3_EXECUTOR, requestKind: "command", parseConfidence: "structured", command: "just check" },
      ctx,
    );
    assert.equal(exactMatch.outcome, "auto_approve");
    if (exactMatch.outcome === "auto_approve") assert.equal(exactMatch.ruleId, "custom:prefix:0");

    const argMatch = await evaluateApprovalPolicy(
      { executor: T3_EXECUTOR, requestKind: "command", parseConfidence: "structured", command: "make test --verbose" },
      ctx,
    );
    assert.equal(argMatch.outcome, "auto_approve");
    if (argMatch.outcome === "auto_approve") assert.equal(argMatch.ruleId, "custom:prefix:1");

    // Non-word-boundary prefix MUST NOT match
    const partialWord = await evaluateApprovalPolicy(
      { executor: T3_EXECUTOR, requestKind: "command", parseConfidence: "structured", command: "make testing" },
      ctx,
    );
    assert.equal(partialWord.outcome, "require_human");
    if (partialWord.outcome === "require_human") assert.equal(partialWord.reasonCode, "not_whitelisted");

    // Custom prefix NEVER overrides Layer 1 hard-block (sensitive path or metacharacter)
    const prefixWithSensitive = await evaluateApprovalPolicy(
      { executor: T3_EXECUTOR, requestKind: "command", parseConfidence: "structured", command: "just check ~/.ssh/id_rsa" },
      ctx,
    );
    assert.equal(prefixWithSensitive.outcome, "require_human");
    assert.equal(prefixWithSensitive.risk.hardBlocked, true);
  } finally {
    await f.cleanup();
  }
});

test("approval policy performance benchmark: 1000 pure command rules < 2ms avg, 1000 realpath checks < 10ms avg", async () => {
  const f = await makeFixture();
  try {
    const ctx = f.makeCtx({
      policy: {
        mode: "custom",
        allowCategories: { readInspect: true, testLintBuild: true, workspaceEdit: true },
        customAllowCommandPrefixes: ["just check", "make test"],
      },
    });
    const cmdProposal: UnifiedPermissionProposal = {
      executor: T3_EXECUTOR,
      requestKind: "command",
      parseConfidence: "structured",
      command: "pnpm --filter @deepbot/agent typecheck",
    };
    const pathProposal: UnifiedPermissionProposal = {
      executor: T3_EXECUTOR,
      requestKind: "file-change",
      parseConfidence: "structured",
      fileChanges: [{ path: "src.ts", operation: "update" }],
    };

    // Warmup
    for (let i = 0; i < 20; i++) {
      await evaluateApprovalPolicy(cmdProposal, ctx);
      await evaluateApprovalPolicy(pathProposal, ctx);
    }

    const iterations = 1000;
    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) {
      const r = await evaluateApprovalPolicy(cmdProposal, ctx);
      assert.equal(r.outcome, "auto_approve");
    }
    const cmdTotalMs = performance.now() - t0;
    const cmdAvgMs = cmdTotalMs / iterations;

    const t1 = performance.now();
    for (let i = 0; i < iterations; i++) {
      const r = await evaluateApprovalPolicy(pathProposal, ctx);
      assert.equal(r.outcome, "auto_approve");
    }
    const pathTotalMs = performance.now() - t1;
    const pathAvgMs = pathTotalMs / iterations;

    console.log(
      `[bench] approval-policy: pure-command ${iterations}x total=${cmdTotalMs.toFixed(2)}ms avg=${cmdAvgMs.toFixed(4)}ms; realpath ${iterations}x total=${pathTotalMs.toFixed(2)}ms avg=${pathAvgMs.toFixed(4)}ms`,
    );

    assert.ok(cmdAvgMs < 2, `pure command avg ${cmdAvgMs.toFixed(4)}ms must be < 2ms`);
    assert.ok(pathAvgMs < 10, `realpath avg ${pathAvgMs.toFixed(4)}ms must be < 10ms`);
  } finally {
    await f.cleanup();
  }
});
