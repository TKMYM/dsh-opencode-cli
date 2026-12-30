import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  formatLocalDate,
  nextDatedBetaVersion,
  parseDatedBetaVersion,
} from '../scripts/version.mjs'

// 用本地时间构造日期，测试不依赖运行机器的时区。
const at = (year, month, day, hour = 12) => new Date(year, month - 1, day, hour, 0, 0)

// 日期标记与版本号解析。
assert.equal(formatLocalDate(at(2026, 12, 30)), '26.12.30')
assert.equal(formatLocalDate(at(2026, 12, 6)), '26.12.06')
assert.equal(formatLocalDate(at(2027, 1, 1)), '27.01.01')
assert.deepEqual(parseDatedBetaVersion('1.1.0-beta.26.12.30-5'), {
  base: '1.1.0-beta',
  date: '26.12.30',
  revision: 5,
})

// 同日递增；跨日重置为 1，包括用户举例的 12 日第 6 次 → 13 日第 1 次。
assert.equal(
  nextDatedBetaVersion('1.1.0-beta.26.12.30-5', at(2026, 12, 30)),
  '1.1.0-beta.26.12.30-6',
)
assert.equal(
  nextDatedBetaVersion('1.1.0-beta.26.12.30-5', at(2026, 12, 31, 0)),
  '1.1.0-beta.26.12.31-1',
)
assert.equal(
  nextDatedBetaVersion('1.1.0-beta.26.12.12-6', at(2026, 12, 13)),
  '1.1.0-beta.26.12.13-1',
)

// 跨月、跨年、闰年与主前缀保持。
assert.equal(
  nextDatedBetaVersion('1.1.0-beta.26.12.31-9', at(2027, 1, 1)),
  '1.1.0-beta.27.01.01-1',
)
assert.equal(
  nextDatedBetaVersion('1.1.0-beta.28.02.28-2', at(2028, 2, 29)),
  '1.1.0-beta.28.02.29-1',
)
assert.equal(
  nextDatedBetaVersion('1.2.0-beta.26.12.30-1', at(2026, 12, 30)),
  '1.2.0-beta.26.12.30-2',
)

// 旧式序号与不存在的日期不作为日期版本接受。
for (const invalid of [
  '1.1.0-beta.4',
  '1.1.0-beta.26.13.01-1',
  '1.1.0-beta.26.02.30-1',
  '1.1.0-beta.26.12.30-0',
  '1.1.0-beta.26.12.30',
]) {
  assert.equal(parseDatedBetaVersion(invalid), null, `rejects ${invalid}`)
}
assert.throws(
  () => nextDatedBetaVersion('1.1.0-beta.4', at(2026, 12, 30)),
  /不是带日期后缀的格式/,
)

// 包元数据与 README 展示版本保持一致，CLI 输出符合 SemVer 形状的下一个版本。
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
assert.ok(parseDatedBetaVersion(pkg.version), `package version uses dated beta format: ${pkg.version}`)
assert.ok(pkg.files.includes('scripts/version.mjs'), 'published package includes the version script used by tests and npm scripts')
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
assert.ok(readme.includes(`\`v${pkg.version}\``), 'README displays the current package version with a v prefix')
const cliOutput = execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/version.mjs', import.meta.url))], {
  encoding: 'utf8',
}).trim()
assert.match(cliOutput, /^\d+\.\d+\.\d+-beta\.\d{2}\.\d{2}\.\d{2}-[1-9]\d*$/)

console.log('# version tests passed: same-day increments, next-day resets to -1, cross-month/year rollover, invalid input rejection, package/README/CLI sync')
