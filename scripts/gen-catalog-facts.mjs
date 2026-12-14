#!/usr/bin/env node
// 重新生成 lib/index.js 里的 CATALOG_FACTS（pi-ai 目录快照）。
//
// 用法：
//   node scripts/gen-catalog-facts.mjs [opencode-go.json 路径]
//
// 不给路径时，按 DSH_HOME（默认 ~/.dsh）与常见启动器布局去找运行中的 pi-ai：
//   <launcher>/.dsh-install/slots/<最新 slot>/node_modules/@earendil-works/pi-ai/dist/providers/data/opencode-go.json
// 找不到就把路径当参数传进来。
//
// 输出是一组可直接粘进 `const CATALOG_FACTS = { … }` 的行；换行与键序稳定，
// 便于 diff。
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'

const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const APIS = new Set(['openai-completions', 'anthropic-messages', 'openai-responses'])
// llm-pi-ai 的 compat schema 白名单：目录里多出来的字段写进设置会被拒。
const COMPAT = new Set([
  'supportsStore', 'supportsDeveloperRole', 'supportsReasoningEffort', 'supportsUsageInStreaming',
  'supportsFinishReason', 'maxTokensField', 'requiresToolResultName', 'requiresAssistantAfterToolResult',
  'requiresThinkingAsText', 'requiresReasoningContentOnAssistantMessages', 'thinkingFormat',
  'chatTemplateKwargs', 'chatTemplateArgs', 'supportsThinkingTokenBudget', 'thinkingTokenBudgetField',
  'vllmPriority', 'supportsMaxOutputTokens', 'supportsStrictMode', 'cacheControlFormat',
  'supportsLongCacheRetention', 'supportsEagerToolInputStreaming', 'supportsCacheControlOnTools',
  'supportsTemperature', 'forceAdaptiveThinking', 'allowEmptySignature', 'supportsStrictTools',
])

function locate() {
  const candidates = []
  for (const root of [
    join(homedir(), '.dsh'),
    join(process.cwd(), 'dsh-launcher', '.dsh-install'),
    join(process.cwd(), '.dsh-install'),
  ]) {
    const slots = join(root, 'slots')
    if (!existsSync(slots)) continue
    for (const slot of readdirSync(slots)) {
      candidates.push(join(slots, slot, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'data', 'opencode-go.json'))
    }
    const direct = join(root, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'data', 'opencode-go.json')
    candidates.push(direct)
  }
  return candidates.find((path) => existsSync(path))
}

const file = process.argv[2] ?? locate()
if (file === undefined) {
  console.error('找不到 opencode-go.json；把路径作为第一个参数传进来')
  process.exit(1)
}
console.error(`# 读取 ${file}`)

const json = JSON.parse(readFileSync(file, 'utf8'))
const quote = (value) => (typeof value === 'string' ? `'${value}'` : JSON.stringify(value))
const lines = []
for (const [api, group] of Object.entries(json)) {
  if (!APIS.has(api)) continue // google-generative-ai 不在三条托管路由里
  for (const entry of Object.values(group)) {
    const parts = [`api: '${api}'`]
    if (Array.isArray(entry.input) && entry.input.includes('image')) parts.push('image: true')
    parts.push(`ctx: ${entry.contextWindow}`, `out: ${entry.maxTokens}`)
    if (entry.compat !== undefined) {
      const kept = Object.entries(entry.compat).filter(([key]) => COMPAT.has(key))
      if (kept.length > 0) parts.push(`compat: { ${kept.map(([key, value]) => `${key}: ${quote(value)}`).join(', ')} }`)
    }
    const map = entry.thinkingLevelMap
    if (map !== undefined) {
      const declared = LEVELS
        .filter((level) => map[level] !== null && map[level] !== undefined)
        .map((level) => `${level}: ${quote(map[level])}`)
      if (declared.length > 0) parts.push(`thinking: { ${declared.join(', ')} }`)
    }
    lines.push(`  '${entry.id}': { ${parts.join(', ')} },`)
  }
}
lines.sort()
console.error(`# ${lines.length} 条；下面是 CATALOG_FACTS 表体`)
console.log(lines.join('\n'))
