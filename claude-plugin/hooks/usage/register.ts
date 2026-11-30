import type { Register } from 'claude-code'

// Claude Code reports subscription usage on each measure. The Agent Inspector VS Code extension reads this file,
// so the sidebar shows the same numbers in VS Code and in the CLI without reading any credentials.
const FILE = 'agent-inspector-usage.json'
const KINDS = ['five_hour', 'seven_day']

export const register: Register = (on) => {
  // Last written windows, so the file changes only when usage does.
  let last = ''

  on('session.measure', async ($, e, next) => {
    try {
      const limits: Record<string, { used_percentage: number; resets_at: number | null }> = {}
      for (const kind of KINDS) {
        const w = e.rateLimits.find((r) => r.kind === kind)
        if (w) limits[kind] = { used_percentage: w.percentUsed, resets_at: w.resetsAt ? Date.parse(w.resetsAt) / 1000 : null }
      }
      const text = JSON.stringify(limits)
      if (Object.keys(limits).length && text !== last) {
        const home = (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE')) ?? '~'
        const dir = (await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${home}/.claude`
        const updatedAt = Math.floor((await $.clock.now()) / 1000)
        await $.fs.write(`${dir}/${FILE}`, JSON.stringify({ rate_limits: limits, updatedAt }))
        last = text
      }
    } catch { /* The sidebar is optional: never block a session over it. */ }
    return next(e)
  })
}
