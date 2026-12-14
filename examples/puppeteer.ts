#!/usr/bin/env node
// An independent, smaller driver. No Playwright import or shared browser implementation.
import puppeteer from 'puppeteer-core'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { media } from '../media.js'

const [dir, , executablePath] = process.argv.slice(2)
const browser = await puppeteer.launch({
  executablePath,
  pipe: true,
  userDataDir: join(dir, 'puppeteer'),
  defaultViewport: { width: 1280, height: 800 },
  headless: true,
})
const [page] = await browser.pages()
const emit = (value: object) =>
  process.stdout.write(JSON.stringify(value) + '\n')
const tabs = () => [
  { host: new URL(page.url()).hostname || 'New tab', active: true },
]
const stream = media<import('puppeteer-core').Page>(
  { newCDPSession: (p) => p.createCDPSession() },
  tabs,
  emit,
)
const ops: Record<
  string,
  (a: {
    url: string
    selector: string
    text: string
    key: import('puppeteer-core').KeyInput
    x: number
    y: number
    dx: number
    dy: number
  }) => Promise<unknown>
> = {
  inspect: async () => ({
    tabs: tabs(),
    tree: JSON.stringify(await page.accessibility.snapshot()).slice(0, 30000),
  }),
  screenshot: async () => ({
    image: await page.screenshot({ type: 'jpeg', encoding: 'base64' }),
  }),
  goto: async (a) => {
    if (!['http:', 'https:'].includes(new URL(a.url).protocol)) throw Error()
    await page.goto(a.url, { waitUntil: 'domcontentloaded', timeout: 8000 })
  },
  back: async () => {
    await page.goBack({ timeout: 8000 })
  },
  click: (a) => page.click(a.selector),
  fill: (a) => page.locator(a.selector).setTimeout(4000).fill(a.text),
  key: (a) => page.keyboard.press(a.key),
  text: (a) => page.keyboard.sendCharacter(a.text),
  point: (a) => page.mouse.click(a.x, a.y),
  scroll: (a) => page.mouse.wheel({ deltaX: a.dx || 0, deltaY: a.dy }),
}
emit({ protocol: 1, operations: Object.keys(ops) })
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line)
  if (msg.stream !== undefined) {
    stream(msg.stream ? page : null, msg.epoch)
    continue
  }
  try {
    emit({ result: (await ops[msg.action.op](msg.action)) || {} })
  } catch {
    emit({ error: true })
  }
}
await browser.close()
