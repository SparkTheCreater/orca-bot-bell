// 알림함 워커. 봇이 사용자에게 물은 것(질문)과 봇이 보낸 메시지(알림)만 모은다.
// 봇 정보는 Orca CLI 로 읽는다(src/bots.ts). 봇 채팅에서 상태 이벤트가 오면 곧바로, 그 밖에는 45초마다 다시 읽는다.
// 목록은 orca.storage 에 최근 200개까지 남기고, 떠 있는 종 위젯에 127.0.0.1 로 내준다(src/bridge.ts).
// (Orca 사이드바 패널과 상태 표시줄 항목은 결정으로 뺐다. 위젯만 쓴다.)
import type { OrcaWorkerApi, PluginEvents } from 'orca/worker'
import {
  add,
  clip,
  dropAnswered,
  isWorthNotifying,
  clearMessages,
  remove,
  sanitize,
  unreadCount,
  type InboxSettings,
  type InboxState,
  type Notice
} from './model'
import { endpointDir, startBridge, type Bridge } from './bridge'
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import {
  avatarAsset,
  faceImage,
  faceVersion,
  botKey,
  chatIdOfPane,
  cliReader,
  openBotChat,
  takeCliError,
  type BotChat,
  type BotHome,
  type BotInfo,
  type BotReader,
  type ChatPane,
  type NeedsYouItem
} from './bots'

/** 한 번 동기화 때 읽은 봇 정보. */
type BotSnapshot = {
  panes: Map<string, ChatPane> | null
  /** 서버 -> 그 PC 자신이 보는 채팅 상태(그 PC 에서 읽었는지). 못 읽은 서버는 없다. */
  remotePanes: Map<string, Map<string, ChatPane>>
  perBot: { bot: BotInfo; items: NeedsYouItem[] | null; chats: BotChat[] | null; workspaceId: string | null }[]
}

type BotRead = { items: NeedsYouItem[] | null; chats: BotChat[] | null }

type LookInfo = {
  avatar: string
  avatarColor: string | null
  avatarOutfit: string | null
  avatarRevision: number | null
  png: string | null
  /** 올린 사진 내용의 해시('' 면 사진 없음). */
  pngHash: string
}

/**
 * 다른 PC 봇 얼굴을 다시 확인하는 주기. 0.3.1 은 6시간이라 그 사이 새로 만든 봇(얼굴 정보 없음)이나
 * 바꾼 얼굴이 6시간 동안 안 보였다(0.3.4 에서 고침).
 */
export const LOOK_TTL_MS = 10 * 60_000
/** 못 받았을 때 다시 해 보기까지. */
export const LOOK_RETRY_MS = 2 * 60_000
/** 받아 둔 얼굴 목록에 없는 봇이 보이면 바로 다시 받는다. 그 PC 가 정말 그 봇을 안 주는 경우 이 간격보다 자주 묻지 않는다. */
export const LOOK_MISS_MS = 60_000

/**
 * 다른 PC 봇이 올린 사진을 %LOCALAPPDATA%\OrcaInbox\avatars\<봇 id>@<서버>.png 로 둔다. 없으면 null.
 * 내용이 같으면(same=true) 파일을 다시 쓰지 않는다.
 */
function savePng(botId: string, server: string, base64: string | null, same = false): string | null {
  if (!base64) return null
  try {
    const dir = join(endpointDir(), 'avatars')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${botId}@${server}.png`.replace(/[\\/:*?"<>|]/g, '_'))
    if (same && existsSync(file)) return file
    writeFileSync(file, Buffer.from(base64, 'base64'))
    return file
  } catch {
    return null
  }
}

type WorkspaceRow ={ id: string; name: string; path: string; hostId: string | null }

/**
 * 다른 PC 를 거치는 읽기(봇 목록, 다른 PC 봇의 질문·채팅). 동기화는 이만큼만 기다리고,
 * 그보다 늦으면 이 PC 봇 알림부터 내보낸 뒤 늦게 온 결과로 한 번 더 동기화한다.
 */
export const REMOTE_WAIT_MS = 4000

/**
 * 느릴 수 있는 읽기. 같은 열쇠는 한 번에 하나만 돌리고, waitMs 안에 끝나지 않으면 null 을 준다.
 * 늦게 끝난 결과는 남겨 두었다가 다음 get 에 바로 주고, onLate 로 다시 동기화를 부른다.
 */
export class LateReads {
  private inflight = new Map<string, Promise<unknown>>()
  private ready = new Map<string, unknown>()
  constructor(private readonly onLate: () => void) {}

  async get<T>(key: string, run: () => Promise<T>, waitMs: number): Promise<{ value: T } | null> {
    if (this.ready.has(key)) {
      const value = this.ready.get(key) as T
      this.ready.delete(key)
      return { value }
    }
    let p = this.inflight.get(key) as Promise<T> | undefined
    if (!p) {
      const started: Promise<T> = run().finally(() => this.inflight.delete(key))
      this.inflight.set(key, started)
      p = started
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), waitMs)
    })
    const won = await Promise.race([p.then((value) => ({ value }), () => null), deadline])
    clearTimeout(timer)
    if (won) return won
    p.then(
      (value) => {
        this.ready.set(key, value)
        this.onLate()
      },
      () => undefined
    )
    return null
  }
}

const ITEMS_KEY = 'items.v2'
const SEEN_KEY = 'seenMessages.v2'
const SETTINGS_KEY = 'settings.v1'
/**
 * 채팅마다 마지막으로 알린 말(본문 해시)(0.5.2). 메시지 알림 id 에는 채팅 시각이 들어가는데, 봇이 새로 말하지 않아도
 * 시각은 바뀐다(작업자 보고·에스컬레이션이 Home 채팅에 들어와 봇이 깨는 등). 같은 말이면 다시 알리지 않는다.
 */
const SAID_KEY = 'lastSaid.v1'
const MAX_SAID = 1000
/**
 * 다른 PC 봇 목록과 마지막으로 받은 얼굴(0.3.8). 워커가 다시 뜬 뒤(Orca 업데이트 등) 그 PC 가 꺼져 있거나
 * 얼굴 읽기가 실패해도 이미 있는 알림에 얼굴이 남게 한다.
 */
const REMOTE_KEY = 'remote.v1'
const STATUS_ID = 'inbox-unread'
const SYNC_EVERY_MS = 45_000
const MAX_SEEN = 1000
const QUESTION_NEAR_MS = 10 * 60_000

export class Inbox {
  items: Notice[] = []
  /** 한 번 알림으로 만든 메시지 id. 사용자가 지운 뒤 다시 생기지 않게 한다. */
  private seen: string[] = []
  /** 채팅 열쇠(<서버 접두>채팅 id) -> 마지막으로 알린 말의 해시. */
  private said = new Map<string, string>()
  private workspaceRows: WorkspaceRow[] = []
  private workspaceRowsAt = 0
  /** 마지막으로 읽은 다른 PC 봇. 봇 목록을 못 읽을 때(다른 PC 꺼짐 등) 이것으로 둔다. */
  private remoteBots: BotInfo[] = []
  /** 저장소에 마지막으로 남긴 remote.v1(같으면 다시 쓰지 않는다). */
  private remoteSaved = ''
  /** 마지막으로 남긴 CLI 실패(같은 것은 다시 남기지 않는다). */
  private loggedCliError = ''
  private loggedCliAt = 0
  /** 서버 -> 다른 PC 봇 얼굴(봇 id 별). until 이 지나면 다시 받는다. */
  private looks = new Map<string, { until: number; at: number; byId: Map<string, LookInfo>; sig: string }>()
  private lookLoading = new Set<string>()
  private stopped = false
  private late = new LateReads(() => this.scheduleSync(500))
  private queue: Promise<unknown> = Promise.resolve()
  private syncTimer: ReturnType<typeof setTimeout> | null = null
  private syncing: Promise<InboxState> | null = null
  /** 목록이 바뀔 때마다 오른다. 위젯이 바뀐 것을 알아보는 데 쓴다. */
  rev = 0
  /** 목록이 바뀐 뒤 부른다(위젯이 없을 때 상태 표시줄을 고치는 데 쓴다). */
  onChange: (() => void) | null = null

  constructor(
    private readonly orca: OrcaWorkerApi,
    private readonly reader: BotReader = cliReader(),
    /** 다른 PC 읽기를 기다리는 시간. 테스트가 줄인다. */
    private readonly remoteWaitMs = REMOTE_WAIT_MS,
    /** 다른 PC 봇 얼굴 다시 받기 간격. 테스트가 줄인다. */
    private readonly lookTimes = { ttl: LOOK_TTL_MS, retry: LOOK_RETRY_MS, miss: LOOK_MISS_MS }
  ) {}

  /** 사용자 설정. autoClearRead: Orca 에서 그 채팅을 읽으면 그 채팅의 메시지 알림을 지운다(기본 켬, 0.5.0). */
  settings: InboxSettings = { autoClearRead: true }

  async load(): Promise<void> {
    this.items = sanitize(await this.orca.storage.get(ITEMS_KEY))
    const saved = (await this.orca.storage.get(SETTINGS_KEY)) as Partial<InboxSettings> | null | undefined
    if (saved && typeof saved.autoClearRead === 'boolean') this.settings = { ...this.settings, autoClearRead: saved.autoClearRead }
    const seen = await this.orca.storage.get(SEEN_KEY)
    this.seen = Array.isArray(seen) ? seen.filter((x): x is string => typeof x === 'string') : []
    const said = (await this.orca.storage.get(SAID_KEY)) as Record<string, unknown> | null | undefined
    this.said = new Map(said && typeof said === 'object' ? Object.entries(said).filter((e): e is [string, string] => typeof e[1] === 'string') : [])
    this.loadRemote(await this.orca.storage.get(REMOTE_KEY))
    this.rev++
  }

  /** remote.v1 을 읽는다. 받아 둔 얼굴은 곧바로 다시 확인하도록 until 을 0 으로 둔다. */
  private loadRemote(value: unknown): void {
    const v = value as { bots?: unknown; looks?: unknown } | null | undefined
    if (!v || typeof v !== 'object') return
    const str = (x: unknown) => (typeof x === 'string' ? x : null)
    const num = (x: unknown) => (typeof x === 'number' ? x : null)
    if (Array.isArray(v.bots)) {
      this.remoteBots = v.bots
        .filter((b): b is Record<string, unknown> => !!b && typeof b === 'object' && typeof b.id === 'string' && typeof b.name === 'string' && typeof b.server === 'string')
        .map((b) => ({
          id: b.id as string,
          name: b.name as string,
          agent: str(b.agent) ?? '',
          avatar: '',
          avatarColor: null,
          dir: '',
          server: b.server as string,
          hostId: str(b.hostId)
        }))
    }
    if (v.looks && typeof v.looks === 'object') {
      for (const [server, list] of Object.entries(v.looks as Record<string, unknown>)) {
        if (!Array.isArray(list)) continue
        const byId = new Map<string, LookInfo>()
        for (const l of list as Record<string, unknown>[]) {
          if (!l || typeof l.id !== 'string' || typeof l.avatar !== 'string') continue
          const png = str(l.png)
          byId.set(l.id, {
            avatar: l.avatar,
            avatarColor: str(l.avatarColor),
            avatarOutfit: str(l.avatarOutfit),
            avatarRevision: num(l.avatarRevision),
            png: png && existsSync(png) ? png : null,
            pngHash: png && existsSync(png) ? str(l.pngHash) ?? '' : ''
          })
        }
        this.looks.set(server, { until: 0, at: 0, byId, sig: lookSig(byId) })
      }
    }
    this.remoteSaved = JSON.stringify(this.remoteSnapshot())
  }

  private remoteSnapshot() {
    return {
      bots: this.remoteBots.map((b) => ({ id: b.id, name: b.name, agent: b.agent, server: b.server, hostId: b.hostId })),
      looks: Object.fromEntries([...this.looks].map(([server, c]) => [server, [...c.byId].map(([id, l]) => ({ id, ...l, png: l.png }))]))
    }
  }

  /** 다른 PC 봇 목록·얼굴이 바뀌었으면 저장소에 남긴다. */
  private saveRemote(): void {
    const snap = JSON.stringify(this.remoteSnapshot())
    if (snap === this.remoteSaved) return
    this.remoteSaved = snap
    void this.orca.storage.set(REMOTE_KEY, JSON.parse(snap)).catch((e: unknown) => this.orca.log(`다른 PC 봇 정보 저장 실패: ${String(e)}`))
  }

  state(): InboxState {
    return { items: this.items }
  }

  /** 설정을 바꾸고 남긴다. 자동 지우기를 켜면 다음 동기화 때 바로 반영된다. */
  async setSettings(patch: Partial<InboxSettings>): Promise<InboxSettings> {
    if (typeof patch.autoClearRead === 'boolean') this.settings = { ...this.settings, autoClearRead: patch.autoClearRead }
    await this.orca.storage.set(SETTINGS_KEY, this.settings)
    this.rev++
    if (this.settings.autoClearRead) this.scheduleSync(0)
    return this.settings
  }

  /** 목록을 바꾸는 일은 하나씩 차례로 한다. */
  private mutate<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.queue.then(fn, fn)
    this.queue = run.catch(() => undefined)
    return run
  }

  private async commit(next: Notice[]): Promise<InboxState> {
    if (JSON.stringify(next) === JSON.stringify(this.items)) return this.state()
    this.items = next
    this.rev++
    await this.orca.storage.set(ITEMS_KEY, this.items)
    this.onChange?.()
    return this.state()
  }

  /** workspace.list 를 읽어 둔다. 찾는 것이 없으면 1분에 한 번까지 다시 읽는다(다른 PC 가 나중에 붙는 경우). */
  private async loadWorkspaces(force: boolean): Promise<void> {
    if (this.workspaceRowsAt > 0 && (!force || Date.now() - this.workspaceRowsAt < 60_000)) return
    this.workspaceRowsAt = Date.now()
    try {
      const { workspaces } = await this.orca.host.call('workspace.list')
      this.workspaceRows = workspaces.map((w) => ({ id: w.id, name: w.name, path: w.path, hostId: w.hostId }))
    } catch (e) {
      this.orca.log(`workspace.list 실패: ${String(e)}`)
    }
  }

  private findWorkspace(bot: BotInfo, homes: readonly BotHome[]): string | null {
    if (!bot.server) {
      // 이 PC 봇: 같은 경로라도 다른 PC 의 작업공간과 헷갈리지 않게 hostId 가 local(또는 없음)인 것만
      const dir = normalizePath(bot.dir)
      const row = this.workspaceRows.find((w) => (w.hostId === 'local' || w.hostId === null) && normalizePath(w.path) === dir)
      return row?.id ?? null
    }
    const hostId = bot.hostId ?? homes.find((h) => h.bot === bot.name && h.hostId.startsWith('runtime:'))?.hostId
    if (!hostId) return null
    const home = homes.find((h) => h.bot === bot.name && h.hostId === hostId)
    const onHost = this.workspaceRows.filter((w) => w.hostId === hostId)
    const row = home ? onHost.find((w) => normalizePath(w.path) === normalizePath(home.path)) : onHost.find((w) => w.name === bot.name)
    return row?.id ?? null
  }

  /** 봇 홈 -> workspace.open 에 넘길 id. 다른 PC 봇은 그 PC(hostId)의 작업공간에서 찾는다. */
  private async workspaceOf(bot: BotInfo, homes: readonly BotHome[]): Promise<string | null> {
    await this.loadWorkspaces(false)
    const found = this.findWorkspace(bot, homes)
    if (found) return found
    await this.loadWorkspaces(true)
    return this.findWorkspace(bot, homes)
  }

  /** 봇 채팅의 상태가 바뀌면 조금 뒤에 다시 읽는다(연달아 오는 이벤트를 한 번으로). */
  onAgentStatus(p: PluginEvents['agent.status.changed']): void {
    if (chatIdOfPane(p.paneKey) === null) return
    this.scheduleSync(1500)
  }

  scheduleSync(delayMs: number): void {
    // 멈춘 뒤 늦게 온 다른 PC 결과가 다시 깨우지 않게
    if (this.stopped) return
    if (this.syncTimer) clearTimeout(this.syncTimer)
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null
      void this.sync().catch((e) => this.orca.log(`동기화 실패: ${String(e)}`))
    }, delayMs)
  }

  stop(): void {
    this.stopped = true
    if (this.syncTimer) clearTimeout(this.syncTimer)
    this.syncTimer = null
  }

  /**
   * 봇들의 질문과 메시지를 다시 읽어 목록을 맞춘다.
   * CLI 읽기(수 초~수십 초)는 목록 잠금 밖에서 하고, 합치는 일만 잠금 안에서 해서
   * 그동안 오는 읽음·지우기 요청이 기다리지 않게 한다. 이미 읽는 중이면 그 결과를 같이 기다린다.
   */
  sync(): Promise<InboxState> {
    if (this.syncing) return this.syncing
    this.syncing = this.readBots()
      .then((snapshot) => this.mutate(() => this.merge(snapshot)))
      .finally(() => {
        this.syncing = null
      })
    return this.syncing
  }

  /** 한 봇의 질문과 채팅. */
  private async readOne(bot: BotInfo): Promise<BotRead> {
    const [items, chats] = await Promise.all([this.reader.needsYou(bot), this.reader.chats(bot)])
    return { items, chats }
  }

  /**
   * 다른 PC 봇 목록(orca bot list). 늦거나 못 읽으면 지난번 목록으로 둔다.
   * 이 PC 봇은 bot.json 으로 바로 읽으므로 이것을 기다리지 않는다.
   */
  private async readRemoteBots(): Promise<BotInfo[]> {
    const r = await this.late.get('bots', () => this.reader.bots(), this.remoteWaitMs)
    if (r?.value) {
      const fresh = r.value.filter((b) => b.server)
      // 목록에 한 봇도 안 나온 PC(꺼졌거나 닿지 않음)는 지난번 봇을 그대로 둔다. 그래야 이미 있는 알림의 얼굴·이름이 남는다.
      const servers = new Set(fresh.map((b) => b.server))
      this.remoteBots = [...fresh, ...this.remoteBots.filter((b) => !servers.has(b.server))]
      this.saveRemote()
    }
    this.refreshLooks(this.remoteBots)
    return this.remoteBots.map((b) => this.withLook(b))
  }

  /**
   * 다른 PC 봇 얼굴을 서버마다 받아 둔다. 10분마다 다시 확인하고(못 받으면 2분 뒤),
   * 받아 둔 목록에 없는 봇(그 뒤에 새로 만든 봇)이 보이면 1분 간격 안에서 바로 다시 받는다.
   * 얼굴(avatar·색·올린 사진)이 바뀌었으면 rev 를 올려 위젯이 다시 그리고 얼굴을 다시 받게 한다.
   * 동기화를 기다리게 하지 않는다.
   */
  private refreshLooks(bots: readonly BotInfo[]): void {
    const servers = [...new Set(bots.map((b) => b.server).filter((x): x is string => !!x))]
    const now = Date.now()
    for (const server of servers) {
      if (this.lookLoading.has(server)) continue
      const cached = this.looks.get(server)
      const missing = !!cached && bots.some((b) => b.server === server && !cached.byId.has(b.id))
      const due = !cached || now >= cached.until || (missing && now - cached.at >= this.lookTimes.miss)
      if (!due) continue
      this.lookLoading.add(server)
      void this.reader
        .looks(server)
        .then((list) => {
          const at = Date.now()
          if (!list) {
            this.looks.set(server, { until: at + this.lookTimes.retry, at, byId: cached?.byId ?? new Map(), sig: cached?.sig ?? '' })
            return
          }
          const byId = new Map<string, LookInfo>()
          for (const l of list) {
            const pngHash = l.png ? createHash('sha1').update(l.png).digest('hex').slice(0, 16) : ''
            const before = cached?.byId.get(l.id)
            const png = savePng(l.id, server, l.png, !!before?.png && before.pngHash === pngHash)
            byId.set(l.id, {
              avatar: l.avatar,
              avatarColor: l.avatarColor,
              avatarOutfit: l.avatarOutfit ?? null,
              avatarRevision: l.avatarRevision ?? null,
              png,
              pngHash
            })
          }
          const sig = lookSig(byId)
          this.looks.set(server, { until: at + this.lookTimes.ttl, at, byId, sig })
          if (sig !== (cached?.sig ?? '')) this.rev++
          this.saveRemote()
        })
        .catch((e) => this.orca.log(`다른 PC 봇 얼굴 읽기 실패(${server}): ${String(e)}`))
        .finally(() => this.lookLoading.delete(server))
    }
  }

  /**
   * 위젯용: 봇 열쇠 -> 얼굴 버전. 위젯은 이 값이 바뀌면 받아 둔 얼굴 이미지를 버리고 다시 받는다.
   * 이 PC 봇은 bot.json 의 avatar 와 올린 사진의 수정 시각, 다른 PC 봇은 avatar 와 사진 해시.
   */
  faces(): Record<string, string> {
    const out: Record<string, string> = {}
    for (const b of this.reader.localBots()) {
      let photo = ''
      if (b.avatar.startsWith('upload:') && b.dir) {
        try {
          photo = String(statSync(join(b.dir, 'avatar.png')).mtimeMs)
        } catch {
          // 사진 파일이 없으면 빈 값
        }
      }
      out[botKey(b)] = faceVersion(b, photo)
    }
    for (const b of this.remoteBots) {
      const look = b.server ? this.looks.get(b.server)?.byId.get(b.id) : undefined
      out[botKey(b)] = look ? faceVersion(this.withLook(b), look.pngHash) : ''
    }
    return out
  }


  /** 다른 PC 봇에 받아 둔 얼굴을 입힌다. */
  private withLook(bot: BotInfo): BotInfo {
    const look = bot.server ? this.looks.get(bot.server)?.byId.get(bot.id) : undefined
    return look
      ? {
          ...bot,
          avatar: look.avatar,
          avatarColor: look.avatarColor,
          avatarOutfit: look.avatarOutfit,
          avatarRevision: look.avatarRevision,
          avatarPng: look.png
        }
      : bot
  }

  /** 다른 PC 봇 하나. 늦으면 이번에는 '못 읽음'(질문은 그대로 남고 새 메시지는 다음에)으로 둔다. */
  private async readRemote(bot: BotInfo): Promise<BotRead> {
    const r = await this.late.get(`bot:${botKey(bot)}`, () => this.readOne(bot), this.remoteWaitMs)
    return r?.value ?? { items: null, chats: null }
  }

  private async readBots(): Promise<BotSnapshot> {
    const local = this.reader.localBots()
    const [view, localReads, remoteReads] = await Promise.all([
      this.reader.chatPanes(),
      Promise.all(local.map(async (bot) => ({ bot, ...(await this.readOne(bot)) }))),
      this.readRemoteBots().then((remote) => Promise.all(remote.map(async (bot) => ({ bot, ...(await this.readRemote(bot)) }))))
    ])
    const homes = view?.homes ?? []
    const [perBot, remotePanes] = await Promise.all([
      Promise.all([...localReads, ...remoteReads].map(async (r) => ({ ...r, workspaceId: await this.workspaceOf(r.bot, homes) }))),
      this.readRemotePanes(remoteReads.map((r) => r.bot))
    ])
    return { panes: view?.panes ?? null, remotePanes, perBot }
  }

  /**
   * 다른 PC 마다 그 PC 자신이 보는 채팅 상태(orca worktree ps --environment <서버>). 자동 지우기가 꺼져 있으면 읽지 않는다.
   * 늦거나 못 읽은 PC 는 빼 둔다(그 PC 봇 메시지는 이 PC 에서 읽었는지만 본다).
   */
  private async readRemotePanes(bots: readonly BotInfo[]): Promise<Map<string, Map<string, ChatPane>>> {
    const out = new Map<string, Map<string, ChatPane>>()
    if (!this.settings.autoClearRead) return out
    const servers = [...new Set(bots.map((b) => b.server).filter((x): x is string => !!x))]
    await Promise.all(
      servers.map(async (server) => {
        const r = await this.late.get(`ps:${server}`, () => this.reader.chatPanes(server), this.remoteWaitMs)
        if (r?.value) out.set(server, r.value.panes)
      })
    )
    return out
  }

  private async merge({ panes, remotePanes, perBot }: BotSnapshot): Promise<InboxState> {
    {
      let next = [...this.items]
      const listedBots = new Set<string>()
      const openQuestions = new Set<string>()
      const seenBefore = this.seen.length
      let saidChanged = false

      for (const { bot, items, chats, workspaceId } of perBot) {
        const avatar = avatarAsset(bot)
        const key = botKey(bot)
        /** 다른 PC 봇 알림은 id 앞에 서버를 붙여 이 PC 알림과 겹치지 않게 한다. */
        const prefix = bot.server ? `@${bot.server}:` : ''
        const gists: string[] = []
        /** 질문이 걸린 채팅과 그 시각 — 같은 채팅에서 질문 무렵 남긴 말은 메시지로 또 만들지 않는다. */
        const askedAt = new Map<string, number>()

        // 1) 질문: Needs you 인 항목
        if (items) {
          listedBots.add(key)
          for (const item of items) {
            if (item.status !== 'needs_you' || !item.question) continue
            const id = `${prefix}q:${item.uid}:${item.question.eventId}`
            openQuestions.add(id)
            const text = item.question.text || item.question.gist || ''
            gists.push((item.question.gist || text).slice(0, 40))
            if (item.chat?.id) askedAt.set(item.chat.id, Math.max(askedAt.get(item.chat.id) ?? 0, item.lastActivityAt ?? 0))
            next = add(next, {
              id,
              kind: 'question',
              title: item.title,
              body: clip(text),
              bot: bot.name,
              botId: key,
              server: bot.server,
              avatar,
              chatId: item.chat?.id ?? null,
              workspaceId,
              itemNumber: item.number,
              at: item.lastActivityAt ?? Date.now(),
              unread: true
            })
          }
        }

        // 2) 메시지: 봇이 말을 마쳤고(done) 사용자가 아직 그 채팅을 안 본 것
        if (chats && panes) {
          for (const chat of chats) {
            const said = chat.lastSaid
            if (chat.closed || !isWorthNotifying(said)) continue
            const pane = panes.get(chat.id)
            if (!pane || !pane.listed || !pane.unread || pane.state !== 'done') continue
            const id = `${prefix}m:${chat.id}:${chat.lastActivityAt}`
            if (this.seen.includes(id)) continue
            // 봇이 새로 한 말 없이 채팅 시각만 바뀐 것: 이미 알린 말이면 또 만들지 않는다
            const chatKey = `${prefix}${chat.id}`
            const body = clip(said)
            const hash = saidHash(body)
            const lastHash = this.said.get(chatKey) ?? lastBodyHash(next, chat.id, bot.server ?? null)
            if (lastHash === hash) continue
            // 질문을 남긴 마지막 말은 질문 알림으로 이미 보인다
            if (gists.some((g) => g.length > 0 && said.includes(g))) continue
            const asked = askedAt.get(chat.id)
            if (asked !== undefined && Math.abs(chat.lastActivityAt - asked) < QUESTION_NEAR_MS) continue
            this.seen.push(id)
            this.said.delete(chatKey)
            this.said.set(chatKey, hash)
            saidChanged = true
            next = add(next, {
              id,
              kind: 'message',
              title: chat.title || (chat.home ? 'Home' : 'Chat'),
              body,
              bot: bot.name,
              botId: key,
              server: bot.server,
              avatar,
              chatId: chat.id,
              workspaceId,
              itemNumber: null,
              at: chat.lastActivityAt,
              unread: true
            })
          }
        }
      }

      // 봇 이름이 바뀌었으면(예: Mail Bot -> Helper Bot) 이미 있는 알림의 이름도 고친다
      const names = new Map(perBot.map(({ bot }) => [botKey(bot), bot.name]))
      next = next.map((n) => {
        const name = n.botId ? names.get(n.botId) : undefined
        return name && name !== n.bot ? { ...n, bot: name } : n
      })

      // 사용자가 답해 Needs you 에서 빠진 질문은 지운다. 목록을 못 읽은 봇의 질문은 그대로 둔다.
      const keep = new Set(openQuestions)
      for (const n of next) if (n.kind === 'question' && (!n.botId || !listedBots.has(n.botId))) keep.add(n.id)
      next = dropAnswered(next, keep)

      // Orca 에서 그 채팅을 읽었으면(안 읽음이 풀림) 그 채팅의 메시지 알림을 지운다(0.5.0, 설정으로 끌 수 있음).
      // 다른 PC 봇은 이 PC 에서 읽었거나 그 PC 에서 읽었으면 지운다. 상태를 모르는 채팅은 그대로 둔다.
      if (this.settings.autoClearRead) {
        const isRead = (p: ChatPane | undefined) => !!p && p.listed && !p.unread
        next = next.filter((n) => {
          if (n.kind !== 'message' || !n.chatId) return true
          const read = isRead(panes?.get(n.chatId) ?? undefined) || (!!n.server && isRead(remotePanes.get(n.server)?.get(n.chatId)))
          if (read && !this.seen.includes(n.id)) this.seen.push(n.id)
          return !read
        })
      }

      if (this.seen.length !== seenBefore) {
        this.seen = this.seen.slice(-MAX_SEEN)
        await this.orca.storage.set(SEEN_KEY, this.seen)
      }
      if (saidChanged) {
        while (this.said.size > MAX_SAID) this.said.delete(this.said.keys().next().value as string)
        await this.orca.storage.set(SAID_KEY, Object.fromEntries(this.said))
      }
      // 같은 실패는 한 번만 남긴다(0.3.7 까지는 한 번 실패하면 동기화마다 같은 줄을 남겼다)
      // 같은 실패가 이어지면 30분에 한 번만 다시 남긴다.
      const cliError = takeCliError()
      if (cliError && (cliError !== this.loggedCliError || Date.now() - this.loggedCliAt >= 30 * 60_000)) {
        this.orca.log(`CLI 읽기 실패가 있었습니다: ${cliError}`)
        this.loggedCliError = cliError
        this.loggedCliAt = Date.now()
      }
      return this.commit(next)
    }
  }

  /** 메시지를 읽은 것으로 보고 목록에서 없앤다(위젯 휴지통). 질문은 답이 달릴 때까지 남는다. */
  remove(id: string): Promise<InboxState> {
    return this.mutate(() => this.drop(remove(this.items, id)))
  }

  /** '알림 모두 지우기': 메시지(다른 PC 봇 것도)를 전부 지우고 질문만 남긴다. */
  clearMessages(): Promise<InboxState> {
    return this.mutate(() => this.drop(clearMessages(this.items)))
  }

  /**
   * 지운 메시지를 '지운 기록'(seen)에 남기고 목록을 바꾼다. 메시지는 만들 때 이미 기록되지만,
   * 기록이 500개를 넘어 밀려났거나 예전 저장분이면 여기서 다시 넣어 같은 메시지가 살아나지 않게 한다.
   */
  private async drop(next: Notice[]): Promise<InboxState> {
    const kept = new Set(next.map((n) => n.id))
    const gone = this.items.filter((n) => n.kind === 'message' && !kept.has(n.id) && !this.seen.includes(n.id)).map((n) => n.id)
    if (gone.length > 0) {
      this.seen = [...this.seen, ...gone].slice(-MAX_SEEN)
      await this.orca.storage.set(SEEN_KEY, this.seen)
    }
    return this.commit(next)
  }

  /** 위젯용: 봇 얼굴 PNG(마스코트는 색·옷까지 그린 것). */
  avatarPngFor(botId: string): Buffer | null {
    const local = this.reader.localBots().find((b) => botKey(b) === botId)
    if (local) return faceImage(local)
    const remote = this.remoteBots.find((b) => botKey(b) === botId)
    return remote ? faceImage(this.withLook(remote)) : null
  }

  /**
   * 그 봇의 작업공간(봇 채팅)을 연다. 메시지는 읽은 것으로 보고 목록에서 지우고,
   * 질문은 그대로 둔다(답하면 다음 동기화 때 사라진다).
   */
  async open(id: string): Promise<{ opened: boolean }> {
    const n = this.items.find((x) => x.id === id)
    if (!n) return { opened: false }
    let opened = false
    if (n.chatId && n.bot) {
      opened = await openBotChat(n.chatId, n.bot, n.server)
    }
    if (!opened && n.workspaceId) {
      try {
        opened = (await this.orca.host.call('workspace.open', { workspaceId: n.workspaceId })).opened
      } catch (e) {
        this.orca.log(`workspace.open 실패: ${String(e)}`)
      }
    }
    // 메시지는 읽은 것으로 보고 지운다. 질문은 답이 달릴 때까지 그대로 둔다
    if (n.kind === 'message') await this.remove(id)
    return { opened }
  }
}

/** 얼굴 목록이 바뀌었는지 보는 값. */
function saidHash(body: string): string {
  return createHash('sha1').update(body).digest('hex').slice(0, 16)
}

/** 고치기 전 저장분용: 그 채팅의 가장 최근 메시지 알림 본문 해시(없으면 undefined). */
function lastBodyHash(items: readonly Notice[], chatId: string, server: string | null): string | undefined {
  let last: Notice | undefined
  for (const n of items) if (n.kind === 'message' && n.chatId === chatId && (n.server ?? null) === server && (!last || n.at > last.at)) last = n
  return last ? saidHash(last.body) : undefined
}

function lookSig(byId: ReadonlyMap<string, LookInfo>): string {
  return JSON.stringify([...byId].map(([id, v]) => [id, v.avatar, v.avatarColor, v.avatarOutfit, v.avatarRevision, v.pngHash]).sort())
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * 위젯이 없을 때의 상태 표시줄. 위젯이 /api/state 를 한 번이라도 부르면(또는 다른 워커가 위젯을
 * 맡고 있으면) 그 뒤로는 숨긴다. 기다리는 것이 없으면 숨긴다.
 */
export class StatusFallback {
  private seen = false
  private last = ''
  constructor(
    private readonly orca: OrcaWorkerApi,
    private readonly inbox: { items: readonly Notice[] }
  ) {}

  widgetSeen(): void {
    if (this.seen) return
    this.seen = true
    this.update()
  }

  update(): void {
    const questions = this.inbox.items.filter((n) => n.kind === 'question').length
    const total = unreadCount(this.inbox.items)
    const visible = !this.seen && total > 0
    const text = `Bot Bell ${total}`
    const tooltip = `${questions} question(s) and ${total - questions} message(s) from your bots. Install the Bot Bell widget to see the list.`
    const key = `${visible}|${text}|${tooltip}`
    if (key === this.last) return
    this.last = key
    const params = visible ? { id: STATUS_ID, visible, text, tooltip, tone: questions > 0 ? ('warning' as const) : undefined } : { id: STATUS_ID, visible }
    void this.orca.host.call('statusBar.update', params).catch(() => undefined)
  }
}

let bridge: Bridge | null = null
let inboxRef: Inbox | null = null
let timer: ReturnType<typeof setInterval> | null = null

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  await activateWith(orca, cliReader())
}

/** activate 의 본체. 테스트는 가짜 BotReader 를 넘기고 돌려받은 Inbox 를 직접 부른다. */
export async function activateWith(
  orca: OrcaWorkerApi,
  reader: BotReader,
  options: { remoteWaitMs?: number; lookTimes?: { ttl: number; retry: number; miss: number } } = {}
): Promise<Inbox> {
  const inbox = new Inbox(orca, reader, options.remoteWaitMs, options.lookTimes)
  inboxRef = inbox
  const loaded = inbox.load()

  orca.events.on('agent.status.changed', async (p) => {
    await loaded
    inbox.onAgentStatus(p)
  })

  await loaded
  // 상태 표시줄 항목은 워커를 계속 띄워 두려고 선언한다(위젯이 늘 연결되도록). 위젯이 한 번이라도
  // 붙으면 늘 숨기고, 위젯이 없는 동안에만 기다리는 수를 보인다(위젯 없이 쓰는 경우, 0.4.0).
  const status = new StatusFallback(orca, inbox)
  inbox.onChange = () => status.update()
  status.update()
  if (process.env.ORCA_INBOX_CLI !== 'off') {
    inbox.scheduleSync(0)
    timer = setInterval(() => inbox.scheduleSync(0), SYNC_EVERY_MS)
  }
  try {
    bridge = await startBridge(inbox, orca.log.bind(orca), { onPoll: () => status.widgetSeen() })
    if (bridge === null) status.widgetSeen()
  } catch (e) {
    orca.log(`위젯 연결(127.0.0.1) 시작 실패: ${String(e)}`)
  }
  orca.log(`알림함 시작: ${inbox.items.length}건`)
  return inbox
}

export async function deactivate(): Promise<void> {
  if (timer) clearInterval(timer)
  timer = null
  inboxRef?.stop()
  inboxRef = null
  await bridge?.close()
  bridge = null
}
