// 봇 정보 읽기. 플러그인 API 에는 봇·항목·채팅이 없어서 워커(Node)가 직접 읽는다.
//  - 봇 목록: orca bot list --json. 페어링된 다른 PC(Orca 서버)의 봇도 server 와 함께 나온다.
//      못 읽으면 이 PC 의 bot.json 만 쓴다.
//  - 얼굴(이 PC 봇만): %USERPROFILE%\.orca\bots\<폴더>\bot.json 의 avatar
//      "mascot:H2"  -> Orca 기본 마스코트(플러그인 assets/mascots/H2.png 로 복사해 둠)
//      "upload:<v>" -> 그 봇 폴더의 avatar.png (위젯이 /api/avatar 로 받아 간다)
//  - 질문:   orca bot item list --bot <이름> --status needs-you --json
//  - 메시지: orca bot chats --bot <이름> --json (lastSaid) + orca worktree ps --json (그 채팅을 사용자가 봤는지)
//  - 다른 PC 봇은 위 두 명령에 --environment <서버> 를 붙인다. worktree ps 는 이 PC 에서 한 번 부르면
//    다른 PC 작업공간까지 나오고(hostId runtime:<환경 id>), 읽음 여부도 이 PC 에서 본 기준이다.
import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { decodePng, encodePng, over, solid } from './png'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export type BotInfo = {
  id: string
  name: string
  agent: string
  /** bot.json 의 avatar 그대로 ("mascot:H2", "upload:…", 이모지, 또는 ''). */
  avatar: string
  avatarColor: string | null
  /** 마스코트가 입은 옷(bot.json avatarOutfit: night-shift, scientist …). 없으면 null. */
  avatarOutfit?: string | null
  /** Orca 가 얼굴을 바꿀 때마다 올리는 번호(bot.json avatarRevision). 얼굴 버전에 넣는다. */
  avatarRevision?: number | null
  /** 봇 홈 폴더. 다른 PC 봇은 ''. */
  dir: string
  /** 페어링된 Orca 서버 이름(--environment 에 넘기는 값). 이 PC 봇이면 null. */
  server: string | null
  /** workspace.list 의 hostId. 이 PC 는 'local', 다른 PC 는 'runtime:<환경 id>'(모르면 null). */
  hostId: string | null
  /** 다른 PC 봇이 올린 사진을 받아 둔 파일. */
  avatarPng?: string | null
}

/** 다른 PC 봇 얼굴 정보. png 는 올린 사진(base64), 마스코트면 null. */
export type RemoteLook = {
  id: string
  /** 그 PC 에서의 봇 이름(바뀌었을 수 있다). */
  name?: string
  avatar: string
  avatarColor: string | null
  avatarOutfit?: string | null
  avatarRevision?: number | null
  png: string | null
}

/** 같은 이름·id 의 봇이 두 PC 에 있어도 구분되는 열쇠. 이 PC 봇은 id 그대로(예전 저장값과 맞춘다). */
export function botKey(bot: Pick<BotInfo, 'id' | 'server'>): string {
  return bot.server ? `${bot.id}@${bot.server}` : bot.id
}

export type NeedsYouItem = {
  uid: string
  number: number
  title: string
  status: string
  chat?: { id: string; kind: string; title?: string | null } | null
  question?: { eventId: string; text?: string; gist?: string } | null
  lastActivityAt?: number
}

export type BotChat = {
  id: string
  title: string | null
  lastActivityAt: number
  lastSaid: string | null
  home: boolean
  closed: boolean
}

/** worktree ps 에서 본 채팅 하나의 지금 상태. */
export type ChatPane = { state: string; unread: boolean; listed: boolean }

/** worktree ps 에서 본 봇 홈 작업공간(다른 PC 봇의 폴더 경로를 알아내는 데 쓴다). */
export type BotHome = { bot: string; hostId: string; path: string }

export type PaneView = { panes: Map<string, ChatPane>; homes: BotHome[] }

/** 봇 정보를 읽는 쪽. 테스트에서는 가짜로 바꿔 끼운다. */
export type BotReader = {
  /** 이 PC 와 페어링된 PC 의 봇(orca bot list). 못 읽으면 null. */
  bots(): Promise<BotInfo[] | null>
  /** 이 PC 의 bot.json 만 읽은 봇 목록. 빠르고 실패하지 않는다. */
  localBots(): BotInfo[]
  needsYou(bot: BotInfo): Promise<NeedsYouItem[] | null>
  chats(bot: BotInfo): Promise<BotChat[] | null>
  /**
   * chat id -> 상태와 봇 홈 목록. 읽지 못하면 null. server 를 주면 그 페어링된 PC 에서 읽는다
   * (그 PC 자신이 보는 안 읽음 — 그 PC 에서 채팅을 읽었는지).
   */
  chatPanes(server?: string): Promise<PaneView | null>
  /** 다른 PC 봇들의 얼굴(avatar 값과 올린 사진). 못 읽으면 null. */
  looks(server: string): Promise<RemoteLook[] | null>
}

/** 플러그인 폴더(src 의 한 단계 위). */
export const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))

export function botsRoot(): string {
  return process.env.ORCA_INBOX_BOTS_DIR || join(homedir(), '.orca', 'bots')
}

export function readBots(root = botsRoot()): BotInfo[] {
  const out: BotInfo[] = []
  let dirs: string[] = []
  try {
    dirs = readdirSync(root)
  } catch {
    return out
  }
  for (const d of dirs) {
    const dir = join(root, d)
    try {
      const raw = readFileSync(join(dir, 'bot.json'), 'utf8').replace(/^﻿/, '')
      const j = JSON.parse(raw) as Record<string, unknown>
      if (typeof j.id !== 'string' || typeof j.name !== 'string') continue
      out.push({
        id: j.id,
        name: j.name,
        agent: typeof j.agent === 'string' ? j.agent : '',
        avatar: typeof j.avatar === 'string' ? j.avatar : '',
        avatarColor: typeof j.avatarColor === 'string' ? j.avatarColor : null,
        avatarOutfit: typeof j.avatarOutfit === 'string' ? j.avatarOutfit : null,
        avatarRevision: typeof j.avatarRevision === 'number' ? j.avatarRevision : null,
        dir,
        server: null,
        hostId: 'local'
      })
    } catch {
      // bot.json 이 없는 폴더(그룹 등)는 건너뛴다.
    }
  }
  return out
}

/** 기본 마스코트 얼굴의 플러그인 안 경로(assets/mascots/<ID>.png). 마스코트가 아니거나 없으면 ''. */
export function avatarAsset(bot: BotInfo | null): string {
  if (!bot || !bot.avatar.startsWith('mascot:')) return ''
  const id = bot.avatar.slice(7)
  if (!/^[A-Za-z0-9]+$/.test(id)) return ''
  const rel = `assets/mascots/${id}.png`
  return existsSync(join(PLUGIN_ROOT, rel)) ? rel : ''
}

/** Orca 가 색이 없는 봇에 쓰는 마스코트 타일 색. */
export const DEFAULT_TILE_COLOR = '#b3dbf4'
const FACE_SIZE = 128

function readAsset(rel: string): Buffer | null {
  try {
    return readFileSync(join(PLUGIN_ROOT, rel))
  } catch {
    return null
  }
}

let outfitPlaces: Record<string, Record<string, [number, number, number, number]>> | null = null
/** 옷을 놓는 자리(128 칸 기준). tools/make_faces.py 가 Orca 설치본에서 뽑아 둔다. */
function outfitAt(outfit: string, mascot: string): [number, number, number, number] | null {
  if (!outfitPlaces) {
    try {
      outfitPlaces = JSON.parse(readAsset('assets/outfits/at.json')?.toString('utf8') ?? '{}')
    } catch {
      outfitPlaces = {}
    }
  }
  return outfitPlaces?.[outfit]?.[mascot] ?? null
}

/** Orca 와 같은 기준: 이 색보다 어두우면 어두운 마스코트가 묻히지 않게 밝은 테두리를 깐다. */
export function isDarkTile(color: string): boolean {
  const ch = (i: number) => {
    const c = Number.parseInt(color.slice(i, i + 2), 16) / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * ch(1) + 0.7152 * ch(3) + 0.0722 * ch(5) < 0.18
}

const faceCache = new Map<string, Buffer | null>()

/**
 * 마스코트 얼굴을 Orca 처럼 그린다: 타일 색 배경 -> (어두운 색이면) 밝은 테두리 -> 마스코트 -> 옷.
 * 옷을 모르면(Orca 가 새로 넣은 옷 등) 옷 없이, 그림을 못 읽으면 null.
 * Orca 의 reviewer 옷은 얼굴 선도 고쳐 그리는데, 그것은 SVG 단계라 여기서는 옷 그림만 얹는다.
 */
export function mascotFace(mascot: string, color: string | null, outfit: string | null): Buffer | null {
  if (!/^[A-Za-z0-9]+$/.test(mascot)) return null
  const tile = color && /^#[0-9a-fA-F]{6}$/.test(color) ? color.toLowerCase() : DEFAULT_TILE_COLOR
  const wear = outfit && /^[a-z0-9-]{1,40}$/.test(outfit) ? outfit : null
  const key = `${mascot}|${tile}|${wear ?? ''}`
  if (faceCache.has(key)) return faceCache.get(key) ?? null
  let out: Buffer | null = null
  const body = decodePngBuf(readAsset(`assets/mascots/${mascot}.png`))
  if (body) {
    const img = solid(FACE_SIZE, FACE_SIZE, tile)
    if (isDarkTile(tile)) {
      const rim = decodePngBuf(readAsset(`assets/mascots/rim/${mascot}.png`))
      if (rim) over(img, rim, 0, 0)
    }
    over(img, body, 0, 0)
    const at = wear ? outfitAt(wear, mascot) : null
    const cloth = at ? decodePngBuf(readAsset(`assets/outfits/${wear}/${mascot}.png`)) : null
    if (at && cloth) over(img, cloth, at[0], at[1])
    out = encodePng(img)
  }
  if (faceCache.size > 200) faceCache.clear()
  faceCache.set(key, out)
  return out
}

function decodePngBuf(buf: Buffer | null) {
  return buf ? decodePng(buf) : null
}

/**
 * 위젯에 보낼 봇 얼굴 PNG. 올린 사진은 봇 홈의 avatar.png(다른 PC 봇은 받아 둔 사본),
 * 마스코트는 색·옷까지 그린 것. 이모지·빈 값이면 null(위젯이 머리글자).
 */
export function faceImage(bot: BotInfo): Buffer | null {
  if (bot.avatar.startsWith('upload:')) {
    const f = bot.server ? bot.avatarPng ?? '' : bot.dir ? join(bot.dir, 'avatar.png') : ''
    if (f) {
      try {
        return readFileSync(f)
      } catch {
        // 사진을 못 읽으면 아래로(마스코트도 아니니 null)
      }
    }
    return null
  }
  if (!bot.avatar.startsWith('mascot:')) return null
  return mascotFace(bot.avatar.slice(7), bot.avatarColor, bot.avatarOutfit ?? null)
}

/**
 * 얼굴 버전: 얼굴을 그리는 데 쓰는 값을 모두 넣는다(avatar, 색, 옷, Orca 의 avatarRevision, 사진).
 * photo 는 올린 사진을 가리키는 값(이 PC: 파일 수정 시각, 다른 PC: 내용 해시).
 */
export function faceVersion(bot: BotInfo, photo = ''): string {
  return [bot.avatar, bot.avatarColor ?? '', bot.avatarOutfit ?? '', bot.avatarRevision ?? '', photo].join('|')
}

/** "structured-agent-session-<chat id>:<pane>" 에서 chat id. */
export function chatIdOfPane(paneKey: string): string | null {
  const m = /^structured-agent-session-(.+?):/.exec(paneKey)
  return m ? m[1] : null
}

export function orcaExecutable(): string {
  // 워커는 Orca.exe 를 Node 로 돌리므로(ELECTRON_RUN_AS_NODE) 그 옆 resources/bin/orca.exe 가 CLI 다.
  const candidates = [
    join(dirname(process.execPath), 'resources', 'bin', 'orca.exe'),
    join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
  ]
  return candidates.find((c) => existsSync(c)) ?? 'orca'
}

/** CLI 에 워커의 Electron-as-Node 설정이 새지 않게 하고, 워커에 빠진 APPDATA 등을 채운다. */
function cliEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.NODE_OPTIONS
  const home = homedir()
  env.USERPROFILE ||= home
  env.APPDATA ||= join(home, 'AppData', 'Roaming')
  env.LOCALAPPDATA ||= join(home, 'AppData', 'Local')
  return env
}

/** 마지막으로 CLI 가 실패한 까닭. 로그용. */
export let lastCliError = ''

/** 쌓인 CLI 실패 까닭을 꺼내고 비운다(같은 실패를 동기화마다 다시 남기지 않게). */
export function takeCliError(): string {
  const e = lastCliError
  lastCliError = ''
  return e
}

function runCli<T>(args: string[], timeout = 20000): Promise<T | null> {
  if (process.env.ORCA_INBOX_CLI === 'off') return Promise.resolve(null)
  return new Promise((resolve) => {
    execFile(
      orcaExecutable(),
      [...args, '--json'],
      { windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024, env: cliEnv() },
      (err, stdout, stderr) => {
        try {
          const j = JSON.parse(stdout) as { ok?: boolean; result?: T; error?: { message?: string } }
          if (j.ok && j.result) return resolve(j.result)
          lastCliError = `${args.join(' ').slice(0, 120)}: ${j.error?.message ?? 'ok=false'}`
        } catch {
          lastCliError = `${args.join(' ').slice(0, 120)}: ${err?.message.slice(0, 200) ?? ''} ${String(stderr).slice(0, 200)}`
        }
        resolve(null)
      }
    )
  })
}

export async function openBotChat(chatId: string, botName: string, server?: string | null): Promise<boolean> {
  if (process.env.ORCA_INBOX_CLI === 'off') return false
  const args = ['bot', 'chats', 'open', `chat:${chatId}`, '--bot', botName, '--focus']
  if (server) args.push('--environment', server)
  const res = await runCli<Record<string, unknown>>(args, 15000)
  return res !== null
}

export type PsResult = {
  worktrees?: {
    hostId?: string
    path?: string
    bot?: string
    botHome?: boolean
    agents?: { paneKey?: string; state?: string; activity?: { listed?: boolean; unread?: boolean } }[]
  }[]
}

/** orca bot list --json 의 한 줄. 다른 PC 봇에는 server 가 붙는다. */
export type ListedBot = { id?: string; name?: string; agent?: string; server?: { name?: string; on?: string } | null }

/**
 * bot list 결과를 BotInfo 로. 이 PC 봇은 bot.json 에서 얼굴·폴더를 채우고,
 * 다른 PC 봇은 서버 이름 -> 환경 id 로 hostId 를 정한다.
 */
export function toBotInfos(listed: readonly ListedBot[], local: readonly BotInfo[], envIds: ReadonlyMap<string, string>): BotInfo[] {
  const out: BotInfo[] = []
  for (const b of listed) {
    if (typeof b.id !== 'string' || typeof b.name !== 'string') continue
    const server = b.server ? b.server.on || b.server.name || null : null
    if (!server) {
      const mine = local.find((l) => l.id === b.id) ?? local.find((l) => l.name === b.name)
      out.push(mine ?? { id: b.id, name: b.name, agent: b.agent ?? '', avatar: '', avatarColor: null, dir: '', server: null, hostId: 'local' })
      continue
    }
    const envId = envIds.get(server) ?? (b.server?.name ? envIds.get(b.server.name) : undefined)
    out.push({
      id: b.id,
      name: b.name,
      agent: b.agent ?? '',
      avatar: '',
      avatarColor: null,
      dir: '',
      server,
      hostId: envId ? `runtime:${envId}` : null
    })
  }
  return out
}

/** worktree ps 결과에서 chat id -> 상태, 봇 홈 목록. */
export function parsePs(r: PsResult): PaneView {
  const panes = new Map<string, ChatPane>()
  const homes: BotHome[] = []
  for (const w of r.worktrees ?? []) {
    if (w.botHome && w.bot && w.hostId && w.path) homes.push({ bot: w.bot, hostId: w.hostId, path: w.path })
    for (const a of w.agents ?? []) {
      const chatId = a.paneKey ? chatIdOfPane(a.paneKey) : null
      if (!chatId) continue
      panes.set(chatId, {
        state: a.state ?? '',
        unread: a.activity?.unread === true,
        listed: a.activity?.listed === true
      })
    }
  }
  return { panes, homes }
}

/** 다른 PC 를 부를 때 붙이는 인자. */
function onServer(bot: BotInfo): string[] {
  return bot.server ? ['--environment', bot.server] : []
}

/** 다른 PC 가 걸린 CLI 는 이보다 오래 걸리면 끊는다. */
export const REMOTE_CLI_TIMEOUT_MS = 15000
const LOCAL_CLI_TIMEOUT_MS = 20000

/** 실제 Orca CLI 로 읽는 쪽. */
export function cliReader(root = botsRoot()): BotReader {
  let envIds = new Map<string, string>()
  const timeoutFor = (bot: BotInfo) => (bot.server ? REMOTE_CLI_TIMEOUT_MS : LOCAL_CLI_TIMEOUT_MS)
  return {
    localBots: () => readBots(root),
    async bots() {
      const [list, envs] = await Promise.all([
        runCli<{ bots?: ListedBot[] }>(['bot', 'list'], REMOTE_CLI_TIMEOUT_MS),
        runCli<{ environments?: { id?: string; name?: string }[] }>(['environment', 'list'], 10000)
      ])
      if (envs) {
        envIds = new Map()
        for (const e of envs.environments ?? []) if (e.id && e.name) envIds.set(e.name, e.id)
      }
      if (!list) return null
      return toBotInfos(list.bots ?? [], readBots(root), envIds)
    },
    async needsYou(bot) {
      const r = await runCli<{ items?: NeedsYouItem[] }>(
        ['bot', 'item', 'list', '--bot', bot.name, '--status', 'needs-you', ...onServer(bot)],
        timeoutFor(bot)
      )
      return r ? (r.items ?? []) : null
    },
    async chats(bot) {
      const r = await runCli<{ chats?: BotChat[] }>(['bot', 'chats', '--bot', bot.name, ...onServer(bot)], timeoutFor(bot))
      return r ? (r.chats ?? []) : null
    },
    async chatPanes(server) {
      const r = await runCli<PsResult>(
        ['worktree', 'ps', '--since', '7d', ...(server ? ['--environment', server] : [])],
        server ? REMOTE_CLI_TIMEOUT_MS : LOCAL_CLI_TIMEOUT_MS
      )
      return r ? parsePs(r) : null
    },
    looks: (server) => readLooks(server)
  }
}

/**
 * 다른 PC 봇 얼굴 읽기. orca bot list --json 에는 avatar 가 없어서, Orca 런타임의 bots.list
 * (avatar·avatarColor 포함)와 bots.avatar.read(올린 사진 PNG)를 그 PC 로 부른다.
 * CLI 명령으로는 없는 것이라 Orca 설치본의 CLI 클라이언트 모듈(out/cli/runtime/client.js)을
 * 자식 프로세스에서 불러 쓴다. Orca 가 바뀌어 안 되면 null(얼굴 없이 머리글자로).
 */
const LOOKS_SCRIPT = `
const { client, store, server } = JSON.parse(process.env.ORCA_INBOX_LOOK)
// Orca 1.4.287 부터 환경 저장소가 기본으로 워커 스레드에서 도는데, 그 진입 파일은 app.asar 안에만 있어
// 이 자식 프로세스에서는 'Cannot find module …-worker-entry.js' 로 실패한다. Orca CLI 처럼 인라인으로 돌린다.
let ex = null
if (store) { try { ex = require(store); ex.useInlineEnvironmentStoreForCli() } catch { ex = null } }
const { RuntimeClient } = require(client)
const done = async (v) => {
  // 마지막 사용 시각 같은 저장소 쓰기가 끝난 뒤 나간다(3초까지)
  try { if (ex && ex.closeAdmittedEnvironmentStore) await Promise.race([ex.closeAdmittedEnvironmentStore(), new Promise((r) => setTimeout(r, 3000))]) } catch {}
  process.stdout.write(JSON.stringify(v)); process.exit(0)
}
;(async () => {
  const c = new RuntimeClient(undefined, 10000, null, server)
  const r = await c.call('bots.list')
  const out = []
  for (const b of (r && r.result && r.result.bots) || []) {
    if (!b || typeof b.id !== 'string') continue
    const avatar = typeof b.avatar === 'string' ? b.avatar : ''
    let png = null
    if (avatar.startsWith('upload:')) {
      try { const a = await c.call('bots.avatar.read', { botId: b.id }); png = (a && a.result && a.result.png) || null } catch {}
    }
    out.push({
      id: b.id,
      name: typeof b.name === 'string' ? b.name : undefined,
      avatar,
      avatarColor: typeof b.avatarColor === 'string' ? b.avatarColor : null,
      avatarOutfit: typeof b.avatarOutfit === 'string' ? b.avatarOutfit : null,
      avatarRevision: typeof b.avatarRevision === 'number' ? b.avatarRevision : null,
      png
    })
  }
  await done({ ok: true, bots: out })
})().catch((e) => done({ ok: false, error: String((e && e.message) || e) }))
`

export function orcaCliClientModule(): string | null {
  const rel = ['resources', 'app.asar.unpacked', 'out', 'cli', 'runtime', 'client.js']
  const candidates = [
    join(dirname(process.execPath), ...rel),
    join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Programs', 'orca', ...rel)
  ]
  return candidates.find((c) => existsSync(c)) ?? null
}

/**
 * client.js 옆의 환경 저장소 실행 모듈(out/shared/remote-runtime/host-store/runtime-environment-store-execution.js).
 * 1.4.287 이전 Orca 에는 없다(그때는 인라인 전환 없이 그대로 된다).
 */
export function orcaEnvironmentStoreModule(client: string): string | null {
  const f = join(dirname(client), '..', '..', 'shared', 'remote-runtime', 'host-store', 'runtime-environment-store-execution.js')
  return existsSync(f) ? f : null
}

/** 다른 PC 봇 얼굴을 읽는다. client 는 시험에서 가짜 모듈을 넘길 때만 준다. */
export function readLooks(server: string, client: string | null = orcaCliClientModule()): Promise<RemoteLook[] | null> {
  if (process.env.ORCA_INBOX_CLI === 'off') return Promise.resolve(null)
  if (!client) {
    lastCliError = 'looks: Orca CLI 클라이언트 모듈을 찾지 못함'
    return Promise.resolve(null)
  }
  const store = orcaEnvironmentStoreModule(client)
  const env = { ...cliEnv(), ELECTRON_RUN_AS_NODE: '1', ORCA_INBOX_LOOK: JSON.stringify({ client, store, server }) }
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['-e', LOOKS_SCRIPT],
      { windowsHide: true, timeout: REMOTE_CLI_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, env },
      (err, stdout) => {
        try {
          const j = JSON.parse(stdout) as { ok?: boolean; bots?: RemoteLook[]; error?: string }
          if (j.ok && Array.isArray(j.bots)) return resolve(j.bots)
          lastCliError = `looks ${server}: ${j.error ?? 'ok=false'}`
        } catch {
          lastCliError = `looks ${server}: ${err?.message.slice(0, 200) ?? '출력 없음'}`
        }
        resolve(null)
      }
    )
  })
}
