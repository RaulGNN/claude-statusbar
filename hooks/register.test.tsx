import { expect, test } from 'claude-code/testing'

const BAND = {
  plugin: 'statusbar',
  component: 'AbovePrompt',
  surface: 'terminal',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 160, scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as const

for (const [name, breakdown, shown] of [
  ['on', { isAutoCompactEnabled: true, autoCompactThreshold: 967_000 }, /auto 967k/],
  ['off', { isAutoCompactEnabled: false }, /auto off/],
] as const) {
  test(`the band shows auto-compact ${name}, with block-element bars`, async ($, on) => {
    on('session.cwd', () => ({ value: '/home/u/p' }))
    on('session.usage', () => ({
      value: { startedAt: 0, rateLimits: [], context: { window: 1_000_000, tokens: 220_000, percent: 22, breakdown: breakdown as never } },
    }))
    on('env.get', () => ({ value: undefined }))
    on('clock.now', () => ({ value: 1000 }))
    on('clock.every', () => ({ value: undefined }))
    on('ui.status', () => ({ value: undefined }))
    on('session.start', (_, e) => ({ cwd: e.cwd }))

    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount(BAND)
    const text = (await ui.find({ type: 'Box' }))?.text ?? ''

    expect(text).toMatch(shown)
    expect(text).toMatch(/ctx ██░░░░░░░░ 220k/)
    expect(text).not.toMatch(/[▰▱]/)
    await ui.unmount()
  })
}

for (const [name, stdout, exitCode, tokens, color, git] of [
  ['dirty repo near the threshold', '## main...origin/main\n M a.ts\n', 0, 340_000, 'error', '(⎇ main*)'],
  ['clean new repo, warning', '## No commits yet on dev\n', 0, 280_000, 'warning', '(⎇ dev)'],
  ['outside a repo, calm', '', 128, 100_000, 'permission', null],
] as const) {
  test(`branch, model, short path and context color: ${name}`, async ($, on) => {
    on('session.cwd', () => ({ value: '/home/u/a/b/c/d' }))
    on('session.usage', () => ({
      value: {
        startedAt: 0,
        rateLimits: [],
        context: {
          window: 1_000_000,
          tokens,
          percent: tokens / 10_000,
          breakdown: { isAutoCompactEnabled: true, autoCompactThreshold: 367_000, modelLabel: 'Sonnet 5.5' } as never,
        },
      },
    }))
    on('process.run', () => ({
      value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
    }))
    on('env.get', () => ({ value: undefined }))
    on('clock.now', () => ({ value: 1000 }))
    on('clock.every', () => ({ value: undefined }))
    on('ui.status', () => ({ value: undefined }))
    on('session.start', (_, e) => ({ cwd: e.cwd }))

    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount(BAND)
    const text = (await ui.find({ type: 'Box' }))?.text ?? ''
    const ctx = await ui.find({ type: 'Text', text: /^ctx / })

    expect(text).toContain('📁 …/c/d')
    expect(text).toContain('Sonnet 5.5')
    expect(ctx?.props.color).toBe(color)
    if (git === null) expect(text).not.toContain('⎇')
    else expect(text).toContain(`📁 …/c/d${git} │`)
    await ui.unmount()
  })
}

for (const [name, percentUsed, sizes, isBusy] of [
  ['with something to say', 60, [100_000, 120_000, 140_000], true],
  ['with nothing to say', 10, [140_000], false],
] as const) {
  test(`second line ${name}`, async ($, on) => {
    let tokens: number = sizes[0]
    on('session.cwd', () => ({ value: '/home/u/p' }))
    on('session.usage', () => ({
      value: {
        startedAt: 0,
        // 3h left of the 5h window, so 2h elapsed
        rateLimits: [{ kind: 'five_hour', percentUsed, resetsAt: new Date(3 * 3_600_000).toISOString() }],
        context: {
          window: 1_000_000,
          tokens,
          percent: 14,
          breakdown: { isAutoCompactEnabled: true, autoCompactThreshold: 367_000 } as never,
        },
      },
    }))
    on('process.run', (_, e) => ({
      value: {
        exitCode: 0,
        stdout: e.argv.includes('diff')
          ? isBusy ? ' 1 file changed, 120 insertions(+), 34 deletions(-)\n' : ''
          : isBusy ? '## main...origin/main [ahead 2, behind 1]\n M a\n?? b\n' : '## main...origin/main\n',
        stderr: '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    }))
    on('env.get', () => ({ value: undefined }))
    on('clock.now', () => ({ value: 0 }))
    on('clock.every', () => ({ value: undefined }))
    on('ui.status', () => ({ value: undefined }))
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('turn.complete', () => ({ text: '' }))

    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    for (const size of sizes) {
      tokens = size
      await $.turn.complete({ turnId: 't', reason: 'answer', answer: '' } as never)
    }
    const ui = await $.ui.mount(BAND)
    const text = (await ui.find({ type: 'Box' }))?.text ?? ''

    const extras = ['~11 turns to compact', '5h limit out in ~1h20', '+120 -34 in 2 files', '↑2 unpushed', '↓1 behind']
    for (const extra of extras) {
      if (isBusy) expect(text).toContain(extra)
      else expect(text).not.toContain(extra)
    }
    await ui.unmount()
  })
}

test('/ctx lists what takes up the context, and who inside skills and MCP', async ($, on) => {
  const category = (name: string, tokens: number, kind: string, isDeferred = false) =>
    ({ name, tokens, kind, isDeferred, color: 'x' })
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      rateLimits: [],
      context: {
        window: 1_000_000,
        breakdown: {
          totalTokens: 100_000,
          categories: [
            category('Skills', 10_000, 'used'),
            category('Messages', 90_000, 'used'),
            category('MCP tools (deferred)', 30_000, 'deferred', true),
            category('Free space', 900_000, 'free'),
          ],
          skills: {
            skillFrontmatter: [
              { name: 'a', source: 'plugin', pluginName: 'video', tokens: 4000 },
              { name: 'b', source: 'plugin', pluginName: 'video', tokens: 3000 },
              { name: 'c', source: 'userSettings', tokens: 3000 },
            ],
          },
          mcpTools: [
            { name: 'x', serverName: 'Gmail', tokens: 700, isLoaded: true },
            { name: 'y', serverName: 'Notion', tokens: 9000, isLoaded: false },
          ],
          memoryFiles: [],
        } as never,
      },
    },
  }))

  const out = await $.command.run({ command: 'ctx', args: '' } as never)
  const text = (out as { text: string }).text

  expect(text).toMatch(/Messages +90k +90%[\s\S]*Skills +10k +10%/)
  expect(text).not.toContain('Free space')
  expect(text).toMatch(/video +7k +2 skills/)
  expect(text).toMatch(/Gmail +700 +1 of 1 loaded/)
  expect(text).toMatch(/Notion +0 +0 of 1 loaded/)
})

test('the context summary holds the second row until there is a turn estimate', async ($, on) => {
  let tokens = 100_000
  const category = (id: string, size: number) => ({ id, name: id, tokens: size, kind: 'used' })
  on('session.cwd', () => ({ value: '/home/u/p' }))
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      rateLimits: [],
      context: {
        window: 1_000_000,
        tokens,
        breakdown: {
          isAutoCompactEnabled: true,
          autoCompactThreshold: 367_000,
          categories: [
            category('messages', 62_000),
            category('system_prompt', 3000),
            category('system_tools', 25_000),
            category('skills', 9000),
            category('mcp_tools', 3000),
            category('mcp_instructions', 1000),
          ],
        } as never,
      },
    },
  }))
  on('env.get', () => ({ value: undefined }))
  on('clock.now', () => ({ value: 0 }))
  on('clock.every', () => ({ value: undefined }))
  on('ui.status', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.complete', () => ({ text: '' }))
  const summary = 'msgs 62k · system 28k · skills 9k · MCP 4k'
  const shown = async () => {
    const ui = await $.ui.mount(BAND)
    const text = (await ui.find({ type: 'Box' }))?.text ?? ''
    await ui.unmount()
    return text
  }

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(await shown()).toContain(summary)

  for (const size of [100_000, 120_000, 140_000]) {
    tokens = size
    await $.turn.complete({ turnId: 't', reason: 'answer', answer: '' } as never)
  }
  const later = await shown()
  expect(later).not.toContain(summary)
  expect(later).toContain('turns to compact')
})
