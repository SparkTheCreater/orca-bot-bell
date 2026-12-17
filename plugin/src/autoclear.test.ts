// 0.5.0: 상한 300(넘치면 오래된 메시지부터, 질문은 지우지 않음)과 '읽으면 자동 지우기'(설정으로 끔).
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import * as main from './worker'
import { add, MAX_NOTICES, sanitize, trim, type Notice } from './model'
import type { BotChat, BotInfo, BotReader, ChatPane } from './bots'
import { startBridge } from './bridge'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.ORCA_INBOX_BRIDGE = 'off'
process.env.ORCA_INBOX_CLI = 'off'

const n = (id: string, kind: Notice['kind'], at: number): Notice => ({
  id, kind, title: '', body: '', bot: '봇', botId: 'b', avatar: '', chatId: null, workspaceId: null, itemNumber: null, at, unread: true
})

test('상한은 300개, 넘치면 가장 오래된 메시지부터 지우고 질문은 아무리 오래돼도 남긴다', () => {
  assert.equal(MAX_NOTICES, 300)
  let items: Notice[] = [n('q-old', 'question', 0)]
  for (let i = 1; i <= MAX_NOTICES + 10; i++) items = add(items, n(`m${i}`, 'message', i))
  assert.equal(items.length, MAX_NOTICES)
  assert.ok(items.some((x) => x.id === 'q-old'))
  assert.equal(items.some((x) => x.id === 'm1'), false)
  assert.ok(items.some((x) => x.id === `m${MAX_NOTICES + 10}`))
  // 질문만으로 넘쳐도 하나도 지우지 않는다
  const qs = Array.from({ length: 5 }, (_, i) => n(`q${i}`, 'question', i))
  assert.equal(trim(qs, 3).length, 5)
  assert.deepEqual(trim([...qs, n('m', 'message', 99)], 5).map((x) => x.id).includes('m'), false)
  // 저장소에서 읽을 때도 같다
  const stored = [n('q-old', 'question', 0), ...Array.from({ length: MAX_NOTICES + 5 }, (_, i) => n(`s${i}`, 'message', i + 1))]
  const read = sanitize(stored)
  assert.equal(read.length, MAX_NOTICES)
  assert.ok(read.some((x) => x.id === 'q-old'))
})

type World = { bots: BotInfo[]; chats: Map<string, BotChat[]>; panes: Map<string, ChatPane>; remote: Map<string, Map<string, ChatPane>> }

async function start(world: World, storage?: Record<string, unknown>) {
  const reader: BotReader = {
    bots: async () => world.bots,
    localBots: () => world.bots.filter((b) => !b.server),
    needsYou: async () => [],
    chats: async (bot) => world.chats.get(bot.id) ?? [],
    chatPanes: async (server) => (server ? (world.remote.has(server) ? { panes: world.remote.get(server)!, homes: [] } : null) : { panes: world.panes, homes: [] }),
    looks: async () => null
  }
  const host = mockHost({ storage: storage as never, results: { 'workspace.list': { workspaces: [], truncated: false } } })
  let inbox: main.Inbox | undefined
  const worker = await mountWorker(
    { default: async (o: OrcaWorkerApi) => void (inbox = await main.activateWith(o, reader, { remoteWaitMs: 200 })), deactivate: main.deactivate } as never,
    { host }
  )
  return { worker, inbox: inbox! }
}

const local: BotInfo = { id: 'b1', name: 'Mail Bot', agent: 'claude', avatar: '', avatarColor: null, dir: '', server: null, hostId: 'local' }
const remote: BotInfo = { id: 'r1', name: 'Remote Bot', agent: 'claude', avatar: '', avatarColor: null, dir: '', server: 'other-pc', hostId: 'runtime:x' }
const chat = (id: string, at: number): BotChat => ({ id, title: 'Home', lastActivityAt: at, lastSaid: '보고드립니다', home: true, closed: false })
const pane = (unread: boolean): ChatPane => ({ state: 'done', unread, listed: true })

test('Orca 에서 그 채팅을 읽으면 그 채팅의 메시지 알림이 지워지고 다시 살아나지 않는다', async () => {
  const world: World = { bots: [local], chats: new Map([['b1', [chat('c1', 1000)]]]), panes: new Map([['c1', pane(true)]]), remote: new Map() }
  const { worker, inbox } = await start(world)
  let s = await inbox.sync()
  assert.equal(s.items.length, 1)
  world.panes.set('c1', pane(false))
  s = await inbox.sync()
  assert.equal(s.items.length, 0)
  // 다시 안 읽음이 돼도(같은 말) 지운 기록에 있어 살아나지 않는다
  world.panes.set('c1', pane(true))
  s = await inbox.sync()
  assert.equal(s.items.length, 0)
  await worker.deactivate()
})

test('설정으로 끄면 읽어도 지우지 않는다(설정은 저장된다)', async () => {
  const world: World = { bots: [local], chats: new Map([['b1', [chat('c1', 1000)]]]), panes: new Map([['c1', pane(true)]]), remote: new Map() }
  const { worker, inbox } = await start(world, { 'settings.v1': { autoClearRead: false } })
  assert.equal(inbox.settings.autoClearRead, false)
  await inbox.sync()
  world.panes.set('c1', pane(false))
  let s = await inbox.sync()
  assert.equal(s.items.length, 1)
  await inbox.setSettings({ autoClearRead: true })
  s = await inbox.sync()
  assert.equal(s.items.length, 0)
  await worker.deactivate()
})

test('다른 PC 봇 메시지는 그 PC 에서 읽었으면 지운다(이 PC 에서는 안 읽음이어도). 그 PC 상태를 못 읽으면 그대로 둔다', async () => {
  const world: World = {
    bots: [remote],
    chats: new Map([['r1', [chat('rc', 2000)]]]),
    panes: new Map([['rc', pane(true)]]),
    remote: new Map()
  }
  const { worker, inbox } = await start(world)
  let s = await inbox.sync()
  assert.equal(s.items.length, 1)
  assert.equal(s.items[0].server, 'other-pc')
  // 그 PC 상태를 못 읽음: 그대로
  s = await inbox.sync()
  assert.equal(s.items.length, 1)
  // 그 PC 에서 읽음
  world.remote.set('other-pc', new Map([['rc', pane(false)]]))
  s = await inbox.sync()
  assert.equal(s.items.length, 0)
  await worker.deactivate()
})

test('위젯 연결: /api/settings 로 자동 지우기를 켜고 끄고, state 에 설정이 실린다', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-settings-'))
  process.env.ORCA_INBOX_DIR = dir
  delete process.env.ORCA_INBOX_BRIDGE
  const target = {
    items: [] as Notice[],
    rev: 1,
    settings: { autoClearRead: true },
    open: async () => ({ opened: true }),
    remove: async () => undefined,
    clearMessages: async () => undefined,
    sync: async () => undefined,
    avatarPngFor: () => null,
    async setSettings(p: { autoClearRead?: boolean }) {
      if (typeof p.autoClearRead === 'boolean') this.settings = { autoClearRead: p.autoClearRead }
    }
  }
  const bridge = await startBridge(target, () => undefined, { ports: [0] })
  try {
    const ep = JSON.parse(readFileSync(join(dir, 'endpoint.json'), 'utf8')) as { port: number; token: string }
    const r = await fetch(`http://127.0.0.1:${ep.port}/api/settings`, {
      method: 'POST',
      headers: { 'x-orca-inbox-token': ep.token, 'content-type': 'application/json' },
      body: JSON.stringify({ autoClearRead: false })
    })
    const st = (await r.json()) as { settings: { autoClearRead: boolean } }
    assert.equal(st.settings.autoClearRead, false)
  } finally {
    await bridge?.close()
    process.env.ORCA_INBOX_BRIDGE = 'off'
  }
})

test('봇이 새로 한 말 없이 채팅 시각만 바뀌면(작업자 보고가 Home 에 들어오는 등) 같은 메시지 알림을 또 만들지 않는다', async () => {
  // 실제 기록(2026-12-14): 같은 Home 채팅, 같은 lastSaid, lastActivityAt 만 05:26:04 -> 05:26:32 -> 05:30:05 로 바뀌어 알림 3개
  const world: World = { bots: [remote], chats: new Map([['r1', [chat('rc', 1000)]]]), panes: new Map([['rc', pane(true)]]), remote: new Map() }
  const { worker, inbox } = await start(world, { 'settings.v1': { autoClearRead: false } })
  let s = await inbox.sync()
  assert.equal(s.items.length, 1)
  world.chats.set('r1', [chat('rc', 1028)])
  s = await inbox.sync()
  assert.equal(s.items.length, 1)
  world.chats.set('r1', [chat('rc', 1241)])
  s = await inbox.sync()
  assert.equal(s.items.length, 1)
  // 사용자가 지운 뒤 시각만 또 바뀌어도 살아나지 않는다
  await inbox.remove(s.items[0].id)
  world.chats.set('r1', [chat('rc', 1500)])
  s = await inbox.sync()
  assert.equal(s.items.length, 0)
  // 봇이 새 말을 하면 알린다
  world.chats.set('r1', [{ ...chat('rc', 2000), lastSaid: '다음 보고' }])
  s = await inbox.sync()
  assert.equal(s.items.length, 1)
  assert.ok(s.items[0].body.includes('다음 보고'))
  await worker.deactivate()
})

test('고치기 전 저장분: 같은 채팅에 같은 말 알림이 이미 있으면 시각만 바뀐 것은 새로 만들지 않는다', async () => {
  const old: Notice = { id: 'm:c1:1000', kind: 'message', title: 'Home', body: '보고드립니다', bot: 'Mail Bot', botId: 'b1', avatar: '', chatId: 'c1', workspaceId: null, itemNumber: null, at: 1000, unread: true }
  const world: World = { bots: [local], chats: new Map([['b1', [chat('c1', 1700)]]]), panes: new Map([['c1', pane(true)]]), remote: new Map() }
  const { worker, inbox } = await start(world, { 'items.v2': [old], 'seenMessages.v2': ['m:c1:1000'], 'settings.v1': { autoClearRead: false } })
  const s = await inbox.sync()
  assert.deepEqual(s.items.map((x) => x.id), ['m:c1:1000'])
  await worker.deactivate()
})
