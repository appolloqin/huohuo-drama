import fs from 'node:fs'

const basePath = 'd:/WorkSpace/hckj/huohuo-drama/workbench-data/novel-memory/37/chapters/vol_01/ch_002.md'
const outPath = process.argv[2] || 'C:/Users/apoll/AppData/Local/Cursor/AgentStores/cursor_agent_stores/8f0db9d3-a7d2-4389-9f5a-2a0f003cdf20/files/ch_002.c54-minimal-3win.md'
const raw = fs.readFileSync(basePath, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
const paras = raw.replace(/\n+$/, '').split('\n\n')
console.log('baseline paras', paras.length)

const W1 = [
  '赵铁柱把手里的厚背刀往青砖上磕了磕，道：“少主，卯时到了。”',
  '秦默没回头，拇指在牌面蹭了蹭。台阶下三百刀盾手站得笔直，连咳嗽都没有；墙根底下，他的三百旧部缩成一堆，破棉袄露着白絮。',
  '“人家的刀鞘全朝一个方向，甲片也不缺。”后头的老兵咂咂嘴，说道，“黑风岭翻空家底也凑不出这行头。”',
  '旁边老兵啐了一口：“人家吃粮，咱们蹲活……蹲一天算一天。”',
  '秦默回头。赵铁柱就站在两步外，身上的旧甲褪成灰白，肩头有补丁，刀背糊着泥。',
  '‘这话没冤枉我。墙根底下的三百号人，真拉出去列阵，连条蚯蚓也排不直。’',
]
const W4 = [
  '这三百精兵哪来的？”',
  '“少一个，直接来找我。”秦默把牌面一翻，“昨天三百……今天还是三百，明早卯时照旧。”',
  '“光会说，谁不会说？”赵铁柱梗着脖子，“拉出来练练，我倒瞧瞧这帮铁疙瘩听谁的。”',
  '秦默走下台阶，喝了声列阵。前排的兵士把盾架起来，后排跟着抽出刀，盾沿挨得死紧，不留一点缝。',
  '他绕到排尾，低头看了眼令牌：“劈。”三百把刀一齐劈下，浮土扑了旧部一脸，赵铁柱退半步。',
  '秦默抬手：“左右两翼，轮换。”队列里甲片相碰的声响一下接一下，全踩在一个拍子上。',
  '‘这帮人只听命令，喊一声就动，自己半点心思都没有，用着省事，可也让人心里发毛。',
]
const W5 = [
  '’',
  '秦默收回手，把令牌扣回掌心，抬眼看看那面盾墙。',
  '‘他们眼里只有命令，秦默这张脸排不上号。令牌攥在我手里，刀口自然朝外；哪天换人拿，刀口转向谁，我可说不准。这一百天，位子坐不稳，他们随时能把刀砍到我脖子上。’',
  '秦默把令牌扣紧，转头看向赵铁柱问道：“这回看明白了？”',
  '赵铁柱又看了那三百人一阵，才把那把刀收回鞘里，低声道：“······这三百个，能打。”',
  '“能打就行。”秦默抬手指了指队列，“今天起，这三百人归秦家军。”',
  '“归进秦家军？”赵铁柱按住刀柄，迟疑道，“他们······”',
  '“他们认兵符。”',
]

// sanity check paragraph indices against baseline
const checks = [
  [0, '赵铁柱把厚背刀往青砖上磕了磕：“少主，卯时到了。”'],
  [20, '赵铁柱把刀横到身前：“少给我扣帽子。这三百精兵哪来的？”'],
  [21, '“少一个，你直接来找我。”秦默把牌面一翻，“昨天三百，今天三百，明早卯时照旧。”'],
  [26, '‘命令来了就执行，命令收住便停，喊一声动一下，多一下都不带的，眼前这批省事，省得让人心里发毛。’'],
  [27, '秦默收回手，把令牌扣回掌心，抬眼看了看那面盾墙。'],
  [33, '“他们认兵符。”秦默截住他的话，“兵符如今在我手里，他们就归我调。你带旧部，跟他们合练。”'],
]
for (const [i, expect] of checks) {
  if (paras[i] !== expect) {
    console.error('paragraph mismatch at', i, 'got:', JSON.stringify(paras[i]))
    process.exit(1)
  }
}

const next = [...paras]
for (let k = 0; k < 6; k++) next[k] = W1[k]
for (let k = 0; k < 5; k++) next[21 + k] = W4[1 + k]
next[26] = W4[6] + W5[0]
for (let k = 0; k < 6; k++) next[27 + k] = W5[1 + k]
const out = next.join('\n\n') + '\n'
fs.writeFileSync(outPath, out, 'utf8')
console.log('written', outPath, 'chars', out.replace(/\n/g, '').length, 'raw(trim)', out.replace(/\n+$/, '').length, 'paras', next.length)
