// 让 GitHub Release 与 .github/release-notes/ 里的说明保持一致。
//
// 每个版本一个文件（vX.Y.Z.md）：文件头是元数据，正文是 Release 的内容。
//   tag:   vX.Y.Z          必填，默认取文件名
//   commit: <完整 sha>     可选：标签不存在时在这个提交上创建
//   name:                  可选：Release 标题，默认即标签名
//   draft: true|false      可选，默认 false：草稿只有维护者可见
//
// 缺的标签和 Release 会补上；已有的 Release 只在标题、正文或草稿状态与说明不一致时更新。
// 用这个脚本创建的标签不会触发「打标签后发布」的工作流：需要发布的版本请用 git push 推送标签。
//
// 用法（在 GitHub Actions 里）：GH_TOKEN=<令牌> node .github/scripts/sync-releases.mjs
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const NOTES_DIR = '.github/release-notes'
const KEYS = ['tag', 'commit', 'name', 'draft']
const api = process.env.GITHUB_API_URL || 'https://api.github.com'
const repo = process.env.GITHUB_REPOSITORY
const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN

if (!repo || !token) {
  console.error('::error title=Sync releases needs a repository and a token::Set GITHUB_REPOSITORY and GH_TOKEN.')
  process.exit(1)
}

// 404 返回 undefined，其余非 2xx 抛错
const apiRequest = async (method, path, body) => {
  const response = await fetch(`${api}/repos/${repo}${path}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (response.status === 404) return undefined
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new Error(`${method} ${path} answered HTTP ${response.status}: ${data.message || 'no message'}`)
  }
  return data
}

const parseNotes = file => {
  const text = readFileSync(join(NOTES_DIR, file), 'utf8').replace(/\r\n/g, '\n')
  const match = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/)
  if (!match) throw new Error(`${file} must start with a "---" metadata block.`)

  const meta = {}
  for (const line of match[1].split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue
    const entry = line.match(/^([A-Za-z]+):[ \t]*(.*)$/)
    if (!entry) throw new Error(`${file}: cannot read the metadata line "${line}".`)
    if (!KEYS.includes(entry[1])) throw new Error(`${file}: unknown metadata key "${entry[1]}".`)
    meta[entry[1]] = entry[2].trim()
  }

  const tag = meta.tag || file.replace(/\.md$/, '')
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error(`${file}: tag "${tag}" must look like vX.Y.Z.`)
  if (meta.commit !== undefined && !/^[0-9a-f]{40}$/.test(meta.commit)) {
    throw new Error(`${file}: commit must be a full 40-character sha.`)
  }
  if (meta.draft !== undefined && meta.draft !== 'true' && meta.draft !== 'false') {
    throw new Error(`${file}: draft must be true or false.`)
  }
  return {
    file,
    tag,
    commit: meta.commit,
    name: meta.name || tag,
    draft: meta.draft === 'true',
    body: `${match[2].replace(/^\n+/, '').trimEnd()}\n`,
  }
}

// 标签指向的提交；带说明的标签（annotated）要先解引用到它指向的提交
const tagTarget = async tag => {
  const ref = await apiRequest('GET', `/git/ref/tags/${encodeURIComponent(tag)}`)
  if (!ref) return undefined
  const { object } = ref
  if (object.type !== 'tag') return object.sha
  const annotated = await apiRequest('GET', `/git/tags/${object.sha}`)
  return annotated?.object?.sha
}

const listReleases = async () => {
  const releases = []
  for (let page = 1; ; page += 1) {
    const batch = await apiRequest('GET', `/releases?per_page=100&page=${page}`)
    releases.push(...batch)
    if (batch.length < 100) return releases
  }
}

const normalize = value => String(value ?? '').replace(/\r\n/g, '\n')

let failed = false
let created = 0
let updated = 0
let unchanged = 0
try {
  const files = readdirSync(NOTES_DIR).filter(file => file.endsWith('.md')).sort()
  if (!files.length) throw new Error(`No release notes found in ${NOTES_DIR}.`)
  // 全部说明先解析完再动手：任何一份写错都不改仓库
  const notes = files.map(parseNotes)
  // 标签也先全部查一遍：缺标签又没给提交的，同样在动任何东西之前就报错
  const targets = new Map()
  for (const note of notes) targets.set(note.tag, await tagTarget(note.tag))
  const missing = notes.find(note => !targets.get(note.tag) && !note.commit)
  if (missing) {
    throw new Error(`${missing.file}: tag ${missing.tag} does not exist, and the note gives no commit to create it on.`)
  }
  const byTag = new Map((await listReleases()).map(release => [release.tag_name, release]))

  for (const note of notes) {
    const target = targets.get(note.tag)
    if (!target) {
      await apiRequest('POST', '/git/refs', { ref: `refs/tags/${note.tag}`, sha: note.commit })
      console.log(`${note.tag}: created the tag on ${note.commit.slice(0, 7)}`)
    } else if (note.commit && target !== note.commit) {
      console.log(
        `::warning title=Tag does not match its note::${note.tag} points at ${target.slice(0, 7)}, but ${note.file} names `
          + `${note.commit.slice(0, 7)}. The tag was left as it is.`,
      )
    }

    const existing = byTag.get(note.tag)
    const wanted = { name: note.name, body: note.body, draft: note.draft }
    if (!existing) {
      await apiRequest('POST', '/releases', { tag_name: note.tag, prerelease: false, ...wanted })
      created += 1
      console.log(`${note.tag}: created ${note.draft ? 'a draft release' : 'the release'} "${note.name}"`)
      continue
    }

    const changes = {}
    for (const [key, value] of Object.entries(wanted)) {
      if (normalize(existing[key]) !== normalize(value)) changes[key] = value
    }
    if (Object.keys(changes).length) {
      await apiRequest('PATCH', `/releases/${existing.id}`, changes)
      updated += 1
      console.log(`${note.tag}: updated ${Object.keys(changes).join(', ')}`)
    } else {
      unchanged += 1
      console.log(`${note.tag}: up to date`)
    }
  }
} catch (error) {
  failed = true
  console.error(`::error title=Sync releases failed::${error.message}`)
}

if (!failed) {
  console.log(`::notice title=Releases in sync::${created} created, ${updated} updated, ${unchanged} unchanged.`)
}
process.exit(failed ? 1 : 0)
