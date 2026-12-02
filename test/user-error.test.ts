import { test } from 'node:test'
import assert from 'node:assert/strict'
import { userError } from '../src/renderer/user-error.ts'

test('provider failures show actionable Chinese without response bodies, keys, stack frames or raw codes', () => {
  const auth = 'Internal error: turn failed: 401: {"message":"Authentication Fails, Your api key: sk-test-sensitive is invalid"}'
  assert.match(userError(auth), /凭据无效/)
  assert.match(userError('Internal error: turn failed: Connection error.'), /连不上模型/)
  assert.match(userError('429 rate_limit'), /请求太多/)
  assert.match(userError('404 model not found'), /模型暂时不可用/)
  assert.equal(userError('助手意外退出，3 秒后自动重新连接…'), '助手意外退出，3 秒后自动重新连接…')
  assert.match(userError('助手连续意外退出，已停止重试：Internal error: private details'), /已停止重试。请检查模型/)
  for (const raw of [auth, 'ECONNREFUSED 127.0.0.1:9', 'Error: mystery\n    at internal (secret.json:1:2)', '服务器错误 sk-test-sensitive']) {
    assert.doesNotMatch(userError(raw), /sk-test|401|127\.0|Error:|secret\.json/)
  }

  const localLimit = 'Internal error: turn failed: [VIVA_REQUEST_BODY_TOO_LARGE limitMb=4] Request body (4500000 bytes) exceeds provider limit of 4 MB (4000000 bytes).'
  assert.match(userError(localLimit), /4 MB 上限.*设置/s)
  assert.doesNotMatch(userError(localLimit), /4500000|VIVA_REQUEST_BODY_TOO_LARGE/)

  const custom413 = 'Internal error: turn failed: [VIVA_CUSTOM_HTTP_413 limitMb=6] custom-gw API error (413): 413 status code (no body)'
  assert.match(userError(custom413), /6 MB.*设置/s, 'custom provider 413 offers lowering maxRequestMb in Settings')
  assert.doesNotMatch(userError(custom413), /VIVA_CUSTOM_HTTP_413|status code/)

  const official413 = 'Internal error: turn failed: 413 Request Entity Too Large: gateway secret detail'
  assert.match(userError(official413), /超过服务允许的体积上限/)
  assert.doesNotMatch(userError(official413), /设置/, 'untagged/official 413 must not point to custom provider Settings')
  assert.match(userError('turn failed: custom-1 API error (413): 413 status code (no body)'), /体积上限/)
  assert.doesNotMatch(userError('turn failed: 400 Bad Request: field count=413 is out of range'), /体积上限/, '400 errors mentioning 413 must not masquerade as HTTP 413')
  assert.doesNotMatch(userError('turn failed: custom-1 API error (400): field count=413 payload too large'), /体积上限/, 'parenthesized (400) mentioning 413 must not masquerade as HTTP 413')
})
