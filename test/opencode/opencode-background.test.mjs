import test from 'node:test'
import assert from 'node:assert/strict'
import {
  backgroundCompletionHint,
  backgroundJobIdOf,
  backgroundRunningHint,
  runningBackgroundJobsFromMessage,
} from '../../src/opencode/background.js'
import { translateOpenCodeMessages } from '../../src/opencode/native-materialize.js'

const jobId = 'sh_28e7c71a4001zntpfbLLD3pw90'
const runningMessage = {
  id: 'bg-step', type: 'assistant', finish: 'tool-calls', content: [{
    type: 'tool', id: 'call_bg', name: 'shell', state: {
      status: 'completed', input: { background: true, command: 'python produce.py' },
      content: [{ type: 'text', text: `Command moved to the background (shell ID: ${jobId}).\nPID: 66436` }],
      metadata: { status: 'running', shellID: jobId, pid: 66436 },
    },
  }],
}
const finalBeforeJob = { id: 'final-before', type: 'assistant', finish: 'stop', content: [{ type: 'text', text: '已提交后台，出片后验收。' }] }
const synthetic = {
  id: 'bg-result', type: 'synthetic', time: { created: 200 }, description: 'python produce.py',
  metadata: { source: 'shell', shellID: jobId, jobID: jobId, state: 'completed', exit: 0 },
  text: `<background-result kind="shell" id="${jobId}" state="completed">\n(no output, exit code 0)\n</background-result>`,
}
const finalAfterJob = { id: 'final-after', type: 'assistant', finish: 'stop', content: [{ type: 'text', text: '后台任务完成，已验收。' }] }

test('recognizes running background shell job and completion synthetic wake', () => {
  assert.deepEqual(runningBackgroundJobsFromMessage(runningMessage).map((job) => job.id), [jobId])
  const hint = backgroundCompletionHint(synthetic)
  assert.match(hint, /后台任务完成/)
  assert.match(hint, new RegExp(jobId))
  assert.match(hint, /exit 0/)
  assert.equal(backgroundJobIdOf(synthetic), jobId)
  assert.match(backgroundRunningHint([jobId]), /后台任务运行中/)
  assert.equal(backgroundCompletionHint({ type: 'synthetic', text: 'Code Mode catalog updated' }), '')
})

test('translation shows running hint at first idle and completion hint before auto-continuation', () => {
  const events = translateOpenCodeMessages([
    { type: 'user', text: '生成片子' }, runningMessage, finalBeforeJob, { type: 'idle', outcome: 'succeeded' },
    synthetic, finalAfterJob, { type: 'idle', outcome: 'succeeded' },
  ])
  const assistantTexts = events.filter(([type]) => type === 'assistant/message').map(([, data]) => data.message.content.map((block) => block.text || '').join(''))
  assert.ok(assistantTexts.includes('已提交后台，出片后验收。'))
  assert.ok(assistantTexts.some((text) => /后台任务运行中/.test(text) && text.includes(jobId)))
  assert.ok(assistantTexts.some((text) => /后台任务完成/.test(text) && text.includes(jobId)))
  assert.ok(assistantTexts.includes('后台任务完成，已验收。'))
  assert.equal(events.filter(([type]) => type === 'turn/start').length, 1)
  assert.equal(events.filter(([type]) => type === 'system/message').length, 1)
  assert.ok(events.at(-1)[0] === 'turn/end')
})

test('non-zero background exit is visible and normal synthetic metadata remains ignored', () => {
  const failed = { ...synthetic, metadata: { ...synthetic.metadata, exit: 7 } }
  assert.match(backgroundCompletionHint(failed), /exit 7/)
  const events = translateOpenCodeMessages([{ type: 'user', text: 'u' }, failed, { type: 'synthetic', text: 'ordinary metadata' }, { type: 'idle' }])
  const texts = events.filter(([type]) => type === 'assistant/message').map(([, data]) => data.message.content[0].text)
  assert.equal(texts.filter((text) => /exit 7/.test(text)).length, 1)
  assert.equal(texts.filter((text) => /ordinary metadata/.test(text)).length, 0)
})

const subagentId = 'ses_d6be74417ffeYuJiUQGFm6pkTM'
const secondSubagentId = 'ses_d6be74427ffe2KY1Zjlrb9xXwg'
const runningSubagent = {
  id: 'subagent-step', type: 'assistant', finish: 'tool-calls', content: [{
    type: 'tool', id: 'call_sub', name: 'subagent', state: {
      status: 'completed', input: { agent: 'general', description: 'E33 分镜脚本撰写', prompt: '写 E33 的分镜表与脚本' },
      metadata: { sessionID: subagentId, status: 'running', truncated: false },
      content: [{ type: 'text', text: '<subagent id="' + subagentId + '" />' }],
      time: { created: 1, ran: 2, completed: 3 },
    },
  }],
}
const secondRunningSubagent = {
  ...runningSubagent, id: 'subagent-step-2', content: [{
    ...runningSubagent.content[0], id: 'call_sub_2', state: {
      ...runningSubagent.content[0].state, input: { agent: 'general', description: 'E31 分镜脚本撰写', prompt: '写 E31 的分镜表与脚本' },
      metadata: { sessionID: secondSubagentId, status: 'running', truncated: false },
    },
  }],
}
const subagentSynthetic = {
  id: 'sub-bg-result', type: 'synthetic', time: { created: 300 }, description: 'E33 分镜脚本撰写',
  metadata: { source: 'subagent', childID: subagentId, agent: 'General', state: 'completed' },
  text: `<background-result kind="subagent" sessionID="${subagentId}" state="completed" description="E33 分镜脚本撰写">\n完成。\n</background-result>`,
}

test('recognizes running background subagents and does not misreport their completion as a shell job', () => {
  const jobs = runningBackgroundJobsFromMessage(runningSubagent)
  assert.deepEqual(jobs, [{ id: subagentId, kind: 'subagent', agent: 'general', description: 'E33 分镜脚本撰写' }])
  const runningHint = backgroundRunningHint(jobs)
  assert.match(runningHint, /后台子 agent 运行中/)
  assert.match(runningHint, /E33 分镜脚本撰写/)
  assert.ok(runningHint.includes(subagentId))
  assert.doesNotMatch(runningHint, /后台任务运行中/)

  const completion = backgroundCompletionHint(subagentSynthetic)
  assert.match(completion, /后台子 agent 完成/)
  assert.match(completion, /General/)
  assert.match(completion, /E33 分镜脚本撰写/)
  assert.ok(completion.includes(subagentId))
  assert.doesNotMatch(completion, /后台任务完成/)
  assert.equal(backgroundJobIdOf(subagentSynthetic), subagentId)
  assert.equal(backgroundCompletionHint({ ...subagentSynthetic, metadata: { ...subagentSynthetic.metadata, state: 'error' } }).includes('状态更新'), true)
})

test('multiple background subagents are shown while running and completion wakes only the finished child', () => {
  const jobs = [...runningBackgroundJobsFromMessage(runningSubagent), ...runningBackgroundJobsFromMessage(secondRunningSubagent)]
  const hint = backgroundRunningHint(jobs)
  assert.match(hint, /E33 分镜脚本撰写/)
  assert.match(hint, /E31 分镜脚本撰写/)
  assert.ok(hint.includes(subagentId) && hint.includes(secondSubagentId))
  const events = translateOpenCodeMessages([
    { type: 'user', text: '同时写两集' }, runningSubagent, secondRunningSubagent, finalBeforeJob, { type: 'idle', outcome: 'succeeded' },
    subagentSynthetic, finalAfterJob, { type: 'idle', outcome: 'succeeded' },
  ])
  const assistantTexts = events.filter(([type]) => type === 'assistant/message').map(([, data]) => data.message.content.map((block) => block.text || '').join(''))
  assert.ok(assistantTexts.some((text) => /后台子 agent 运行中/.test(text) && text.includes('E33 分镜脚本撰写') && text.includes('E31 分镜脚本撰写')))
  assert.ok(assistantTexts.some((text) => /后台子 agent 完成/.test(text) && text.includes(subagentId)))
  assert.ok(!assistantTexts.some((text) => /🔔 后台任务完成/.test(text)))
})
