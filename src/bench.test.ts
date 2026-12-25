import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runBench } from './bench.ts'

describe('praxis benchmark (synthetic)', () => {
  test('capability accumulation + bounded cost + negatives delta + under 60s', async () => {
    const start = Date.now()
    const off = await runBench('off')
    const on = await runBench('on')

    // capability reuse: repeated head tasks are solved by retrieving an existing skill
    assert.ok(off.reuseRateHead > 0.4, `reuseRateHead=${off.reuseRateHead}`)
    // sublinear library growth in the dedup-friendly head (5 skills << 20 tasks)
    assert.ok(off.libraryAfterHead < off.headTasks, `library=${off.libraryAfterHead} tasks=${off.headTasks}`)
    // context cost stays within the token budget regardless of growth
    assert.ok(off.maxTokensPerTask <= 800, `maxTokens=${off.maxTokensPerTask}`)
    // negatives ON warns before a repeat; OFF does not
    assert.ok(on.repeatFailures < off.repeatFailures, `on=${on.repeatFailures} off=${off.repeatFailures}`)
    assert.ok(Date.now() - start < 60_000, 'bench exceeded the 60s CI budget')
  })

  test('library cannot collapse to 1-2 skills: head learns 5 patterns, tail grows linearly', async () => {
    const off = await runBench('off')
    // 5 base patterns, none of which solve each other
    assert.equal(off.libraryAfterHead, 5, `libraryAfterHead=${off.libraryAfterHead} (collapsed reuse would leave 1)`)
    // 20 unique tail tasks must each be learned; a false-reuse collapse would stall near 2
    assert.equal(off.totalAfterTail, 25, `totalAfterTail=${off.totalAfterTail}`)
    assert.ok(off.reuseRateHead >= 0.8, `reuseRateHead=${off.reuseRateHead}`)
    // first occurrence of each head pattern is a learn, not a reuse
    const firstPass = off.steps.filter((s) => s.phase === 'head' && s.task <= 5)
    assert.equal(firstPass.length, 5)
    assert.ok(firstPass.every((s) => s.reused === false), 'first pass over unseen patterns must learn')
    // later head passes should reuse the matching skill
    const laterHead = off.steps.filter((s) => s.phase === 'head' && s.task > 5)
    assert.ok(laterHead.filter((s) => s.reused).length >= 12, `later head reuses=${laterHead.filter((s) => s.reused).length}`)
  })

  test('benchmark README labels itself SYNTHETIC near the top', () => {
    const txt = readFileSync(new URL('../bench/README.md', import.meta.url), 'utf8')
    assert.match(txt.slice(0, 400), /SYNTHETIC/)
  })
})
