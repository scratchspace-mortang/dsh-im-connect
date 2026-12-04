import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createSlackChannel } from '../lib/channels/slack.js'
import { ChoiceStore } from '../lib/engine/choices.js'

function fixture(options = {}) {
  const calls = []
  const messages = []
  let socket
  let postError
  let updateError
  const channel = createSlackChannel({
    token: 'xoxb-fixture', appToken: 'xapp-fixture', ...options,
    createWebSocket() {
      const listeners = new Map()
      socket = {
        addEventListener: (type, callback) => listeners.set(type, callback),
        send() {},
        close: () => listeners.get('close')?.({}),
        emit: (body) => listeners.get('message')?.({ data: JSON.stringify(body) }),
      }
      queueMicrotask(() => socket.emit({ type: 'hello' }))
      return socket
    },
    async fetchImpl(url, init) {
      const method = new URL(url).pathname.split('/').at(-1)
      const body = JSON.parse(init.body)
      calls.push({ method, body })
      if (method === 'auth.test') return Response.json({ ok: true, user_id: options.botUserId ?? 'U0BOT' })
      if (method === 'apps.connections.open') return Response.json({ ok: true, url: 'wss://wss-primary.slack.com/link' })
      if (method === 'chat.update' && updateError) throw updateError
      if (method === 'chat.postMessage' && postError) return postError()
      return Response.json({ ok: true, ts: `1700000000.${100000 + calls.length}` })
    },
  }, () => {})
  channel.setMessageHandler((message) => messages.push(message))
  return {
    channel, calls, messages,
    emit: (body) => socket.emit(body),
    postError: (next) => { postError = next },
    updateError: (next) => { updateError = next },
  }
}

const turn = () => new Promise((resolve) => setImmediate(resolve))
const message = { chatId: 'D01ABC', userId: 'U1', kind: 'dm', text: '' }

test('长卡片保留完整正文，关闭状态不被长正文挤掉', async (t) => {
  const f = fixture()
  t.after(() => f.channel.stop())
  const body = 'a'.repeat(2900) + '重要操作说明'
  await new ChoiceStore().show(f.channel, message, body, [{ label: '批准', value: 'yes' }])
  const card = f.calls.at(-1).body
  assert.ok(card.blocks.filter((block) => block.type === 'section').some((block) => block.text.text.includes('重要操作说明')))
  assert.ok(card.blocks.filter((block) => block.type === 'section').every((block) => [...block.text.text].length <= 3000))
  const receipt = await f.channel.sendChoices(message, body, [{ label: '批准', token: 'token' }])
  await receipt.close('已选择：批准')
  const closed = f.calls.at(-1).body.blocks.map((block) => block.text.text).join('\n')
  assert.ok(closed.includes('重要操作说明'))
  assert.ok(closed.includes('已选择：批准'))
})

test('流式更新结果未知时不补发新正文，交给网关记录交付未知', async (t) => {
  const f = fixture()
  t.after(() => f.channel.stop())
  const stream = await f.channel.beginReply('D01ABC')
  f.updateError(new TypeError('网络响应丢失'))
  await assert.rejects(() => stream.finish('完整正文'), /网络响应丢失/)
  assert.equal(f.calls.filter((call) => call.method === 'chat.postMessage').length, 1)
})

test('明确拒绝流式更新时允许补发正文', async (t) => {
  const f = fixture()
  t.after(() => f.channel.stop())
  const stream = await f.channel.beginReply('D01ABC')
  f.updateError(Object.assign(new Error('消息不可编辑'), { rejected: true }))
  await stream.finish('完整正文')
  assert.equal(f.calls.at(-1).body.text, '完整正文')
})

test('非 JSON、缺少成功标志及服务器错误保留卡片交付未知状态', async (t) => {
  const f = fixture()
  t.after(() => f.channel.stop())
  for (const response of [
    () => new Response('<html>代理页面</html>', { status: 200 }),
    () => Response.json({}),
    () => Response.json({ ok: false, error: 'internal_error' }, { status: 500 }),
    () => new Response('timeout', { status: 408 }),
  ]) {
    f.postError(response)
    await assert.rejects(() => f.channel.sendChoices(message, '正文', [{ label: '批准', token: 'token' }]), (error) => error.reason === 'delivery-unknown')
  }
  f.postError(() => Response.json({ ok: false, error: 'invalid_blocks' }))
  await assert.rejects(() => f.channel.sendChoices(message, '正文', [{ label: '批准', token: 'token' }]), (error) => error.reason === 'rejected')
})

test('重复斜杠事件在创建线程根之前去重', async (t) => {
  const f = fixture()
  t.after(() => f.channel.stop())
  await f.channel.start()
  const payload = { channel_id: 'C01ABC', user_id: 'U1', command: '/status', trigger_id: 'same-trigger' }
  f.emit({ type: 'slash_commands', envelope_id: 'first', payload })
  f.emit({ type: 'slash_commands', envelope_id: 'retry', payload })
  await turn()
  assert.equal(f.calls.filter((call) => call.method === 'chat.postMessage').length, 1)
  assert.equal(f.messages.length, 1)
})

test('重新创建账号适配器后恢复已参与线程，陌生线程仍被忽略', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'slack-threads-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const first = fixture({ stateDir })
  t.after(() => first.channel.stop())
  await first.channel.start()
  first.emit({ type: 'events_api', envelope_id: 'mention', payload: { event: {
    type: 'app_mention', channel: 'C01ABC', user: 'U1', text: '<@U0BOT> 你好', ts: '1700000001.000001',
  } } })
  await turn()
  assert.equal(first.messages.length, 1)
  await first.channel.stop()
  const second = fixture({ stateDir })
  t.after(() => second.channel.stop())
  await second.channel.start()
  for (const [thread, ts] of [['1700000001.000001', '1700000002.000001'], ['1700000009.000001', '1700000003.000001']]) {
    second.emit({ type: 'events_api', envelope_id: ts, payload: { event: {
      type: 'message', channel: 'C01ABC', channel_type: 'channel', user: 'U1', text: '追问', thread_ts: thread, ts,
    } } })
  }
  await turn()
  assert.equal(second.messages.length, 1)
  assert.equal(second.messages[0].chatId, 'C01ABC~1700000001.000001')
})

test('SVG 品牌资源固定 LF，Windows 检出不改变哈希', () => {
  const attributes = readFileSync(new URL('../.gitattributes', import.meta.url), 'utf8')
  assert.match(attributes, /^\*\.svg text eol=lf$/m)
})

test('账号凭据变更或线程状态损坏时，不恢复其他机器人的免提及线程', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'slack-thread-validation-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  for (const state of [
    { botUserId: 'U_OTHER', threads: ['C01ABC~1700000001.000001'] },
    { botUserId: 'U0BOT', threads: ['C01ABC', 'C01ABC~bad-ts', null] },
    { botUserId: 'U0BOT', threads: 'C01ABC~1700000001.000001' },
  ]) {
    writeFileSync(join(stateDir, 'slack-threads.json'), JSON.stringify(state), 'utf8')
    const f = fixture({ stateDir })
    t.after(() => f.channel.stop())
    await f.channel.start()
    f.emit({ type: 'events_api', payload: { event: {
      type: 'message', channel: 'C01ABC', channel_type: 'channel', user: 'U1',
      text: '陌生线程追问', thread_ts: '1700000001.000001', ts: '1700000002.000001',
    } } })
    await turn()
    assert.equal(f.messages.length, 0)
    await f.channel.stop()
  }
})

test('同一适配器重新启动时也保留已参与的线程', async (t) => {
  const f = fixture()
  t.after(() => f.channel.stop())
  await f.channel.start()
  f.emit({ type: 'events_api', payload: { event: {
    type: 'app_mention', channel: 'C01ABC', user: 'U1', text: '<@U0BOT> 你好', ts: '1700000001.000001',
  } } })
  await turn()
  await f.channel.stop()
  await f.channel.start()
  f.emit({ type: 'events_api', payload: { event: {
    type: 'message', channel: 'C01ABC', channel_type: 'channel', user: 'U1', text: '追问',
    thread_ts: '1700000001.000001', ts: '1700000002.000001',
  } } })
  await turn()
  assert.equal(f.messages.length, 2)
})

// hmkhang24-dot 的 Slack 用户 ID 与 DSH 机器人的用户 ID 取自用户提供的线上身份；bot_id 是测试夹具值。
const DOT_USER = 'U0CPA7UGWMR'
const DSH_USER = 'U0CPAE641H9'
const DOT_BOT = { user: DOT_USER, bot_id: 'B0DOT', username: 'hmkhang24-dot' }

const botMention = (overrides = {}) => ({
  type: 'events_api',
  envelope_id: 'bot-mention',
  payload: {
    event: {
      type: 'message', subtype: 'bot_message', channel: 'C01ABC', channel_type: 'channel',
      ...DOT_BOT, text: `<@${DSH_USER}> 接力给 DSH`, ts: '1700000001.000001', ...overrides,
    },
  },
})

test('其他机器人被 @ 时进入会话，投递正文带上对方 bot_id 和用户 ID', async (t) => {
  const f = fixture({ botUserId: DSH_USER })
  t.after(() => f.channel.stop())
  await f.channel.start()
  f.emit(botMention())
  await turn()
  assert.equal(f.messages.length, 1)
  const delivered = f.messages[0]
  assert.equal(delivered.chatId, 'C01ABC~1700000001.000001')
  assert.equal(delivered.userId, DOT_USER)
  assert.equal(delivered.text, `hmkhang24-dot (Slack bot, bot_id B0DOT, user_id ${DOT_USER}): <@${DSH_USER}> 接力给 DSH`)
})

test('本机器人自己的消息和其他机器人未 @ 的接话都不进入会话', async (t) => {
  const f = fixture({ botUserId: DSH_USER })
  t.after(() => f.channel.stop())
  await f.channel.start()
  f.emit(botMention({ user: DSH_USER, bot_id: 'B0DSH', username: 'dsh-im', text: `<@${DSH_USER}> 自己`, ts: '1700000002.000001' }))
  f.emit(botMention({ text: '没有 @ 的接话', ts: '1700000003.000001' }))
  await turn()
  assert.equal(f.messages.length, 0)
})

test('人类消息带发送者身份，被 @ 的目标保留在正文里', async (t) => {
  const f = fixture({ botUserId: DSH_USER })
  t.after(() => f.channel.stop())
  await f.channel.start()
  f.emit({ type: 'events_api', envelope_id: 'human', payload: { event: {
    type: 'app_mention', channel: 'C01ABC', user: 'U1', text: `<@${DSH_USER}> 请 <@${DOT_USER}> 复核`, ts: '1700000004.000001',
  } } })
  await turn()
  assert.equal(f.messages.length, 1)
  assert.equal(f.messages[0].text, `U1 (Slack human): <@${DSH_USER}> 请 <@${DOT_USER}> 复核`)
  assert.equal(f.messages[0].username, undefined)
})

// Dot 实际发出的正文，按事件原文：对 DSH 的提及是两处原始 token，字面尖括号以 &lt;/&gt; 转义。
const DOT_MESSAGE = [
  "My Slack user ID is U0CPA7UGWMR. DSH's is U0CPAE641H9. I mention DSH by sending the raw Slack text <@U0CPAE641H9> outside any code formatting, like this: <@U0CPAE641H9>.",
  '',
  "For DSH: send <@U0CPA7UGWMR> the same way. Don't send my B... bot ID, plain @hmkhang24-dot, or escape the angle brackets as &lt; and &gt;. I've seen one of your mentions render as a real Slack tag. What we haven't verified is whether that tag automatically wakes me; that's a separate check.",
].join('\n')

test('Dot 的原文投递后两个提及都不为空，发送者身份可辨', async (t) => {
  const f = fixture({ botUserId: DSH_USER })
  t.after(() => f.channel.stop())
  await f.channel.start()
  f.emit({ type: 'events_api', envelope_id: 'dot-text', payload: { event: {
    type: 'message', subtype: 'bot_message', channel: 'C01ABC', channel_type: 'channel',
    ...DOT_BOT, text: DOT_MESSAGE, ts: '1700000005.000001',
  } } })
  await turn()
  assert.equal(f.messages.length, 1)
  const text = f.messages[0].text
  const body = DOT_MESSAGE.replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  assert.equal(text, 'hmkhang24-dot (Slack bot, bot_id B0DOT, user_id ' + DOT_USER + '): ' + body)
  assert.equal(text.match(/<@U0CPA7UGWMR>/g)?.length, 1)
  assert.equal(text.match(/<@U0CPAE641H9>/g)?.length, 2)
})

test('频道里的 !命令 仍按命令原文投递，不带发送者前缀', async (t) => {
  const f = fixture({ botUserId: DSH_USER })
  t.after(() => f.channel.stop())
  await f.channel.start()
  f.emit({ type: 'events_api', envelope_id: 'command', payload: { event: {
    type: 'app_mention', channel: 'C01ABC', user: 'U1', text: `<@${DSH_USER}> !help`, ts: '1700000006.000001',
  } } })
  await turn()
  assert.equal(f.messages.length, 1)
  assert.equal(f.messages[0].text, '/help')
})

test('私聊里的 /命令 按命令原文投递，不带发送者前缀', async (t) => {
  const f = fixture({ botUserId: DSH_USER })
  t.after(() => f.channel.stop())
  await f.channel.start()
  f.emit({ type: 'events_api', envelope_id: 'dm-command', payload: { event: {
    type: 'message', channel: 'D01ABC', channel_type: 'im', user: 'U1', text: '/help', ts: '1700000007.000001',
  } } })
  await turn()
  assert.equal(f.messages.length, 1)
  assert.equal(f.messages[0].text, '/help')
})

test('已知机器人用户名在出站正文里渲染成真实提及', async (t) => {
  const f = fixture({ botUserId: DSH_USER })
  t.after(() => f.channel.stop())
  await f.channel.start()
  f.emit(botMention())
  await turn()
  await f.channel.send('C01ABC~1700000001.000001', '请 @hmkhang24-dot 复核，邮箱 ops@example.com 不变')
  const posted = f.calls.filter((call) => call.method === 'chat.postMessage').at(-1)
  assert.equal(posted.body.text, `请 <@${DOT_USER}> 复核，邮箱 ops@example.com 不变`)
})

test('机器人用户名映射在适配器重启后仍然可用于出站提及', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'slack-mentions-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const first = fixture({ stateDir, botUserId: DSH_USER })
  t.after(() => first.channel.stop())
  await first.channel.start()
  first.emit(botMention())
  await turn()
  assert.equal(first.messages.length, 1)
  await first.channel.stop()
  const second = fixture({ stateDir, botUserId: DSH_USER })
  t.after(() => second.channel.stop())
  await second.channel.start()
  await second.channel.send('C01ABC~1700000001.000001', '请 @hmkhang24-dot 复核')
  const posted = second.calls.filter((call) => call.method === 'chat.postMessage').at(-1)
  assert.equal(posted.body.text, `请 <@${DOT_USER}> 复核`)
})

test('目录满 512 个后，同名不同 ID 的后到用户不覆盖已学习的映射', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'slack-mentions-full-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const users = Array.from({ length: 512 }, (_, i) => [`user${i}`, `U${i}`])
  writeFileSync(join(stateDir, 'slack-threads.json'), JSON.stringify({ botUserId: DSH_USER, threads: [], users }), 'utf8')
  const f = fixture({ stateDir, botUserId: DSH_USER })
  t.after(() => f.channel.stop())
  await f.channel.start()
  // 大小写不同的同名用户带着另一个 ID 到达；旧实现会把 user511 改写成 UOTHER。
  f.emit({ type: 'events_api', envelope_id: 'dup-name', payload: { event: {
    type: 'message', subtype: 'bot_message', channel: 'C01ABC', channel_type: 'channel',
    user: 'UOTHER', bot_id: 'BOTHER', username: 'USER511', text: `<@${DSH_USER}> ping`, ts: '1700000900.000001',
  } } })
  await turn()
  assert.equal(f.messages.length, 1)
  await f.channel.send('C01ABC', '请 @user511 复核')
  const posted = f.calls.filter((call) => call.method === 'chat.postMessage').at(-1)
  assert.equal(posted.body.text, '请 <@U511> 复核')
})
