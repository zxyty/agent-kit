// The evidence gate's texts (from the old catalogue): zh first, en second.
const ZH: Record<string, string> = {
  'evidence.head': '这一轮改的是{kinds}——证据',
  'evidence.kind.sep': '、',
  'evidence.error': '（完成证据没有核对完：{why}）',
  'evidence.kind.ui': '界面',
  'evidence.kind.behavior': '行为',
  'evidence.found.check': '✓ 改动之后跑过检查并通过：{cmd}',
  'evidence.found.image': '✓ 改动之后看过渲染结果：{file}',
  'evidence.missing.check': '✗ 改动之后没有跑过测试 / 类型检查 / 构建',
  'evidence.missing.checkFailed': '✗ 改动之后的检查没有通过：{cmd}',
  'evidence.missing.image': '✗ 改动之后没有看过渲染结果（截图或渲染后查看）',
}
const EN: Record<string, string> = {
  'evidence.head': 'this turn changed {kinds} — evidence',
  'evidence.kind.sep': ' and ',
  'evidence.error': '(the evidence check did not finish: {why})',
  'evidence.kind.ui': 'what you see',
  'evidence.kind.behavior': 'behaviour',
  'evidence.found.check': '✓ a check passed after the change: {cmd}',
  'evidence.found.image': '✓ the rendered result was looked at after the change: {file}',
  'evidence.missing.check': '✗ no test / type check / build was run after the change',
  'evidence.missing.checkFailed': '✗ the check after the change did not pass: {cmd}',
  'evidence.missing.image': '✗ the rendered result was not looked at after the change (screenshot or render, then view)',
}
const zh = (process.env.LC_ALL ?? process.env.LANG ?? '').toLowerCase().startsWith('zh')

/** The text for a key in the user's language, `{name}` filled from `params`. */
export function t(key: string, params: Record<string, string | number> = {}): string {
  const text = (zh ? ZH[key] : EN[key]) ?? ZH[key] ?? key
  return text.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`))
}
