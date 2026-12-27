import fs from 'node:fs'

const basePath = 'd:/WorkSpace/hckj/huohuo-drama/workbench-data/novel-memory/37/chapters/vol_01/ch_002.md'
const candPath = process.argv[2]
const base = fs.readFileSync(basePath, 'utf8').replace(/\r\n?/g, '\n').replace(/\n+$/, '')
const cand = fs.readFileSync(candPath, 'utf8').replace(/\r\n?/g, '\n').replace(/\n+$/, '')
const RE = /^[\s\S]*?(?:[。！？][”’]?|……)/

function segment(text) {
  // 平铺字符累计，按句末（。！？”/’）闭窗：累计 > 240 即闭窗（与 2026-12-26 baseline 实测切点一致）
  const paras = text.split('\n\n')
  const flat = paras.join('')
  const segs = []
  let rest = flat, cur = '', acc = 0
  let paraIdx = 0
  let pieceStart = 0
  while (rest.length) {
    const m = rest.match(RE)
    const piece = m && m[0].length ? m[0] : rest
    cur += piece
    acc += piece.length
    rest = rest.slice(piece.length)
    if (acc > 240) {
      segs.push(cur)
      cur = ''
      acc = 0
    }
  }
  if (cur.length) segs.push(cur)
  return { flat, segs }
}

const B = segment(base)
const C = segment(cand)
console.log('baseline flat', B.flat.length, 'segs', B.segs.length, B.segs.map(s => s.length).join(','))
console.log('candidate flat', C.flat.length, 'segs', C.segs.length, C.segs.map(s => s.length).join(','))
for (let i = 0; i < Math.max(B.segs.length, C.segs.length); i++) {
  const same = B.segs[i] === C.segs[i]
  console.log(`seg ${i + 1} len base=${B.segs[i]?.length} cand=${C.segs[i]?.length} same=${same}`)
  if (!same && B.segs[i] && C.segs[i]) {
    console.log('  base:', B.segs[i].slice(0, 60))
    console.log('  cand:', C.segs[i].slice(0, 60))
  }
}

// raw offsets per segment
function rawCuts(text) {
  const flatSegs = segment(text).segs
  const paras = text.split('\n\n')
  // build flat->raw map
  let rawPos = 0, map = []
  for (let i = 0; i < paras.length; i++) {
    for (let k = 0; k < paras[i].length; k++) map.push(rawPos + k)
    rawPos += paras[i].length
    if (i < paras.length - 1) {
      // blank-line separator: raw offset of next paragraph start is rawPos + 2
      map.push(rawPos, rawPos + 1)
      rawPos += 2
    }
  }
  map.push(rawPos)
  let flatCursor = 0
  const rawCutsArr = []
  for (const s of flatSegs) {
    flatCursor += s.length
    rawCutsArr.push(map[flatCursor] ?? rawPos)
  }
  return { rawCutsArr, totalRaw: text.length }
}
console.log('base raw cuts', rawCuts(base).rawCutsArr.join(','))
console.log('cand raw cuts', rawCuts(cand).rawCutsArr.join(','))
