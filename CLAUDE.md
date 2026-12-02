# CLAUDE.md

项目规则只维护在 AGENTS.md 一处，这里直接引入：

@AGENTS.md

## Claude Code 补充

- Claude Code 不会自动发现 `.agents/skills/` 下的技能。要用时直接读对应的 `SKILL.md`：
  - 工作风格：`.agents/skills/ccs-mode/SKILL.md`
  - 界面与协议验证：`.agents/skills/verify-deepbot/SKILL.md`
  - 新建或维护验证技能：`.agents/skills/create-verification-skill/SKILL.md`、`.agents/skills/maintain-verification-skill/SKILL.md`
  - 把工作偏好沉淀成技能：`.agents/skills/automate-me/SKILL.md`
- 子智能体的角色和模型档位按 ccs-mode「子智能体」一节的 Claude Code 行。
