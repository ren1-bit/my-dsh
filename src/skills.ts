/** On-demand skill guidance and keyword detection for progressive disclosure. */

export type ToolGroup = 'meta' | 'plan' | 'files' | 'web' | 'code'

export interface SkillDefinition {
  id: string
  summary: string
  content: string
  groups: ToolGroup[]
  match: RegExp
}

export const SKILLS: readonly SkillDefinition[] = [
  {
    id: 'research',
    summary: 'Web research strategy, source verification, and evidence rules.',
    groups: ['web'],
    match: /搜索|查找|查询|检索|网页|网站|官网|新闻|最新|实时|时效|当前|现在|近期|最近|今年|去年|今天|明天|昨天|网上|在线|资料|信息|抓取|谁是|是谁|哪一年|哪里|什么时候|多少|介绍|简介|论文|作者|视频|链接|对比|比较|排名|排行|列表|名单|统计|数据|比赛|赛事|选手|战队|体育|电竞|游戏|历史|电影|音乐|人物|百科|时间|日期|年份|价格|评测|推荐|区别|原因|定义|含义|翻译|有哪些|攻略|教程|下载|版本|发布|销量|票房|天气|地图|地址|电话|邮箱|股票|财报|公司|大学|专业|课程|导演|演员|歌手|作品|专辑|书籍|小说|电视剧|动漫|动画|角色|赛程|比分|冠军|记录|最高|最低|第一|最大|最小|报告|白皮书|政策|法律|标准|指南|url|https?:\/\/|www\.|search|web|wiki|online|internet|research|latest|current|recent|realtime|real-time|today|yesterday|tomorrow|who is|what is|when|where|which|fetch|compare|vs|ranking|list|statistics|data|sports|match|player|team|game|history|movie|music|person|price|review|difference|why|how|guide|tutorial|download|version|release|weather|map|address|company|university|paper|author|director|actor|singer|album|book|novel|anime|character|schedule|score|champion|record|highest|lowest|best|top|report|policy|law|standard|faq|define|meaning|translate/iu,
    content: [
      '# Research skill',
      '- For factual, time-sensitive, current, or multi-hop questions, call at least one retrieval tool (web_search, tavily_search, tavily_extract, web_fetch) and obtain at least one successful non-empty result in this run before answering. Never answer such questions from memory alone.',
      '- Failed, timed-out, duplicate-query, empty, or garbled (encoding_warning) tool results are not valid retrieval evidence. Old results already present in context history do not count for this run; search again. load_skill, todo_write, glob, grep, and read are not retrieval tools.',
      '- If no valid retrieval evidence is available, say what evidence is missing instead of fabricating an answer.',
      '- Give each search a meaningfully different query; put the rarest exact identifiers from the question first (a unique nickname or bio phrase, exact title, person name, quoted phrase).',
      '- The exact same query is searched once; at most two synonym rewrites are allowed for the same intent. After repeated failures or searches that add no new sources, stop searching and answer from existing evidence or fetch a specific new URL.',
      '- When tavily_search or tavily_extract is available, prefer them as the stable retrieval path (bounded timeout, cleaner results); web_search and web_fetch remain available as fallbacks. Use tavily_search with max_results 5-6 and keep queries meaningfully different (at most 2-3 per intent); repeated or near-identical queries are rejected without consuming budget. Use tavily_extract only for specific promising URLs; if an extract result looks garbled (encoding_warning), discard it and use another source instead of guessing. Use web_search for discovery and web_fetch only for a specific promising result URL. Never web_fetch search-engine result pages (bing.com/search, baidu.com/s, google.com/search, so.com/s) or guessed numeric URLs; search again with a better query instead. Never fetch the same URL twice.',
      '- Search merges results across engines until enough unique sources are collected; read all returned titles/snippets/dates before choosing a URL. 403/412/429, captcha, login walls and TLS failures are detected quickly; recipe, mobile and cached sources are tried in parallel and the fastest valid result wins. After two blocked failures a host is circuit-broken; 404 and timeouts do not block the whole host.',
      '- If the question asks for a table or list, the final answer must include the complete requested rows/items in the requested format, not just a summary sentence.',
      '- Snippets and guesses are leads, not proof. Prefer returned titles/snippets when they already answer the question.',
      '- For counting or date-range questions, locate the complete archive or pagination and count only items that satisfy every condition; never declare zero from only the first page or wrong column.',
      '- For a person name, prefer a primary-language source. Do not infer Chinese characters by transliterating an English given name, and do not answer a factual field from what a username sounds like.',
      '- For author questions, distinguish the first author from the corresponding author, supervisor, or last author; copy the first-author name from author-list evidence.',
      '- If two items are requested, never return the same person twice unless the evidence explicitly says both roles are that person.',
      '- Avoid public time/date APIs; infer dates from task wording and search result timestamps.',
      '- If research stays incomplete, give the single best-supported concise answer instead of a refusal or long essay.',
    ].join('\n'),
  },
  {
    id: 'ciphers',
    summary: 'Classical ciphers, encodings, and using js_exec for arbitrary pure computation.',
    groups: ['code'],
    match: /密码|加密|解密|编码|解码|base32|base58|base64|base85|hex|rot13|caesar|vigenere|维吉尼亚|xor|morse|摩斯|bacon|培根|rail|栅栏|columnar|列移位|affine|仿射|atbash|压缩|gzip|zlib|inflate|cipher|decrypt|encrypt|decode|encode|哈希|hash|校验|脚本|代码|计算|数学|算术|方程|不等式|几何|概率|微积分|矩阵|行列式|数列|阶乘|质数|素数|因数|求值|算一下|script|javascript|算法|math|equation|arithmetic|probability|geometry|calculus|matrix|prime|factorial/iu,
    content: [
      '# Ciphers and encodings skill',
      '- First action for any classical cipher/encoding task: call js_exec directly (pure CPU, no network, no web_search/web_fetch). Do not browse the web for cipher text.',
      '- Pure cipher and math/code reasoning tasks are exempt from web retrieval, but must use js_exec (or decode/decrypt) instead of answering from memory.',
      '- Pure cipher tasks have no workspace files: do not call glob, read, grep, or web tools; use js_exec only. Unrelated file tools are not offered for cipher tasks.',
      '- decode/decrypt are compatibility shortcuts that also return the classical-cipher checklist. For any real cipher task, write JavaScript with js_exec and brute-force/enumerate candidates live.',
      '- js_exec runs pure JavaScript in an isolated context with no file, network, process, or environment access. Return a value with `return`; console output is captured too.',
      '- Sandbox helpers: TextDecoder/TextEncoder, atob/btoa, utf8Encode/utf8Decode, hexEncode/hexDecode, base32Encode/base32Decode, base58Encode/base58Decode, morseEncode/morseDecode, inflateRaw(bytes), unzlib(bytes), gunzip(bytes). Bytes are Uint8Array.',
      '- Keep brute-force loops bounded (for example enumerate thousands, not millions, of candidates per call) to avoid the js_exec CPU timeout; split work into smaller steps and score readable text.',
      '- Only answer the embedded question after producing readable plaintext. If the js_exec budget or time runs out before any readable plaintext appears, explicitly state that the plaintext was not recovered and give the best candidate only as uncertain; never present a guess as a certain answer.',
      '- Classical cipher feature checklist:',
      '  - Base64/Base32/Base58/Base85/Hex/URL: character set and padding reveal the encoding; unwrap nested layers by running detection again on decoded text.',
      '  - ROT13 / Caesar: letters only, spaces preserved; enumerate all 25 shifts and score candidates.',
      '  - Vigenere: letters only with non-uniform frequencies; try known/dictionary keys or Kasiski/IOC key lengths, then score each plaintext.',
      '  - Morse: dots/dashes/spaces/slashes; normalize separators, decode, also try reversed or swapped dot/dash.',
      '  - Bacon: only two symbols (A/B or 0/1), length multiple of 5; map each 5-symbol group to a letter, try both symbol mappings.',
      '  - Rail fence / Columnar transposition: same letter multiset as plaintext but scrambled; enumerate rail counts or column key lengths/permutations.',
      '  - Affine / Atbash: monoalphabetic letters-only substitution; try Atbash and all 312 affine (a,b) pairs with gcd(a,26)=1.',
      '  - Single-byte / repeating-key XOR: hex/base64/raw bytes with many non-printable bytes; try all 256 single bytes, and key lengths 1-16 for repeating keys.',
      '- Self-check every candidate: printable ASCII ratio, common words, expected language, and flag patterns such as flag{...}, ctf{...}, key{...}. Return the top candidates with confidence and the algorithm used; if no candidate scores well, switch to the next family and try nested decoding.',
      '- Examples:',
      '  - Base32: `return base32Decode("JBSWY3DPEHPK3PXP")`',
      '  - Base58: `return base58Decode("2NEpo7TZRRrLZSi2U")`',
      '  - Morse: `return morseDecode(".... . .-.. .-.. ---")`',
      '  - Repeating-key XOR: `const b=hexDecode("1c1117"), k=utf8Encode("key"); return utf8Decode(b.map((x,i)=>x^k[i%k.length]))`',
      '  - Caesar brute force: `const s="Khoor"; const out=[]; for(let k=0;k<26;k++){const t=[...s].map(c=>{const x=c.charCodeAt(0); if(x>=65&&x<=90)return String.fromCharCode(65+(x-65-k+26)%26); if(x>=97&&x<=122)return String.fromCharCode(97+(x-97-k+26)%26); return c;}).join(""); out.push({k,t});} return out.filter(o=>/hello|flag/i.test(o.t));`',
      '  - Gzip: `return utf8Decode(gunzip(Uint8Array.from(atob("H4sI..."), c => c.charCodeAt(0))))`',
    ].join('\n'),
  },
  {
    id: 'source-recipes',
    summary: 'Using configured source recipes and API templates for blocked pages.',
    groups: ['web'],
    match: /配方|recipe|api 模板|api模板|被墙|412|403|429|登录墙|验证码|反爬|被拦截|访问受限|cloudflare/iu,
    content: [
      '# Source recipes skill',
      '- When a page is blocked (403/412/429, login wall, captcha, or an empty JavaScript shell), do not retry the same host. You may try a configured source recipe instead.',
      '- web_fetch accepts an optional `recipe` argument naming a configured recipe. Recipes are operator data (MY_DSH_RECIPES or MY_DSH_RECIPES_FILE), not built-in site logic; each maps a URL pattern to an API URL template and JSON field paths.',
      '- If no recipe is configured for a site, fetch a public JSON API directly with web_fetch, try another source, or answer from existing evidence. Never guess IDs or retry blocked hosts.',
    ].join('\n'),
  },
  {
    id: 'files',
    summary: 'Workspace file tasks and the reserved-state path boundary.',
    groups: ['files'],
    match: /文件|目录|读取|写入|保存|创建|answer\.txt|\.txt|\.json|\.csv|\.md|\.log|工作区|workspace|file|read|write|glob|grep|附件|图片|image/iu,
    content: [
      '# Workspace files skill',
      '- read/glob/grep/read_image only see the isolated task workspace and downloaded attachments; .my-dsh state and tool-results are rejected at the tool layer.',
      '- Use write_file only when the task asks for a result file; the final answer is separate from generated files.',
    ].join('\n'),
  },
]

export function getSkill(name: string): SkillDefinition | undefined {
  return SKILLS.find(skill => skill.id === name)
}

/** Return skills whose task keywords match the prompt, in stable definition order. */
export function selectSkills(prompt: string): SkillDefinition[] {
  return SKILLS.filter(skill => skill.match.test(prompt))
}

/** Compact catalog used inside the load_skill tool description. */
export function skillCatalog(): string {
  return SKILLS.map(skill => `${skill.id}: ${skill.summary}`).join(' | ')
}

/** Tool groups activated by the prompt keywords or by matched skills. */
export function selectInitialGroups(prompt: string, hasAttachments: boolean): ToolGroup[] {
  const groups = new Set<ToolGroup>(['meta', 'plan'])
  const skills = selectSkills(prompt)
  for (const skill of skills) for (const group of skill.groups) groups.add(group)
  if (hasAttachments) groups.add('files')
  if (groups.size === 2) groups.add('files')
  return [...groups]
}

/** Format auto-loaded skill guidance as a trailing message after the user prompt. */
export function formatSkillMessage(skills: readonly SkillDefinition[]): string {
  return skills.map(skill => `[Loaded skill: ${skill.id}]\n${skill.content}`).join('\n\n')
}
