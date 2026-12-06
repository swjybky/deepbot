### Authoring a skill（编写或修改技能）

**你对技能的语气负责。**

1. 按当前工具的技能编写方式起草 `SKILL.md`（有内置技能编写辅助时调用它，没有时按 [automate-me](../../automate-me/SKILL.md) 第 4 步手写）。
2. 校验技能：frontmatter 有 `name` 和 `description`，引用的文件都存在，指向其他技能的链接都能解析。项目技能放在 `.agents/skills/<名字>/`，四个工具都能加载（Claude Code 经 `.claude/skills` 符号链接）。跑 `pnpm --silent verify test verify` 确认 `skills.test.mjs` 通过。
3. 结构性的改动要有测试用例。主观性的改动跳过。
4. 在主分支提交。

拿不准的就删。只保留会改变决策的文字。直接告诉它做什么，不讲理由；只有规则没有理由就看不懂时才解释。语气和范围相匹配。指向结构化的来源（类型、README、配置），按 **Encode Lessons in Structure** 来。通过路径委派给其他技能，不要复述它们的内容。反复遇到却没被记录下来的工作流 → 提议新建一个技能。

**回复：** 技能摘要、关键设计决策、校验结果。
