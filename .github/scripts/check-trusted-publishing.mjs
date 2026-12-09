// 发布前的预检：用 GitHub Actions 的 OIDC 身份向 npm 换取一次发布凭据，验证 npm 上的
// 「可信发布」配置是否接受本仓库、本工作流。
//
// npm CLI 发布前也做同样的换取，但被拒时只在详细日志里记一行原因，然后以未登录身份继续，
// 最后以「需要登录」失败。这里把 registry 的原话写进注记，直接说明缺的是什么。
// 令牌只在内存里使用，不打印。
//
// 用法（在 GitHub Actions 里）：node .github/scripts/check-trusted-publishing.mjs
// 输出（GITHUB_OUTPUT）：accepted=true|false
// - 换取成功：notice，退出码 0
// - 被拒且仓库配置了 NPM_TOKEN：warning，退出码 0，后续步骤改走令牌
// - 被拒且没有 NPM_TOKEN：error，退出码 1
import { appendFileSync, readFileSync } from 'node:fs'

const packageName = JSON.parse(readFileSync('package.json', 'utf8')).name
const registry = new URL(process.env.npm_config_registry || 'https://registry.npmjs.org/')
const requestUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL
const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
const hasToken = process.env.NPM_TOKEN_SET === 'true'

const finish = (accepted, level, title, message) => {
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `accepted=${accepted}\n`)
  }
  console.log(`::${level} title=${title}::${message}`)
  process.exit(accepted ? 0 : hasToken ? 0 : 1)
}

// 被拒：有令牌时降级为警告，由后续步骤改走令牌
const refuse = message => finish(false, hasToken ? 'warning' : 'error', hasToken ? 'Trusted publishing refused, falling back to NPM_TOKEN' : 'Trusted publishing rejected this workflow', message)

// job 没有 `id-token: write` 权限时，runner 不提供这两个环境变量
if (!requestUrl || !requestToken) {
  refuse('The job has no OIDC identity: add `id-token: write` to the job permissions.')
}

// GitHub Actions 的 OIDC 令牌端点：与 npm CLI 的做法一致
const audience = `npm:${registry.hostname}`
const url = new URL(requestUrl)
url.searchParams.set('audience', audience)
let idResponse
try {
  idResponse = await fetch(url, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${requestToken}` },
  })
} catch (error) {
  refuse(`Could not reach the GitHub OIDC endpoint (${url.host}): ${error?.cause?.code || error?.message || 'network error'}`)
}
const { value } = await idResponse.json().catch(() => ({}))
if (!idResponse.ok || !value) {
  refuse(`Could not get an OIDC id token from GitHub (HTTP ${idResponse.status}).`)
}

// 向 registry 换取发布凭据。npm CLI 用 npa(name).escapedName，即只把 `/` 转成 %2f
const escapedName = packageName.replace('/', '%2f')
let exchange
try {
  exchange = await fetch(new URL(`/-/npm/v1/oidc/token/exchange/package/${escapedName}`, registry), {
    method: 'POST',
    headers: { Authorization: `Bearer ${value}` },
  })
} catch (error) {
  refuse(`Could not reach the registry (${registry.host}): ${error?.cause?.code || error?.message || 'network error'}`)
}
const body = await exchange.json().catch(() => ({}))
if (!exchange.ok || !body.token) {
  // GITHUB_WORKFLOW_REF 形如 owner/repo/.github/workflows/publish.yml@refs/tags/v1.0.0
  const workflowFile = (process.env.GITHUB_WORKFLOW_REF || '').match(/\/workflows\/([^@]+)/)?.[1]
  // 令牌里的身份声明不是秘密，写出来才能判断 registry 是按什么拒绝的
  let claimsNote = ''
  try {
    const claims = JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString('utf8'))
    const immutableSubject = /^repo:[^/@\s]+@\d+\/[^/@\s]+@\d+:/.test(claims.sub || '')
    claimsNote = ` Token identifies repository "${claims.repository}", workflow "${claims.job_workflow_ref}", subject "${claims.sub}".`
    if (immutableSubject && /package not found/i.test(body.error || body.message || '')) {
      claimsNote += ' This repository uses the immutable OIDC subject format of GitHub repositories created after 2026-07-15, which the npm registry rejects even for a correct trusted publisher: https://github.com/npm/cli/issues/9969'
    }
  } catch {
    claimsNote = ' Token claims could not be read.'
  }
  refuse(
    `The registry refused the OIDC exchange (HTTP ${exchange.status}): ${body.error || body.message || 'no reason given'}.`
      + ` On npmjs.com open Packages -> ${packageName} -> Settings -> Trusted publishing and check that it lists `
      + `repository "${process.env.GITHUB_REPOSITORY}", workflow file "${workflowFile}", and that npm publish is allowed.`
      + claimsNote,
  )
}

finish(true, 'notice', 'Trusted publishing OK', `npm accepted this workflow as a trusted publisher for ${packageName}.`)
