/**
 * 修改模型时：未改的 API Key（省略或留空）必须保留原值，不得写成空。
 * Run: npx tsx scripts/verify-ai-config-api-key-keep.ts
 */
import { resolveUpdatedApiKey } from '../src/services/ai/ai-config-api-key.js'

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg)
  console.log('ok', msg)
}

assert(resolveUpdatedApiKey(undefined, 'sk-old') === 'sk-old', 'omitted incoming keeps existing')
assert(resolveUpdatedApiKey('', 'sk-old') === 'sk-old', 'blank incoming keeps existing')
assert(resolveUpdatedApiKey('   ', 'sk-old') === 'sk-old', 'whitespace incoming keeps existing')
assert(resolveUpdatedApiKey('  sk-new  ', 'sk-old') === 'sk-new', 'non-empty incoming replaces')
assert(resolveUpdatedApiKey('', '') === '', 'both empty stays empty')

console.log('PASS')
