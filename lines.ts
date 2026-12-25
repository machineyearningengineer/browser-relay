// One JSON message per line. Node's readline also ends a line at U+2028 and
// U+2029, which JSON may hold as they are.
import type { Readable } from 'node:stream'

export async function* lines(input: Readable): AsyncGenerator<string> {
  input.setEncoding('utf8')
  let rest = ''
  for await (const chunk of input as AsyncIterable<string>) {
    const parts = chunk.split('\n')
    parts[0] = rest + parts[0]
    rest = parts.pop()!
    yield* parts
  }
  if (rest) yield rest
}
