// 发布前的预检：用 GitHub Actions 的 OIDC 身份向 npm 换取一次发布凭据，验证 npm 上的
// 「可信发布」配置是否接受本仓库、本工作流。
//
// npm CLI 发布前也做同样的换取，但被拒时只在详细日志里记一行原因，然后以未登录身份继续，
// 最后以「需要登录」失败。这里把 registry 的原话写进错误注记，直接说明缺的是什么。
// 令牌只在内存里使用，不打印。
//
// 用法（在 GitHub Actions 里）：node .github/scripts/check-trusted-publishing.mjs
import { readFileSync } from 'node:fs'

const packageName = JSON.parse(readFileSync('package.json', 'utf8')).name
const registry = new URL(process.env.npm_config_registry || 'https://registry.npmjs.org/')
const requestUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL
const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN

const fail = message => {
  console.error(`::error title=Trusted publishing rejected this workflow::${message}`)
  process.exit(1)
}

// job 没有 `id-token: write` 权限时，runner 不提供这两个环境变量
if (!requestUrl || !requestToken) {
  fail('The job has no OIDC identity: add `id-token: write` to the job permissions.')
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
  fail(`Could not reach the GitHub OIDC endpoint (${url.host}): ${error?.cause?.code || error?.message || 'network error'}`)
}
const { value } = await idResponse.json().catch(() => ({}))
if (!idResponse.ok || !value) {
  fail(`Could not get an OIDC id token from GitHub (HTTP ${idResponse.status}).`)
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
  fail(`Could not reach the registry (${registry.host}): ${error?.cause?.code || error?.message || 'network error'}`)
}
const body = await exchange.json().catch(() => ({}))
if (!exchange.ok || !body.token) {
  // GITHUB_WORKFLOW_REF 形如 owner/repo/.github/workflows/publish.yml@refs/tags/v1.0.0
  const workflowFile = (process.env.GITHUB_WORKFLOW_REF || '').match(/\/workflows\/([^@]+)/)?.[1]
  fail(
    `The registry refused the OIDC exchange (HTTP ${exchange.status}): ${body.error || body.message || 'no reason given'}. `
      + `On npmjs.com open Packages -> ${packageName} -> Settings -> Trusted publishing and check that it lists `
      + `repository "${process.env.GITHUB_REPOSITORY}", workflow file "${workflowFile}", and that npm publish is allowed.`,
  )
}

console.log(`::notice title=Trusted publishing OK::npm accepted this workflow as a trusted publisher for ${packageName}.`)
