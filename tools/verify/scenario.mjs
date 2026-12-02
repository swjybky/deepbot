// Scenario files (tools/verify/scenarios/<name>.json) compile to the nsh/test step script that
// `nsh test App.tsx` reads from stdin. Selectors are nsh/test selectors: `id:<testID>`,
// `label:<accessibilityLabel>`, `text:<text>`.
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { repo, VerifyError } from './paths.mjs';

export const scenarioDir = join(repo, 'tools/verify/scenarios');
const WAIT = 20000;

/** One key per step. `raw` is an escape hatch for nsh/test code the table below does not cover. */
const actions = {
  wait: v => `await app.waitFor(${j(v)}, { timeout: ${WAIT} });`,
  gone: v => `await app.waitFor(${j(v)}, { timeout: ${WAIT}, state: "gone" });`,
  waitText: v => `await app.waitUntil(() => app.texts().some(t => t.includes(${j(v)})), { timeout: ${WAIT} });`,
  noText: v => `if (app.texts().some(t => t.includes(${j(v)}))) throw new Error(${j(`unexpected text on screen: ${v}`)});`,
  press: v => `await app.press(${j(v)});`,
  type: ([selector, text]) => `await app.type(${j(selector)}, ${j(text)});`,
  // `[selector, "text"]` pastes text; `[selector, { files: [...], uris: [...], text }]` pastes clipboard content as nsh/test's PasteContent.
  paste: ([selector, content]) => `await app.paste(${j(selector)}, ${j(typeof content === 'string' ? { text: content } : content)});`,
  clear: v => `await app.clear(${j(v)});`,
  submit: v => `await app.submit(${j(v)});`,
  key: v => `await app.keyboard.press(${j(v)});`,
  hover: v => `await app.hover(${j(v)});`,
  rightClick: v => `await app.rightClick(${j(v)});`,
  chooseMenuItem: v => `await app.chooseMenuItem(${j(v)});`,
  answerDialog: ([title, button]) => `app.onDialog(d => d.title === ${j(title)} ? ${j(button)} : null);`,
  select: ([trigger, option]) => `await app.press(${j(trigger)}); await app.waitFor(${j(option)}, { timeout: ${WAIT} }); await app.press(${j(option)});`,
  value: ([selector, text]) => `await app.waitUntil(() => app.value(${j(selector)}) === ${j(text)}, { timeout: ${WAIT} });`,
  enabled: v => `if (!app.enabled(${j(v)})) throw new Error(${j(`expected enabled: ${v}`)});`,
  disabled: v => `await app.waitUntil(() => app.shows(${j(v)}) && !app.enabled(${j(v)}), { timeout: ${WAIT} });`,
  pause: v => `await app.wait(${Math.min(Number(v) || 0, 5000)});`,
  raw: v => String(v),
};

function j(value) { return JSON.stringify(value); }

export function loadScenario(nameOrPath) {
  const file = nameOrPath.endsWith('.json') ? nameOrPath : join(scenarioDir, `${nameOrPath}.json`);
  if (!existsSync(file)) throw new VerifyError('SCENARIO_NOT_FOUND', `场景不存在：${nameOrPath}`, '执行 ui scenarios 查看可用场景');
  const scenario = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(scenario.steps) || scenario.steps.length === 0) throw new VerifyError('SCENARIO_INVALID', `${file} 缺少 steps`, '每个场景需要非空 steps 数组');
  scenario.name ??= basename(file, '.json');
  for (const [index, step] of scenario.steps.entries()) {
    const keys = Object.keys(step);
    if (keys.length !== 1 || !(keys[0] in actions || keys[0] === 'screenshot')) {
      throw new VerifyError('SCENARIO_INVALID', `${scenario.name} 第 ${index + 1} 步无效：${JSON.stringify(step)}`, `每步只能有一个键：${[...Object.keys(actions), 'screenshot'].join('、')}`);
    }
    if ('screenshot' in step && !/^[a-z0-9-]+$/.test(step.screenshot)) {
      throw new VerifyError('SCENARIO_INVALID', `截图名只能含小写字母、数字和连字符：${step.screenshot}`, '修改场景文件');
    }
  }
  return scenario;
}

/**
 * Replaces placeholders in every string of the steps: `{{token}}` (unique to this drive: scenarios of
 * one run share a data directory, so text a step waits for must not match what an earlier drive left),
 * `{{data}}` (this run's data directory, an existing absolute folder), `{{modelUrl}}` (the fake model)
 * and `{{repo}}` (the repository root, for fixtures such as apps/desktop/tests/fixtures/*).
 */
export function withVars(steps, vars) {
  let text = JSON.stringify(steps);
  for (const [key, value] of Object.entries(vars)) text = text.replaceAll(`{{${key}}}`, JSON.stringify(String(value)).slice(1, -1));
  const left = /\{\{([a-zA-Z]+)\}\}/.exec(text);
  if (left) throw new VerifyError('SCENARIO_INVALID', `未知占位符 {{${left[1]}}}`, `可用占位符：${Object.keys(vars).map(k => `{{${k}}}`).join('、')}`);
  return JSON.parse(text);
}

/**
 * Wraps the steps so every run leaves on-screen text, and a failure screenshot when a step fails.
 * `EVIDENCE` (this drive's evidence directory) is in scope for `raw` steps and `ui steps` scripts.
 */
export function compileSteps(steps, { evidence, headless }) {
  const lines = steps.map(step => {
    const [action, value] = Object.entries(step)[0];
    if (action === 'screenshot') {
      return headless ? `// screenshot ${value} skipped (headless)`
        : `await app.wait(300); await app.screenshot(${j(join(evidence, `${value}.png`))});`;
    }
    return actions[action](value);
  });
  const failShot = headless ? '' : `await app.screenshot(${j(join(evidence, 'failed.png'))}).catch(() => {});`;
  return [
    `const EVIDENCE = ${j(evidence)};`,
    'try {',
    ...lines.map(line => '  ' + line),
    '  console.log("VERIFY_TEXTS " + JSON.stringify(app.texts()));',
    '} catch (error) {',
    '  console.log("VERIFY_TEXTS " + JSON.stringify(app.texts()));',
    `  ${failShot}`,
    '  throw error;',
    '}',
    '',
  ].join('\n');
}
