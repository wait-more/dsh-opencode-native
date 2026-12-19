import test from 'node:test'
import assert from 'node:assert/strict'
import { openCodeDisplayTitle, OPEN_CODE_TITLE_PREFIX } from '../../src/opencode/label.js'

test('OpenCode session title stays clean and legacy OC prefixes are removed', () => {
  assert.equal(openCodeDisplayTitle('带爹修行'), '带爹修行')
  assert.equal(openCodeDisplayTitle('OC · 带爹修行'), '带爹修行')
  assert.equal(openCodeDisplayTitle('OC · OC · 带爹修行'), '带爹修行')
  assert.equal(OPEN_CODE_TITLE_PREFIX, 'OC · ')
  assert.equal(openCodeDisplayTitle(''), 'OpenCode 会话')
})
