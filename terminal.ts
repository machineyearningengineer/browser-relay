import { once } from 'node:events'
import { deflateSync } from 'node:zlib'
import { decode } from 'jpeg-js'
import { socket } from './client.js'
import type { Status } from './protocol.js'

// A terminal is a viewer, never an agent. Only fixed UI strings and encoded
// pixels reach the TTY. Neither URLs nor page text can emit escape sequences.
const esc = '\x1b'
const keys: Record<string, string> = {
  '\r': 'Enter',
  '\t': 'Tab',
  '\x7f': 'Backspace',
  '\x1b': 'Escape',
  '\x1b[A': 'ArrowUp',
  '\x1b[B': 'ArrowDown',
  '\x1b[C': 'ArrowRight',
  '\x1b[D': 'ArrowLeft',
}
type State = Status & { mine: boolean }
function size() {
  const rows = Math.max(
    1,
    Math.min(process.stdout.rows - 2, Math.floor(process.stdout.columns / 3.2)),
  )
  return { rows, cols: Math.max(1, Math.floor(rows * 3.2)) }
}
export function pixels(
  data: Buffer,
  cols: number,
  rows: number,
  kitty: boolean,
) {
  if (!kitty)
    return (
      esc +
      ']1337;File=inline=1;width=' +
      cols +
      ';height=' +
      rows +
      ';preserveAspectRatio=0:' +
      data.toString('base64') +
      '\x07'
    )
  const image = decode(data, {
    formatAsRGBA: false,
    maxResolutionInMP: 2,
    maxMemoryUsageInMB: 48,
  })
  const raw = deflateSync(image.data, { level: 1 }).toString('base64')
  const args =
    'a=T,f=24,o=z,q=2,i=4711,C=1,s=' +
    image.width +
    ',v=' +
    image.height +
    ',c=' +
    cols +
    ',r=' +
    rows +
    ','
  let out = ''
  for (let i = 0; i < raw.length; i += 4096) {
    out +=
      esc +
      '_G' +
      (i ? '' : args) +
      'm=' +
      (i + 4096 < raw.length ? 1 : 0) +
      ';' +
      raw.slice(i, i + 4096) +
      esc +
      '\\'
  }
  return out
}
export function input(
  text: string,
  s: State,
  seen: boolean,
  cols: number,
  rows: number,
) {
  if (!s.mine)
    return text === '\x14' && s.mode !== 'human' ? { op: 'take' } : undefined
  if (s.busy || !seen) return
  if (text === '\x07') return { op: 'release' }
  const mouse = /^\x1b\[<(0|64|65);(\d+);(\d+)M$/.exec(text)
  if (mouse) {
    const x = Number(mouse[2]) - 1,
      y = Number(mouse[3]) - 2
    if (x < 0 || x >= cols || y < 0 || y >= rows) return
    if (mouse[1] !== '0')
      return { op: 'scroll', dy: mouse[1] === '64' ? -120 : 120 }
    return {
      op: 'point',
      x: Math.floor(((x + 0.5) * 1280) / cols),
      y: Math.floor(((y + 0.5) * 800) / rows),
    }
  }
  if (Object.hasOwn(keys, text)) return { op: 'key', key: keys[text] }
  if (/^[^\p{Cc}]+$/u.test(text) && text.length <= 4096)
    return { op: 'text', text }
}
export async function terminal(path: string) {
  const { stdin, stdout } = process
  if (!stdin.isTTY || !stdout.isTTY) throw Error('Use an interactive terminal')
  const kitty = /kitty|ghostty/i.test(
    [process.env.TERM, process.env.TERM_PROGRAM].join(' '),
  )
  if (!kitty && !/iterm|wezterm/i.test(process.env.TERM_PROGRAM ?? ''))
    throw Error(
      'Use iTerm2, WezTerm, Kitty or Ghostty, or run browser-relay view',
    )
  const raw = stdin.isRaw
  const ws = socket(path)
  const opened = once(ws, 'open')
  ws.once('open', () => ws.pause())
  let state: State | undefined,
    seen = false,
    closed = false,
    frame: Buffer | undefined
  const clear =
    esc +
    '[2J' +
    esc +
    '[H' +
    (kitty ? esc + '_Ga=d,d=I,i=4711,q=2' + esc + '\\' : '')
  const write = (text: string) => stdout.write(text)
  const send = (a: object) => {
    if (ws.readyState === 1)
      ws.send(JSON.stringify({ ...a, epoch: state?.epoch }))
  }
  function header() {
    const mode = state?.mine
      ? 'You have control · Ctrl-G hand back'
      : state?.mode === 'human'
        ? 'Private session'
        : 'Ctrl-T take control'
    write(
      esc +
        '[H' +
        esc +
        '[2K' +
        (mode + ' · Ctrl-C exit').slice(0, stdout.columns - 1),
    )
  }
  function paint() {
    if (!frame) return
    const { cols, rows } = size()
    write(esc + '[2;1H' + pixels(frame, cols, rows, kitty))
    seen = true
  }
  function resize() {
    write(clear)
    header()
    paint()
  }
  function key(text: string) {
    if (text === '\x03') return close()
    if (!state) return
    const { cols, rows } = size()
    const action = input(text, state, seen, cols, rows)
    if (action) send(action)
  }
  function close() {
    if (closed) return
    closed = true
    stdin.off('data', key).setRawMode(raw).pause()
    stdout.off('resize', resize)
    write(
      clear +
        esc +
        '[?1006l' +
        esc +
        '[?1000l' +
        esc +
        '[?25h' +
        esc +
        '[?1049l',
    )
    ws.terminate()
  }
  ws.once('close', close)
  ws.on('error', close)
  ws.on('message', (data, binary) => {
    if (!binary) {
      const msg = JSON.parse(data.toString())
      if (msg.mode) {
        if (msg.epoch !== state?.epoch) {
          frame = undefined
          seen = false
          write(clear)
        }
        state = msg
        header()
      }
      if (msg.error) write('\x07')
      return
    }
    if (state && (state.mine || state.mode === 'agent')) {
      try {
        frame = Buffer.from(data as Buffer)
        paint()
      } catch {
        return close()
      }
    }
    if (stdout.writableNeedDrain)
      stdout.once('drain', () => send({ op: 'ack' }))
    else send({ op: 'ack' })
  })
  await opened
  stdin.setRawMode(true).setEncoding('utf8').on('data', key)
  stdout.on('resize', resize)
  write(
    esc + '[?1049h' + esc + '[?25l' + esc + '[?1000h' + esc + '[?1006h' + clear,
  )
  const done = once(ws, 'close')
  ws.resume()
  return { close, done }
}
