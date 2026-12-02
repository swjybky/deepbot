# CLAUDE.md

项目规则只维护在 AGENTS.md 一处，这里直接引入：

@AGENTS.md

## Claude Code 补充

- `.claude/skills` 是指向 `../.agents/skills` 的符号链接，所以 `.agents/skills/` 里的技能 Claude Code 会自动加载，也能用 `/<技能名>` 调用。不要在 `.claude/skills/` 下另放副本。
- 子智能体的角色和模型档位按 ccs-mode「子智能体」一节的 Claude Code 行。
