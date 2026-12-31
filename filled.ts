// Whether a rich-text editor holds what it was asked to. Editors store lines in
// different ways: as blocks, paragraphs or breaks, with some spaces as non-breaking
// ones and marks of no width of their own. None of that is a loss. A lost line, blank
// line, space or mark is.
export type Line = {
  /** All that is stored, and what shows of it: the browser can show several spaces as one. */
  raw: string
  shown: string
  /** Blank lines before it. */
  blank: number
  /** Whether a paragraph starts or ends before it, which shows as a blank line. */
  apart: boolean
}
export type Text = { lines: Line[]; blank: number }

/** Run in the page, on the editor. Its own `innerText` hides spaces, and breaks one line in a flex row. */
export const READ = `(root=>{
  const lines=[]
  let raw='',shown='',blank=0,apart=false
  const end=br=>{
    if(/[^\\s\\u200b\\ufeff]/.test(raw)){
      lines.push({raw,shown,blank,apart})
      blank=0
      apart=false
    }else if(br)blank++
    raw=shown=''
  }
  // These are blocks to the browser once in a flex row or out of the flow, though still part of a line.
  const inline=/^(a|abbr|b|bdi|bdo|cite|code|data|del|dfn|em|font|i|ins|kbd|label|mark|q|s|samp|small|span|strong|sub|sup|time|u|var)$/
  const walk=(parent,css,row)=>{
    const pre=/^(pre|break-spaces)/.test(css.whiteSpace)
    for(const n of parent.childNodes){
      if(n.nodeType===3){
        if(css.visibility!=='visible')continue
        if(pre)n.data.split('\\n').forEach((part,i)=>{
          if(i)end(true)
          raw+=part
          shown+=part
        })
        else{
          raw+=n.data.replace(/\\n/g,' ')
          shown=(shown+n.data.replace(/[ \\t\\n]+/g,' ')).replace(/ +/g,' ').replace(/^ /,'')
        }
      }else if(n.nodeType===1){
        if(n.localName==='br'){
          end(true)
          continue
        }
        const own=getComputedStyle(n)
        if(own.display==='none'||/^(textarea|select)$/.test(n.localName))continue
        const block=!/^(inline|contents|ruby)/.test(own.display)&&!(inline.test(n.localName)&&(row||own.float!=='none'||/absolute|fixed/.test(own.position)))
        const edge=()=>{
          if(!block)return
          end()
          if(n.localName==='p')apart=true
        }
        edge()
        walk(n,own,/flex|grid/.test(own.display))
        edge()
      }
    }
  }
  const css=getComputedStyle(root)
  walk(root,css,/flex|grid/.test(css.display))
  end()
  return {lines,blank}
})(this)`

const SPACE = /[\s\u200b\ufeff]/

function asked(text: string): Text {
  const lines: Line[] = []
  let blank = 0
  // The last line break ends a line. It does not start a blank one.
  for (const raw of text.replace(/(\r\n|\r|\n)$/, '').split(/\r\n|\r|\n/)) {
    if ([...raw].every((c) => SPACE.test(c))) blank++
    else {
      lines.push({ raw, shown: raw, blank, apart: false })
      blank = 0
    }
  }
  return { lines, blank: lines.length ? blank : 0 }
}

/** Every character asked for, in order. An editor may add marks of no width, and spaces at the end. */
function holds(want: string, has: string) {
  let at = 0
  for (const c of want) {
    while (has[at] !== c && /[\u200b\ufeff]/.test(has[at] ?? '')) at++
    if (!has.startsWith(c, at) && !(c === ' ' && has[at] === '\u00a0')) return false
    at += c.length
  }
  return [...has.slice(at)].every((c) => SPACE.test(c))
}

export function filled(text: string, has: Text) {
  const want = asked(text)
  return (
    want.lines.length === has.lines.length &&
    want.blank <= has.blank &&
    want.lines.every((line, i) => {
      const { raw, shown, blank, apart } = has.lines[i]
      return (
        line.blank <= blank + (i && apart ? 1 : 0) &&
        (holds(line.raw, raw) || holds(line.raw, shown))
      )
    })
  )
}
