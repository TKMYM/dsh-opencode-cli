#!/usr/bin/env node
// 按本机自然日计算下一个版本号；只打印结果，不修改文件。
// 主前缀保持不变，后缀为 YY.MM.DD-N；同日递增 N，跨日重置为 1。
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const DATED_BETA_VERSION = /^(?<base>\d+\.\d+\.\d+-beta)\.(?<year>\d{2})\.(?<month>\d{2})\.(?<day>\d{2})-(?<revision>[1-9]\d*)$/

// YY.MM.DD 使用运行机器的本地时区，保证用户在本地午夜跨日时序号正确重置。
export function formatLocalDate(now = new Date()) {
  const year = String(now.getFullYear() % 100).padStart(2, '0')
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}.${month}.${day}`
}

export function parseDatedBetaVersion(version) {
  const match = DATED_BETA_VERSION.exec(version)
  if (!match) return null
  const { base, year, month, day, revision } = match.groups
  const fullYear = 2000 + Number(year)
  const monthNumber = Number(month)
  const dayNumber = Number(day)
  const calendarDate = new Date(fullYear, monthNumber - 1, dayNumber)
  if (
    calendarDate.getFullYear() !== fullYear
    || calendarDate.getMonth() !== monthNumber - 1
    || calendarDate.getDate() !== dayNumber
  ) return null
  return {
    base,
    date: `${year}.${month}.${day}`,
    revision: Number(revision),
  }
}

export function nextDatedBetaVersion(currentVersion, now = new Date()) {
  const parsed = parseDatedBetaVersion(currentVersion)
  if (!parsed) {
    throw new Error(`当前版本 "${currentVersion}" 不是带日期后缀的格式，应类似 1.1.0-beta.26.12.30-5`)
  }
  const today = formatLocalDate(now)
  const revision = parsed.date === today ? parsed.revision + 1 : 1
  return `${parsed.base}.${today}-${revision}`
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const next = nextDatedBetaVersion(pkg.version)
    console.log(next)
    if (Number(next.slice(next.lastIndexOf('-') + 1)) >= 10) {
      console.error('警告：同一自然日序号达到 10 及以上时，DSH 的 SemVer 排序会把 -10 视为早于 -9；详见 docs/DETAIL.md 的 SemVer 排序边界。')
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
