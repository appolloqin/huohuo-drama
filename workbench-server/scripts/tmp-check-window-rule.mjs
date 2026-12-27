import fs from 'node:fs'
const t = fs.readFileSync('d:/WorkSpace/hckj/huohuo-drama/workbench-data/novel-memory/37/chapters/vol_01/ch_002.md', 'utf8').replace(/\r\n?/g, '\n').replace(/\n+$/, '')
const cuts = [0, 268, 539, 802, 1073, 1330, 1587, 1867, 2131, 2396, 2641]
const RE = /^[\s\S]*?(?:[。！？][”’]?|……)/
for (let i = 0; i < cuts.length - 1; i++) {
  const seg = t.slice(cuts[i], cuts[i + 1])
  const flat = seg.replace(/[\r\n]/g, '')
  let rest = flat, cum = 0
  console.log(`=== #${i + 1} raw=${cuts[i + 1] - cuts[i]} flat=${flat.length}`)
  while (rest.length) {
    const m = rest.match(RE)
    const piece = m && m[0].length ? m[0] : rest
    cum += piece.length
    console.log(`  cum=${String(cum).padStart(3)} len=${String(piece.length).padStart(3)} | ${piece.slice(0, 46)}`)
    rest = rest.slice(piece.length)
  }
}
