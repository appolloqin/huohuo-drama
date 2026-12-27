import fs from 'node:fs'
const dir = 'C:/Users/apoll/AppData/Local/Cursor/AgentStores/cursor_agent_stores/8f0db9d3-a7d2-4389-9f5a-2a0f003cdf20/files'
const base = fs.readFileSync('d:/WorkSpace/hckj/huohuo-drama/workbench-data/novel-memory/37/chapters/vol_01/ch_002.md', 'utf8').replace(/\r\n?/g, '\n').replace(/\n+$/, '')
const cand = fs.readFileSync(process.argv[2], 'utf8').replace(/\r\n?/g, '\n').replace(/\n+$/, '')
const cuts = [0, 268, 539, 802, 1073, 1330, 1587, 1867, 2131, 2396, 2641]

function features(raw) {
  const t = raw.replace(/[\s\u3000]/g, '')
  const n = t.length || 1
  const sents = t.split(/[。！？!?]+/).map(s => s.replace(/[“”‘’，、：；—…·\s]/g, '')).filter(Boolean)
  const sl = sents.map(s => s.length)
  const sMean = sl.reduce((a, b) => a + b, 0) / (sl.length || 1)
  const cnt = re => (t.match(re) || []).length
  const per1000 = re => cnt(re) / n * 1000
  const qText = [...raw.matchAll(/“([^”]*)”/g)].map(m => m[1]).join('')
  const sText = [...raw.matchAll(/‘([^’]*)’/g)].map(m => m[1]).join('')
  const narr = raw.replace(/[“”][^“”]*[“”]/g, '').replace(/[‘’][^‘’]*[‘’]/g, '')
  return {
    n, sentN: sents.length, sMean,
    long25: sents.filter(x => x.length >= 25).length / (sents.length || 1),
    dlgRatio: qText.length / n, narRatio: narr.replace(/\s/g, '').length / n,
    ellDens: per1000(/······|……/g), de: per1000(/的/g), le: per1000(/了/g), zhe: per1000(/着/g), de2: per1000(/得/g), di: per1000(/地/g),
    ba: per1000(/把/g), bei: per1000(/被/g), zai: per1000(/在/g), jiu: per1000(/就/g), dou: per1000(/都/g), hai: per1000(/还/g), zhe2: per1000(/这/g),
    na: per1000(/那/g), ta: per1000(/[他她]/g), yi: per1000(/一(?:下|声|眼|脚|步|口|响|截|道|阵|遍|个|只|块|条|半|点|丝|股|把|张|片|层|句|字|回|趟|拳|刀|嘴|脸|头|身|手|脚)/g),
    trans: per1000(/因此|所以|然而|于是|接着|随后|然后|并且|不仅|而且|但是|可是|不过|其实|于是便|便|便又/g),
    media: per1000(/却|可|倒|只是|不过|还是|也|又/g),
    comma: per1000(/，/g), fun: per1000(/[，。！？；：、“”‘’…]/g),
  }
}

const ref = JSON.parse(fs.readFileSync(dir + '/features.json', 'utf8')).ref
console.log('REF-human features:')
console.log('  ' + Object.entries(ref).filter(([k]) => ['n','sentN','sMean','long25','dlgRatio','narrRatio','ellDens','de','le','di','ba','bei','zai','jiu','dou','zhe2','na','ta','yi'].includes(k)).map(([k, v]) => `${k}=${typeof v === 'number' ? v.toFixed(1) : v}`).join(' '))

const keys = ['n','sentN','sMean','long25','dlgRatio','ellDens','de','le','zhe','di','ba','bei','zai','jiu','dou','zhe2','na','ta','yi','trans']
for (const [tag, text] of [['BASELINE', base], ['CANDIDATE', cand]]) {
  console.log('\n== ' + tag)
  for (let i = 0; i < cuts.length - 1; i++) {
    const f = features(text.slice(cuts[i], cuts[i + 1]))
    console.log(`W${i + 1} ` + keys.map(k => `${k}=${typeof f[k] === 'number' ? f[k].toFixed(1) : f[k]}`).join(' '))
  }
}
