import fs from 'node:fs'
const files = [process.argv[2], process.argv[3]]
const cuts = [0, 268, 539, 802, 1073, 1330, 1587, 1867, 2131, 2396, 2641]
const glue = /但是|所以|可是|然后|而且|为了|竟然|居然|似乎|自然|并不|不会|真的|所有|一些|非常|并没有|还没有|没想到|有什么|为什么|这样的|事情|东西|的样子|这个时候|两个人|的时候|看到了|发现|听到|此时|这时/g
const tags = /说道|笑道|问道|低声道|沉声道|点头道|摇头道|开口道|冷声道|淡淡道|叹了口气|点了点头|摇了摇头|皱了皱眉头|皱起了眉头|微微一愣|心中一动/g
for (const f of files) {
  const t = fs.readFileSync(f, 'utf8').replace(/\r\n?/g, '\n').replace(/\n+$/, '')
  console.log('==', f.split('/').pop(), 'len', t.length)
  for (let i = 0; i < cuts.length - 1; i++) {
    const flat = t.slice(cuts[i], cuts[i + 1]).replace(/\n/g, '')
    const cn = flat.length
    const cnt = ch => [...flat].filter(x => x === ch).length
    const gl = (flat.match(glue) || []).length
    const tg = (flat.match(tags) || []).length
    console.log(`W${i + 1} flat=${cn} 的=${cnt('的')} 了=${cnt('了')} 地=${cnt('地')} 是=${cnt('是')} 有=${cnt('有')} 着=${cnt('着')} glue=${gl} tags=${tg}`)
  }
}
