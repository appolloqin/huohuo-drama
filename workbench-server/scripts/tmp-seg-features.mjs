import fs from 'node:fs'
const t = fs.readFileSync(process.argv[2], 'utf8').replace(/\r\n?/g, '\n').replace(/\n+$/, '')
const cuts = [0, 268, 539, 802, 1073, 1330, 1587, 1867, 2131, 2396, 2641]
const confs = [0.5764, 0.4675, 0.4276, 0.6267, 0.5015, 0.4655, 0.4406, 0.4317, 0.4817, 0.2963]
const glue = /但是|所以|可是|然后|而且|为了|竟然|居然|似乎|自然|并不|不会|真的|所有|一些|非常|并没有|还没有|没想到|有什么|为什么|这样的|的事情|的东西|的样子|这个时候|两个人|的时候|看到了|发现|听到|此时|这时/g
const tags = /说道|笑道|问道|低声道|沉声道|点头道|摇头道|开口道|冷声道|淡淡道|叹了口气|点了点头|摇了摇头|皱了皱眉头|皱起了眉头|微微一愣|心中一动/g
for (let i = 0; i < cuts.length - 1; i++) {
  const raw = t.slice(cuts[i], cuts[i + 1])
  const flat = raw.replace(/\n/g, '')
  const cn = flat.length
  const cnt = (ch) => [...flat].filter(x => x === ch).length
  const sents = flat.match(/[^。！？…]+[。！？…]*/g) || [flat]
  const sl = sents.map(s => s.length)
  const avg = sl.reduce((a, b) => a + b, 0) / sl.length
  const sd = Math.sqrt(sl.reduce((a, b) => a + (b - avg) ** 2, 0) / sl.length)
  const de = cnt('的'), le = cnt('了'), di = cnt('地'), shi = cnt('是'), you = cnt('有'), zhe = cnt('着')
  const gl = (flat.match(glue) || []).length
  const tg = (flat.match(tags) || []).length
  const paras = raw.split(/\n+/).filter(Boolean)
  console.log(`W${i + 1} conf=${confs[i].toFixed(4)} flat=${cn} 的=${de}(${(de / cn * 100).toFixed(1)}%) 了=${le} 地=${di} 是=${shi} 有=${you} 着=${zhe} glue=${gl} tags=${tg} sAvg=${avg.toFixed(1)} sSd=${sd.toFixed(1)} paras=${paras.length}`)
}
